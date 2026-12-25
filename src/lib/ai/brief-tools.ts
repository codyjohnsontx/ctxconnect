import type OpenAI from "openai";
import { Department, type Prisma, TaskStatus } from "@/generated/prisma/client";
import { followUpForModel, redactProviderSecrets } from "@/lib/ai/ops-brief";
import { canAccessConversation } from "@/lib/conversation-access";
import { isUnnamedCustomer } from "@/lib/customer-identity";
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
 * A row a tool read, as the trace keeps it: its id, and the short facts about it
 * that can change later. `updatedAt` shows whether the row has changed since.
 */
type TracedRows = {
  tasks?: Array<{ id: string; status: string; priority: string; dueDate: string; updatedAt: string }>;
  vehicles?: Array<{ id: string; mileage: number | null; relationship: string; updatedAt: string }>;
  templates?: Array<{ id: string; updatedAt: string }>;
};

/**
 * One tool call as it is stored. `returned` counts what the model was given, and
 * `rows` are the rows it came from. Titles, names and wording are left out on
 * purpose: a copy here would be a second place holding customer text.
 */
export type BriefToolTraceEntry = {
  turn: number;
  tool: string;
  /** "{}" for a valid call; what a refused one sent, without its values. See describeArguments. */
  arguments: string;
  outcome: BriefToolOutcome;
  returned?: number;
  rows?: TracedRows;
  error?: string;
  ms: number;
};

export type BriefToolbox = {
  definitions: OpenAI.ChatCompletionFunctionTool[];
  /**
   * Runs one call and answers with the text the model is given, or throws. Once
   * `signal` has aborted nobody is waiting for the answer, so the trace keeps
   * the call as UNFINISHED however the read ends.
   */
  run: (turn: number, name: string, rawArguments: string, signal: AbortSignal) => Promise<string>;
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
    select: { id: true, title: true, dueDate: true, status: true, priority: true, updatedAt: true },
  } satisfies Prisma.TaskFindManyArgs;
}

/**
 * The conversation as it stands now, if the staff member may still open it, or a refusal.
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
        assignedUser: { select: { name: true } },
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

  return conversation;
}

type ToolScope = { conversation: Awaited<ReturnType<typeof authorise>>; dealershipName: string | null };
type ToolAnswer = { rows: TracedRows; content: unknown[] };

const vehiclesQuery = (customerId: string) =>
  ({
    where: { customerId },
    orderBy: { createdAt: "asc" },
    take: MAX_VEHICLES,
    select: { id: true, year: true, make: true, model: true, mileage: true, relationship: true, updatedAt: true },
  }) satisfies Prisma.CustomerVehicleFindManyArgs;

const tracedVehicle = ({
  id,
  mileage,
  relationship,
  updatedAt,
}: Prisma.CustomerVehicleGetPayload<ReturnType<typeof vehiclesQuery>>) => ({
  id,
  mileage,
  relationship,
  updatedAt: updatedAt.toISOString(),
});

const TOOLS: Record<string, { description: string; read: (scope: ToolScope) => Promise<ToolAnswer> }> = {
  get_follow_ups: {
    description: "The follow-ups on this conversation: title, due time, status and priority of each.",
    async read({ conversation }) {
      const query = briefTasksQuery();
      const tasks = await prisma.task.findMany({
        ...query,
        where: { AND: [{ conversationId: conversation.id }, query.where] },
      });

      return {
        rows: {
          tasks: tasks.map(({ id, status, priority, dueDate, updatedAt }) => ({
            id,
            status,
            priority,
            dueDate: dueDate.toISOString(),
            updatedAt: updatedAt.toISOString(),
          })),
        },
        content: tasks.map(followUpForModel),
      };
    },
  },

  get_customer_vehicles: {
    description: "This customer's vehicles: year, make, model, mileage, and how each relates to them (owned, trade-in, interested in, in for service).",
    async read({ conversation }) {
      const vehicles = await prisma.customerVehicle.findMany(vehiclesQuery(conversation.customerId));

      return {
        rows: { vehicles: vehicles.map(tracedVehicle) },
        content: vehicles.map(({ year, make, model, mileage, relationship }) => ({
          year,
          make,
          model,
          mileage,
          relationship,
        })),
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
          select: { id: true, name: true, body: true, updatedAt: true },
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
        .map(({ id, name, body, updatedAt }) => ({ id, name, updatedAt, filled: fillTemplate(body, context) }))
        .filter(({ filled }) => filled.blanks.length === 0)
        .slice(0, MAX_TEMPLATES);

      return {
        rows: {
          templates: ready.map(({ id, updatedAt }) => ({ id, updatedAt: updatedAt.toISOString() })),
          vehicles: vehicles.map(tracedVehicle),
        },
        content: ready.map(({ name, filled }) => ({ name, body: filled.body })),
      };
    },
  },
};

/** Shaped like the name of a tool or an argument, rather than like something somebody said. */
const IDENTIFIER = /^[a-z][a-z_]{0,63}$/i;

/**
 * A call's arguments as the trace keeps them: "{}" for none, which is the only
 * valid call. The model wrote anything else, and it may have copied a
 * customer's words there, so only the names and types it sent are kept.
 */
function describeArguments(rawArguments: string) {
  if (rawArguments.trim() === "") {
    return "{}";
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(rawArguments);
  } catch {
    return "(not JSON)";
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return "(not an object)";
  }

  const types = Object.entries(parsed)
    .slice(0, 5)
    .map(([name, value]) => [IDENTIFIER.test(name) ? name : "(other)", typeof value]);

  return JSON.stringify(Object.fromEntries(types));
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
    async run(turn, name, rawArguments, signal) {
      const started = performance.now();
      const entry: BriefToolTraceEntry = {
        turn,
        tool: IDENTIFIER.test(name) ? name : "(not a tool name)",
        arguments: describeArguments(rawArguments),
        outcome: "UNFINISHED",
        ms: 0,
      };
      trace.push(entry);

      const settle = (result: Partial<BriefToolTraceEntry>) => {
        if (!signal.aborted) {
          Object.assign(entry, result, { ms: Math.round(performance.now() - started) });
        }
      };

      try {
        if (trace.length > MAX_BRIEF_TOOL_CALLS) {
          throw new BriefToolError("TOO_MANY_CALLS", `A brief may call ${MAX_BRIEF_TOOL_CALLS} tools.`);
        }

        if (!Object.hasOwn(TOOLS, name)) {
          throw new BriefToolError("UNKNOWN_TOOL", "There is no such tool.");
        }

        if (entry.arguments !== "{}") {
          throw new BriefToolError("BAD_ARGUMENTS", "Tools take no arguments.");
        }

        const conversation = await authorise(conversationId, staffUserId);
        const { rows, content } = await TOOLS[name].read({ conversation, dealershipName });

        settle({ outcome: "OK", returned: content.length, rows });

        return JSON.stringify(content);
      } catch (error) {
        const outcome = error instanceof BriefToolError ? error.outcome : "ERROR";
        const message = redactProviderSecrets(error instanceof Error ? error.message : "The tool failed.").slice(0, 300);

        settle({ outcome, error: message });

        throw new Error(`The AI ops brief's tool call failed (${entry.tool}, ${outcome}): ${message}`);
      }
    },
  };
}
