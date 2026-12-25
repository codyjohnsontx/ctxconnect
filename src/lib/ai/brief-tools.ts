import type OpenAI from "openai";
import { Department, type Prisma, TaskStatus } from "@/generated/prisma/client";
import { followUpForModel, minute, redactProviderSecrets, truncateForAi } from "@/lib/ai/ops-brief";
import { canAccessConversation, scopedConversationWhere } from "@/lib/conversation-access";
import { isUnnamedCustomer } from "@/lib/customer-identity";
import type { AppUser } from "@/lib/data";
import { prisma } from "@/lib/prisma";
import { fillTemplate } from "@/lib/templates";

/**
 * What the model may look up while it writes a brief, and who decides.
 *
 * The model names a tool and nothing else. No tool takes an argument, so there
 * is no id, name or search term it could be talked into sending by a customer's
 * text or by another tool's answer: the conversation and the staff member are
 * fixed by the server before the first call, and the server picks the rows.
 *
 * Every call reads the staff member and the conversation again and asks
 * canAccessConversation, the rule the inbox itself reads, so a thread handed to
 * another department while its brief is being written stops being readable at
 * the next call. Anything refused ends the brief; nothing is retried with less.
 */

/** Most tool calls one brief may make, across all its turns. */
export const MAX_BRIEF_TOOL_CALLS = 6;

const TASK_LOOKBACK_DAYS = 30;
const MAX_TASKS = 12;
const MAX_VEHICLES = 5;
const MAX_OTHER_CONVERSATIONS = 3;
const MAX_MESSAGES_EACH = 3;
const MAX_OTHER_MESSAGE_CHARS = 280;
const MAX_TEMPLATES = 8;

export type BriefToolOutcome =
  | "OK"
  | "UNKNOWN_TOOL"
  | "BAD_ARGUMENTS"
  | "TOO_MANY_CALLS"
  | "REFUSED"
  | "ERROR"
  /** Still running when the brief's deadline passed. */
  | "UNFINISHED";

/**
 * One tool call as it is stored. `rows` names what came back by id rather than
 * copying it: the rows are still in the database, and a copy here would be a
 * second place holding customer text.
 */
export type BriefToolTraceEntry = {
  turn: number;
  tool: string;
  /** As the model sent them, cut short: valid ones are always empty. */
  arguments: string;
  outcome: BriefToolOutcome;
  rows?: Record<string, string[]>;
  error?: string;
  ms: number;
};

export type BriefToolbox = {
  definitions: OpenAI.ChatCompletionFunctionTool[];
  /** Runs one call and answers with the text the model is given, or throws. */
  run: (turn: number, name: string, rawArguments: string) => Promise<string>;
  /** Every call so far, in the order it was made. */
  trace: BriefToolTraceEntry[];
};

class BriefToolError extends Error {
  constructor(
    readonly outcome: BriefToolOutcome,
    message: string,
  ) {
    super(message);
  }
}

/** The conversation's follow-ups a brief reasons from: live ones, and any due in the last month. */
export function briefTasksQuery() {
  return {
    where: {
      OR: [
        { dueDate: { gte: new Date(Date.now() - TASK_LOOKBACK_DAYS * 24 * 60 * 60 * 1000) } },
        { status: { in: [TaskStatus.OPEN, TaskStatus.IN_PROGRESS] } },
      ],
    },
    orderBy: { dueDate: "asc" },
    take: MAX_TASKS,
    select: { id: true, title: true, dueDate: true, status: true, priority: true },
  } satisfies Prisma.TaskFindManyArgs;
}

/**
 * The staff member and the conversation as they stand now, or a refusal.
 * `staffUserId` is null for the scheduled sweep, which no staff member asked
 * for and which briefs every thread.
 */
async function authorise(conversationId: string, staffUserId: string | null) {
  const [staff, conversation] = await Promise.all([
    staffUserId === null
      ? null
      : prisma.user.findUnique({
          where: { id: staffUserId },
          select: { id: true, role: true, department: true, active: true },
        }),
    prisma.conversation.findUnique({
      where: { id: conversationId },
      select: {
        id: true,
        customerId: true,
        department: true,
        assignedUserId: true,
        assignedUser: { select: { id: true, name: true, role: true, department: true } },
        customer: { select: { name: true, phone: true } },
      },
    }),
  ]);

  if (staffUserId !== null && !staff?.active) {
    throw new BriefToolError("REFUSED", "Staff account is not active.");
  }

  if (!conversation || (staff && !canAccessConversation(staff, conversation))) {
    throw new BriefToolError("REFUSED", "Conversation access denied.");
  }

  return { staff, conversation };
}

type Authorised = Awaited<ReturnType<typeof authorise>> & { dealershipName: string | null };
type ToolAnswer = { rows: Record<string, string[]>; content: unknown };

const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id);

/**
 * Which of the customer's other conversations may be read into this brief.
 *
 * A brief is saved on the thread and shown to everyone who can open it, not
 * only to whoever asked. So this is held to what all of those readers may open:
 * the thread's own department, narrowed to the staff member who asked and to
 * the assignee, either of whom may be from another department. Without that, a
 * manager's request would put the sales lane's words in front of an advisor.
 */
function otherConversationsWhere({ conversation, staff }: Authorised): Prisma.ConversationWhereInput {
  const readers: AppUser[] = [staff, conversation.assignedUser].filter((reader) => reader !== null);

  return {
    customerId: conversation.customerId,
    id: { not: conversation.id },
    department: conversation.department,
    AND: readers.map(scopedConversationWhere),
  };
}

const vehiclesQuery = (customerId: string) =>
  ({
    where: { customerId },
    orderBy: { createdAt: "asc" },
    take: MAX_VEHICLES,
    select: { id: true, year: true, make: true, model: true, mileage: true, relationship: true },
  }) satisfies Prisma.CustomerVehicleFindManyArgs;

const TOOLS: Record<string, { description: string; read: (authorised: Authorised) => Promise<ToolAnswer> }> = {
  get_follow_ups: {
    description: "The follow-ups on this conversation: title, due time, status and priority of each.",
    async read({ conversation }) {
      const query = briefTasksQuery();
      const tasks = await prisma.task.findMany({
        ...query,
        where: { AND: [{ conversationId: conversation.id }, query.where] },
      });

      return { rows: { tasks: ids(tasks) }, content: tasks.map(followUpForModel) };
    },
  },

  get_customer_history: {
    description:
      "This customer's vehicles, and the latest messages from their other conversations with the same department.",
    async read(authorised) {
      const [vehicles, conversations] = await Promise.all([
        prisma.customerVehicle.findMany(vehiclesQuery(authorised.conversation.customerId)),
        prisma.conversation.findMany({
          where: otherConversationsWhere(authorised),
          orderBy: { lastMessageAt: "desc" },
          take: MAX_OTHER_CONVERSATIONS,
          select: {
            id: true,
            subject: true,
            status: true,
            messages: {
              where: { systemGenerated: false },
              orderBy: { createdAt: "desc" },
              take: MAX_MESSAGES_EACH,
              select: { direction: true, body: true, createdAt: true },
            },
          },
        }),
      ]);

      return {
        rows: { vehicles: ids(vehicles), conversations: ids(conversations) },
        content: {
          vehicles: vehicles.map(({ year, make, model, mileage, relationship }) => ({
            year,
            make,
            model,
            mileage,
            relationship,
          })),
          otherConversations: conversations.map(({ subject, status, messages }) => ({
            subject: truncateForAi(subject, 240),
            status,
            messages: messages.reverse().map((message) => ({
              at: minute(message.createdAt),
              direction: message.direction,
              body: truncateForAi(message.body, MAX_OTHER_MESSAGE_CHARS),
            })),
          })),
        },
      };
    },
  },

  get_reply_templates: {
    description:
      "The dealership's approved reply wording for this department, already filled in for this customer.",
    async read({ conversation, dealershipName }) {
      const [templates, vehicles] = await Promise.all([
        prisma.template.findMany({
          where: { active: true, department: { in: [conversation.department, Department.GENERAL] } },
          orderBy: { name: "asc" },
          select: { id: true, name: true, body: true },
        }),
        prisma.customerVehicle.findMany({ ...vehiclesQuery(conversation.customerId), take: 1 }),
      ]);
      const { customer, assignedUser } = conversation;
      const context = {
        customerName: isUnnamedCustomer(customer.name, customer.phone) ? null : customer.name,
        advisorName: assignedUser?.name ?? null,
        dealershipName,
        unit: vehicles[0] ? `${vehicles[0].year} ${vehicles[0].make} ${vehicles[0].model}` : null,
      };
      // A template with a blank left in it is not offered. The composer holds
      // Send on the blanks a template inserts itself, not on one that reaches
      // the box inside a brief's reply, so the blank could be texted.
      const ready = templates
        .map(({ id, name, body }) => ({ id, name, filled: fillTemplate(body, context) }))
        .filter(({ filled }) => filled.blanks.length === 0)
        .slice(0, MAX_TEMPLATES);

      return {
        rows: { templates: ids(ready) },
        content: ready.map(({ name, filled }) => ({ name, body: filled.body })),
      };
    },
  },
};

function refuseArguments(rawArguments: string) {
  if (rawArguments.trim() === "") {
    return;
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(rawArguments);
  } catch {
    parsed = null;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || Object.keys(parsed).length > 0) {
    throw new BriefToolError("BAD_ARGUMENTS", "Tools take no arguments.");
  }
}

/** The tools for one brief, tied to its conversation and to whoever asked for it. */
export function briefToolbox({
  conversationId,
  staffUserId,
  dealershipName,
}: {
  conversationId: string;
  staffUserId: string | null;
  dealershipName: string | null;
}): BriefToolbox {
  const trace: BriefToolTraceEntry[] = [];

  return {
    trace,
    // No `parameters`: that is how a function with none is declared, and some
    // providers refuse an object schema with no properties.
    definitions: Object.entries(TOOLS).map(([name, { description }]) => ({
      type: "function",
      function: { name, description },
    })),
    async run(turn, name, rawArguments) {
      const started = performance.now();
      const entry: BriefToolTraceEntry = {
        turn,
        tool: name.slice(0, 64),
        arguments: rawArguments.slice(0, 200),
        outcome: "UNFINISHED",
        ms: 0,
      };
      trace.push(entry);

      try {
        if (trace.length > MAX_BRIEF_TOOL_CALLS) {
          throw new BriefToolError("TOO_MANY_CALLS", `A brief may call ${MAX_BRIEF_TOOL_CALLS} tools.`);
        }

        if (!Object.hasOwn(TOOLS, name)) {
          throw new BriefToolError("UNKNOWN_TOOL", "There is no such tool.");
        }

        refuseArguments(rawArguments);

        const authorised = await authorise(conversationId, staffUserId);
        const { rows, content } = await TOOLS[name].read({ ...authorised, dealershipName });

        entry.outcome = "OK";
        entry.rows = rows;

        return JSON.stringify(content);
      } catch (error) {
        const message = redactProviderSecrets(error instanceof Error ? error.message : "The tool failed.");

        entry.outcome = error instanceof BriefToolError ? error.outcome : "ERROR";
        entry.error = message.slice(0, 300);

        throw new Error(`The AI ops brief's tool call failed (${entry.tool}, ${entry.outcome}): ${entry.error}`);
      } finally {
        entry.ms = Math.round(performance.now() - started);
      }
    },
  };
}
