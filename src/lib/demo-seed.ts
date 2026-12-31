import { hash } from "bcryptjs";
import {
  ConsentEventKind,
  ConsentMethod,
  ConversationStatus,
  DeliveryStatus,
  Department,
  MessageDirection,
  MessageKind,
  NotificationType,
  PreferredContactMethod,
  type Prisma,
  type PrismaClient,
  ProductEventType,
  Priority,
  Role,
  SmsConsentStatus,
  TaskStatus,
  VehicleRelationship,
} from "../generated/prisma/client";
import {
  defaultDealershipSettings,
  defaultTagData,
  defaultTemplateData,
} from "../../prisma/baseline-data";
import {
  type AiOpsBriefResult,
  type BriefBudget,
  generateAiOpsBrief,
  getAiOpsBriefModel,
  isAiOpsBriefConfigured,
  redactProviderSecrets,
} from "./ai/ops-brief";
import { demoAiDailyCapApplies, takeDemoAiCall } from "./ai/demo-cap";
import { recordSampleThreads, type SampleThreads } from "./ai/demo-sample";
import { inboundConsentEffect } from "./consent";
import { lockedConsentStatus, recordConsentEvent } from "./consent-ledger";
import { demoStaleBriefCustomerPhone, demoUnbriefedCustomerSavedBrief } from "./demo-fixtures";
import { notificationPriority, notificationSubjectColumns } from "./notification-facts";

const dealershipName = defaultDealershipSettings.dealershipName;

const minutesFromNow = (minutes: number) =>
  new Date(Date.now() + minutes * 60 * 1000);

const hoursFromNow = (hours: number) =>
  new Date(Date.now() + hours * 60 * 60 * 1000);

const daysFromNow = (days: number) =>
  new Date(Date.now() + days * 24 * 60 * 60 * 1000);

type SeedMessage = readonly [MessageDirection, string, DeliveryStatus];

type CustomerSeedEntry = {
  name: string;
  phone: string;
  email: string;
  vehicle: readonly [number, string, string, string, string, number, VehicleRelationship];
  department: Department;
  assignedUserId: string | null;
  priority: Priority;
  status: ConversationStatus;
  tagNames: readonly string[];
  subject: string;
  messages: readonly SeedMessage[];
  task: string;
  taskStatus?: TaskStatus;
  dueDate: Date;
  preferredContactMethod?: PreferredContactMethod;
  // Consent a person recorded before the thread, for a customer who has not
  // texted in. Everyone else's consent comes from their own seeded texts.
  staffConsent?: {
    method: typeof ConsentMethod.VERBAL_AT_COUNTER | typeof ConsentMethod.WRITTEN_FORM;
    evidence: string;
    occurredAt: Date;
  };
  customerNotes?: string;
};

/**
 * A seeded customer's consent, written the way the real writers write it: a
 * person's recorded consent through the ledger, and each seeded text through
 * the webhook's own rule, replayed from a customer Attend has not met.
 *
 * Only once. A reseed recreates the texts at times relative to now, and
 * replaying them over a customer who already has a history would append a
 * "texted first" newer than whatever that history ends in - a STOP recorded
 * since the last seed included, which owner decision 4 says an ordinary text
 * never undoes. The ledger is never rewritten, so an existing history is left
 * exactly as it stands. Checked under the lock the ledger writer takes.
 */
export async function seedCustomerConsent(
  prisma: PrismaClient,
  input: {
    customerId: string;
    staffConsent?: NonNullable<CustomerSeedEntry["staffConsent"]> & { recordedByUserId: string };
    inbound: ReadonlyArray<{ id: string; body: string; createdAt: Date }>;
  },
) {
  return prisma.$transaction(async (tx) => {
    await lockedConsentStatus(tx, input.customerId);

    if ((await tx.consentEvent.count({ where: { customerId: input.customerId } })) > 0) {
      return false;
    }

    let consent: SmsConsentStatus = SmsConsentStatus.NONE;

    if (input.staffConsent) {
      await recordConsentEvent(tx, {
        customerId: input.customerId,
        kind: ConsentEventKind.GRANTED,
        method: input.staffConsent.method,
        recordedByUserId: input.staffConsent.recordedByUserId,
        evidence: input.staffConsent.evidence,
        occurredAt: input.staffConsent.occurredAt,
      });
      consent = SmsConsentStatus.GRANTED;
    }

    for (const message of input.inbound) {
      const effect = inboundConsentEffect(consent, message.body);

      if (effect) {
        await recordConsentEvent(tx, {
          customerId: input.customerId,
          ...effect,
          messageId: message.id,
          occurredAt: message.createdAt,
        });
        consent = effect.kind === ConsentEventKind.GRANTED ? SmsConsentStatus.GRANTED : SmsConsentStatus.REVOKED;
      }
    }

    return true;
  });
}

async function resetCustomerDemoData(prisma: PrismaClient, customerId: string) {
  await prisma.notification.deleteMany({
    where: {
      OR: [
        { conversation: { customerId } },
        { task: { customerId } },
      ],
    },
  });
  await prisma.productEvent.deleteMany({
    where: { conversation: { customerId } },
  });
  await prisma.conversationAiInsight.deleteMany({
    where: { conversation: { customerId } },
  });
  await prisma.message.deleteMany({
    where: { conversation: { customerId } },
  });
  await prisma.task.deleteMany({ where: { customerId } });
  await prisma.conversation.deleteMany({ where: { customerId } });
  await prisma.customerVehicle.deleteMany({ where: { customerId } });
  // Consent events are not reset: the ledger is never deleted from, demo or
  // not. The previous seed's events stay, their texts gone, and
  // seedCustomerConsent leaves a customer with a history alone.
}

async function createAiInsightWithEvents(prisma: PrismaClient, input: {
  conversationId: string;
  // An ambient-pass brief has no requesting human, matching what the real pass writes.
  requestedByUserId: string | null;
  model?: string;
  summary: string;
  customerNeed: string;
  riskLevel: Priority;
  riskReasons: string[];
  escalationRecommended: boolean;
  escalationReason?: string | null;
  suggestedDepartment?: Department | null;
  suggestedNextAction: string;
  suggestedReply?: string | null;
  suggestedTaskTitle?: string | null;
  confidence: number;
  acceptedAt?: Date | null;
  dismissedAt?: Date | null;
  events: Array<{
    type: ProductEventType;
    userId: string | null;
    createdAt?: Date;
    metadata?: Prisma.InputJsonValue;
  }>;
}) {
  const generatedEvent = input.events.find((event) => event.type === ProductEventType.AI_INSIGHT_GENERATED);

  if (!generatedEvent?.createdAt) {
    throw new Error("Seeded AI insight requires an AI_INSIGHT_GENERATED event with a deterministic createdAt.");
  }

  const generatedAt = generatedEvent.createdAt;
  const insight = await prisma.conversationAiInsight.create({
    data: {
      conversationId: input.conversationId,
      requestedByUserId: input.requestedByUserId,
      model: input.model ?? "seeded-demo",
      summary: input.summary,
      customerNeed: input.customerNeed,
      riskLevel: input.riskLevel,
      riskReasons: input.riskReasons,
      escalationRecommended: input.escalationRecommended,
      escalationReason: input.escalationReason ?? null,
      suggestedDepartment: input.suggestedDepartment ?? null,
      suggestedNextAction: input.suggestedNextAction,
      suggestedReply: input.suggestedReply ?? null,
      suggestedTaskTitle: input.suggestedTaskTitle ?? null,
      confidence: input.confidence,
      createdAt: generatedAt,
      acceptedAt: input.acceptedAt ?? null,
      dismissedAt: input.dismissedAt ?? null,
    },
  });

  for (const event of input.events) {
    await prisma.productEvent.upsert({
      where: {
        type_aiInsightId: {
          type: event.type,
          aiInsightId: insight.id,
        },
      },
      update: {},
      create: {
        type: event.type,
        userId: event.userId,
        conversationId: input.conversationId,
        aiInsightId: insight.id,
        metadata: event.metadata,
        createdAt: event.createdAt,
      },
    });
  }

  return insight;
}


const SEEDED_FALLBACK_MODEL = "seeded-demo";

/**
 * The seeded event's own metadata, so regenerating a brief keeps every key the
 * seed chose for it rather than replacing them with a fresh object.
 */
function seededEventMetadata(metadata: Prisma.JsonValue | null | undefined) {
  return metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {};
}

function seedAiBriefsEnabled() {
  return process.env.SEED_AI_BRIEFS?.trim().toLowerCase() !== "false";
}

/**
 * The follow-up Renee Whitlock's brief suggests. docs/demo-script.md presses
 * "Use as follow-up" on it, and the brief offers that button only while no open
 * follow-up on the thread carries the same title. So her seeded follow-up is
 * worded apart from this, and regeneration may not replace it: a model that is
 * shown the open follow-ups hands one of their titles back often enough to
 * take the button away.
 */
export const warrantySuggestedFollowUp = "Escalate GS warranty claim to service manager";

/**
 * The follow-up Renee Whitlock's thread is seeded with, already overdue. Worded
 * apart from `warrantySuggestedFollowUp` on purpose: an open follow-up with the
 * suggested title swaps "Use as follow-up" for "See the follow-up".
 */
export const warrantySeededFollowUp = "Call Renee back about the warranty approval";

/**
 * Insight fields the demo script asserts by value, keyed by conversation subject.
 *
 * docs/demo-script.md reads Renee Whitlock's suggested next action out loud word
 * for word, names her risk and escalation, leans on her sitting at the top of the
 * ranked queue, presses "Use as follow-up" on her suggested follow-up, and calls
 * Kelsey Nakamura's thread low risk to make the contrast.
 * Regeneration applies real model output to every other field, but these are held
 * so a reseed cannot leave the script describing a screen that says something else.
 *
 * Keep this list as short as the script requires. Every entry is a field a viewer
 * with a key sees that is written rather than inferred, which is a cost, so it is
 * disclosed in the README's seed section.
 */
const demoScriptPinnedFields: Record<string, Partial<AiOpsBriefResult>> = {
  "RO 48257 warranty claim": {
    riskLevel: Priority.URGENT,
    escalationRecommended: true,
    escalationReason:
      "The claim is stalled with the regional rep, which is above what the advisor can resolve alone.",
    suggestedNextAction:
      "Get the service manager on the warranty claim today and give the customer a dated commitment.",
    suggestedTaskTitle: warrantySuggestedFollowUp,
  },
  "First service scheduling": {
    riskLevel: Priority.LOW,
  },
};

/**
 * A regenerated brief with the held fields put back. The demo script quotes a
 * few of these values verbatim and presses a button on one, so regeneration is
 * not allowed to replace them. Everything else on the row is model output.
 */
export function withDemoScriptPins(subject: string | null, generated: AiOpsBriefResult): AiOpsBriefResult {
  return { ...generated, ...(subject ? demoScriptPinnedFields[subject] ?? {} : {}) };
}

/**
 * Replaces the written fallback briefs with real model output.
 *
 * The seed always writes pre-written briefs for the main demo conversations so the
 * app is never empty. When a key is configured, this regenerates those same rows
 * through the real inference path, so a viewer sees genuine output rather than
 * pre-written text. A conversation whose call fails keeps its fallback, which
 * is why the demo cannot break on a provider outage.
 *
 * Every regenerated brief is a paid call, made one after another. The budget
 * belongs to the caller and has been running since the seed began, so the
 * destructive recreate that precedes this draws it down too: an invocation with
 * nothing left regenerates nothing rather than starting a call it cannot finish,
 * and says so on the line below. Set SEED_AI_BRIEFS=false to skip.
 *
 * On the demo's deployment each call is also filed against the demo's daily
 * allowance, and the regeneration stops where that allowance does.
 */
async function upgradeSeededBriefsWithRealAi(prisma: PrismaClient, samples: SampleThreads, hasBudget: BriefBudget) {
  if (!isAiOpsBriefConfigured() || !seedAiBriefsEnabled()) {
    return;
  }

  const model = getAiOpsBriefModel();
  const fallbackInsights = await prisma.conversationAiInsight.findMany({
    where: { model: SEEDED_FALLBACK_MODEL, conversationId: { in: Object.keys(samples) } },
    include: {
      events: { where: { type: ProductEventType.AI_INSIGHT_GENERATED } },
      conversation: {
        include: {
          customer: true,
          messages: { orderBy: { createdAt: "asc" }, include: { sender: true } },
          tasks: true,
        },
      },
    },
  });

  let allowanceSpent = false;
  let regenerated = 0;
  let attempted = 0;

  for (const insight of fallbackInsights) {
    if (!hasBudget()) {
      break;
    }

    const { conversation } = insight;
    // Only what this seed wrote: the demo may already be open to a visitor.
    const sample = samples[conversation.id];

    try {
      if (
        demoAiDailyCapApplies() &&
        !(await takeDemoAiCall({ source: "seed", userId: null, conversationId: conversation.id }, prisma))
      ) {
        allowanceSpent = true;
        break;
      }

      attempted += 1;

      const generated = await generateAiOpsBrief({
        dealershipName,
        conversation: {
          id: conversation.id,
          department: conversation.department,
          status: conversation.status,
          priority: conversation.priority,
          subject: conversation.subject,
          customer: {
            name: sample.customerName,
            smsConsent: conversation.customer.smsConsent,
            notes: sample.customerNotes,
          },
          messages: conversation.messages.filter(({ id }) => sample.messageIds.includes(id)).map((message) => ({
            direction: message.direction,
            body: message.body,
            deliveryStatus: message.deliveryStatus,
            createdAt: message.createdAt,
            senderName: message.sender?.name ?? null,
          })),
          tasks: conversation.tasks.filter(({ id }) => sample.taskIds.includes(id)).map((task) => ({
            title: task.title,
            dueDate: task.dueDate,
            status: task.status,
            priority: task.priority,
          })),
        },
      });

      const brief = withDemoScriptPins(conversation.subject, generated);

      // createdAt is deliberately left alone: the seeded timestamps are what make
      // the demo read as "the pass already ran before you got here".
      await prisma.$transaction([
        prisma.conversationAiInsight.update({
          where: { id: insight.id },
          data: {
            model,
            summary: brief.summary,
            customerNeed: brief.customerNeed,
            riskLevel: brief.riskLevel,
            riskReasons: brief.riskReasons,
            escalationRecommended: brief.escalationRecommended,
            escalationReason: brief.escalationReason,
            suggestedDepartment: brief.suggestedDepartment,
            suggestedNextAction: brief.suggestedNextAction,
            suggestedReply: brief.suggestedReply,
            suggestedTaskTitle: brief.suggestedTaskTitle,
            confidence: brief.confidence,
          },
        }),
        // The event picks up the regenerated row's model and risk so the two
        // records never disagree about what produced the brief. Its seeded
        // source is preserved: the demo quota excludes on it, and the advisor
        // lane deliberately reads as ambient_pass rather than as seed.
        prisma.productEvent.update({
          where: {
            type_aiInsightId: {
              type: ProductEventType.AI_INSIGHT_GENERATED,
              aiInsightId: insight.id,
            },
          },
          data: {
            metadata: {
              ...seededEventMetadata(insight.events[0]?.metadata),
              model,
              riskLevel: brief.riskLevel,
              escalationRecommended: brief.escalationRecommended,
            },
          },
        }),
      ]);

      regenerated += 1;
    } catch (error) {
      console.warn(
        `Kept the written fallback brief for ${conversation.customer.name}: ${redactProviderSecrets(
          error instanceof Error ? error.message : "AI provider failed.",
        )}`,
      );
    }
  }

  const unattempted = fallbackInsights.length - attempted;

  console.log(
    `Regenerated ${regenerated} of ${fallbackInsights.length} seeded AI briefs with ${model}.${
      unattempted > 0
        ? ` ${
            allowanceSpent ? "The demo's daily AI allowance" : "The invocation budget"
          } ran out, so ${unattempted} kept their written fallback untried.`
        : ""
    }`,
  );
}

/**
 * Rebuilds the demo dataset from scratch.
 *
 * `hasBudget` belongs to whoever owns the invocation. /api/demo/reseed starts
 * one with the request, so the recreate below and the brief regeneration at the
 * end draw down the same clock. The CLI seed passes none and runs unbounded: a
 * terminal has no invocation to fit inside, and skipping regeneration there
 * would be a worse answer than taking the time.
 */
export async function seedDemoData(prisma: PrismaClient, hasBudget: BriefBudget = () => true) {
  const seedPassword = process.env.SEED_PASSWORD?.trim();

  if (!seedPassword && process.env.NODE_ENV === "production") {
    throw new Error("SEED_PASSWORD must be set to seed demo data in production.");
  }

  const demoPassword = seedPassword || "ctxdemo123";
  const passwordHash = await hash(demoPassword, 12);

  await prisma.dealershipSettings.upsert({
    where: { id: defaultDealershipSettings.id },
    update: {},
    create: defaultDealershipSettings,
  });

  const users = await Promise.all([
    prisma.user.upsert({
      where: { email: "admin@ctxchat.local" },
      update: { passwordHash },
      create: {
        name: "Cody Johnson",
        email: "admin@ctxchat.local",
        passwordHash,
        role: Role.ADMIN,
        department: Department.GENERAL,
      },
    }),
    prisma.user.upsert({
      where: { email: "gm@ctxchat.local" },
      update: { passwordHash },
      create: {
        name: "Dana Parker",
        email: "gm@ctxchat.local",
        passwordHash,
        role: Role.MANAGER,
        department: Department.GENERAL,
      },
    }),
    prisma.user.upsert({
      where: { email: "sales@ctxchat.local" },
      update: { passwordHash },
      create: {
        name: "Mason Reed",
        email: "sales@ctxchat.local",
        passwordHash,
        role: Role.SALES,
        department: Department.SALES,
      },
    }),
    prisma.user.upsert({
      where: { email: "service@ctxchat.local" },
      update: { passwordHash },
      create: {
        name: "Alyssa Torres",
        email: "service@ctxchat.local",
        passwordHash,
        role: Role.SERVICE,
        department: Department.SERVICE,
      },
    }),
    prisma.user.upsert({
      where: { email: "parts@ctxchat.local" },
      update: { passwordHash },
      create: {
        name: "Ben Whitaker",
        email: "parts@ctxchat.local",
        passwordHash,
        role: Role.PARTS,
        department: Department.PARTS,
      },
    }),
  ]);

  const [admin, manager, sales, service, parts] = users;

  await prisma.notification.deleteMany();

  const tags = new Map<string, string>();
  for (const [name, color] of defaultTagData) {
    const tag = await prisma.tag.upsert({
      where: { name },
      update: { color },
      create: { name, color },
    });
    tags.set(name, tag.id);
  }

  await prisma.template.deleteMany();
  await prisma.template.createMany({
    data: defaultTemplateData,
  });

  const customerData: CustomerSeedEntry[] = [
    {
      name: "Evan Brooks",
      phone: "+15125550101",
      email: "evan.brooks@example.com",
      vehicle: [2025, "Ducati", "Panigale V4", "ZDM1AAAW9PB001001", "D25014", 6, VehicleRelationship.INTERESTED] as const,
      department: Department.SALES,
      assignedUserId: sales.id,
      priority: Priority.URGENT,
      status: ConversationStatus.WAITING_ON_STAFF,
      tagNames: ["Hot lead"],
      subject: "Panigale V4 availability",
      messages: [
        [MessageDirection.INBOUND, "Is the red Panigale V4 still available? I can come by after lunch.", DeliveryStatus.RECEIVED],
        [MessageDirection.OUTBOUND, "It is available. I can have it pulled up front around 1:30.", DeliveryStatus.DELIVERED],
        [MessageDirection.INBOUND, "Great. Can you send the OTD number before I leave work?", DeliveryStatus.RECEIVED],
        [MessageDirection.INTERNAL, "Sales floor confirmed red Panigale is still available.", DeliveryStatus.INTERNAL],
        [MessageDirection.INBOUND, "If the number works I can put a deposit down today.", DeliveryStatus.RECEIVED],
      ] as const,
      task: "Send Panigale V4 OTD quote",
      taskStatus: TaskStatus.DONE,
      dueDate: hoursFromNow(2),
    },
    {
      name: "Nina Caldwell",
      phone: demoStaleBriefCustomerPhone,
      email: "nina.caldwell@example.com",
      vehicle: [2023, "Triumph", "Tiger 900", "SMTDAD85HPT001234", "U24088", 8420, VehicleRelationship.SERVICE_UNIT] as const,
      department: Department.SERVICE,
      assignedUserId: service.id,
      priority: Priority.HIGH,
      status: ConversationStatus.FOLLOW_UP_NEEDED,
      tagNames: ["Needs approval"],
      subject: "RO 48219 service update",
      messages: [
        [MessageDirection.INBOUND, "Any update on my Tiger? I need it for a trip this weekend.", DeliveryStatus.RECEIVED],
        [MessageDirection.INTERNAL, "RO 48219 waiting on customer approval for rear tire and brake pads.", DeliveryStatus.INTERNAL],
        [MessageDirection.OUTBOUND, "Estimate sent. We still need approval before we can complete the tire and brake work.", DeliveryStatus.DELIVERED],
        [MessageDirection.INBOUND, "I am in meetings, can someone leave a clear voicemail?", DeliveryStatus.RECEIVED],
      ] as const,
      task: "Call Nina with estimate approval",
      dueDate: hoursFromNow(-3),
    },
    {
      name: "Marco Silva",
      phone: "+15125550103",
      email: "marco.silva@example.com",
      vehicle: [2024, "Aprilia", "Tuareg 660", "ZD4KGUA08RS000444", "A24031", 1200, VehicleRelationship.OWNED] as const,
      department: Department.PARTS,
      assignedUserId: parts.id,
      priority: Priority.NORMAL,
      status: ConversationStatus.WAITING_ON_STAFF,
      tagNames: ["Parts delay"],
      subject: "Tires arrival",
      messages: [
        [MessageDirection.INBOUND, "Did the Pirelli tires for my Tuareg arrive yet?", DeliveryStatus.RECEIVED],
        [MessageDirection.OUTBOUND, "Front arrived this morning. Rear is still showing tomorrow.", DeliveryStatus.SENT],
        [MessageDirection.INTERNAL, "Rear tire ETA slipped from supplier; check alternate distributor.", DeliveryStatus.INTERNAL],
      ] as const,
      task: "Text Marco when rear tire lands",
      dueDate: daysFromNow(1),
    },
    {
      name: "Jules Bennett",
      phone: "+15125550104",
      email: "jules.bennett@example.com",
      vehicle: [2024, "Ducati", "Multistrada V4", "ZDM2A00W4RB002210", "D24077", 55, VehicleRelationship.INTERESTED] as const,
      department: Department.GENERAL,
      assignedUserId: manager.id,
      priority: Priority.NORMAL,
      status: ConversationStatus.OPEN,
      tagNames: [],
      subject: "Missed call follow-up",
      staffConsent: {
        method: ConsentMethod.VERBAL_AT_COUNTER,
        evidence: "Asked us to text about the Multistrada V4 when they came by the showroom.",
        occurredAt: daysFromNow(-6),
      },
      messages: [
        [MessageDirection.OUTBOUND, "Hi Jules, sorry we missed your call. How can we help today?", DeliveryStatus.DELIVERED],
      ] as const,
      task: "Route missed call if no reply",
      dueDate: hoursFromNow(5),
    },
    {
      name: "Priya Patel",
      phone: "+15125550105",
      email: "priya.patel@example.com",
      vehicle: [2022, "Moto Guzzi", "V85 TT", "ZGULDU009NM000871", "S22104", 15400, VehicleRelationship.SERVICE_UNIT] as const,
      department: Department.SERVICE,
      assignedUserId: service.id,
      priority: Priority.HIGH,
      status: ConversationStatus.WAITING_ON_CUSTOMER,
      tagNames: ["Pickup ready"],
      subject: "Bike ready for pickup",
      staffConsent: {
        method: ConsentMethod.WRITTEN_FORM,
        evidence: "Ticked the text-updates box on the signed service ticket for the V85 TT.",
        occurredAt: daysFromNow(-3),
      },
      messages: [
        [MessageDirection.OUTBOUND, "Your V85 TT is ready for pickup. We are here until 6.", DeliveryStatus.DELIVERED],
        [MessageDirection.INTERNAL, "RO paid. Bike parked in service delivery row.", DeliveryStatus.INTERNAL],
      ] as const,
      task: "Confirm pickup time",
      dueDate: hoursFromNow(1),
    },
    // The service advisor is the primary user, so her lane carries enough
    // volume and enough spread of risk for the AI pass to have something to
    // rank. Without that, the ranked queue has nothing to prove.
    {
      name: "Renee Whitlock",
      phone: "+15125550110",
      email: "renee.whitlock@example.com",
      vehicle: [2023, "BMW", "R 1250 GS", "WB10J0304P6G12345", "S23117", 21750, VehicleRelationship.SERVICE_UNIT] as const,
      department: Department.SERVICE,
      assignedUserId: service.id,
      priority: Priority.URGENT,
      status: ConversationStatus.WAITING_ON_STAFF,
      tagNames: ["Needs approval"],
      subject: "RO 48257 warranty claim",
      messages: [
        [MessageDirection.INBOUND, "This is the third time I have asked about the warranty claim on my GS. It has been in your shop for nine days.", DeliveryStatus.RECEIVED],
        [MessageDirection.INTERNAL, "Warranty claim submitted 9 days ago, still unpaid. Regional rep has not replied to two emails.", DeliveryStatus.INTERNAL],
        [MessageDirection.OUTBOUND, "I am chasing the warranty approval today and will call you the moment it clears.", DeliveryStatus.DELIVERED],
        [MessageDirection.INBOUND, "I need a real answer or I want the bike back unrepaired. Who is your service manager?", DeliveryStatus.RECEIVED],
      ] as const,
      task: warrantySeededFollowUp,
      dueDate: hoursFromNow(-5),
    },
    {
      name: "Ruben Ortega",
      phone: "+15125550111",
      email: "ruben.ortega@example.com",
      vehicle: [2020, "Yamaha", "Tenere 700", "JYARM31E0LA001988", "S20044", 34110, VehicleRelationship.SERVICE_UNIT] as const,
      department: Department.SERVICE,
      assignedUserId: service.id,
      priority: Priority.HIGH,
      status: ConversationStatus.WAITING_ON_STAFF,
      tagNames: [],
      subject: "RO 48261 intermittent stall",
      messages: [
        [MessageDirection.INBOUND, "Any word from the tech on the stalling? I dropped it off Thursday.", DeliveryStatus.RECEIVED],
        [MessageDirection.INTERNAL, "Tech could not reproduce the stall on the first road test. Needs a longer cold-start test.", DeliveryStatus.INTERNAL],
        [MessageDirection.INBOUND, "I am supposed to ride to Big Bend on Saturday. Should I make other plans?", DeliveryStatus.RECEIVED],
      ] as const,
      task: "Give Ruben a diagnostic answer before Saturday",
      dueDate: hoursFromNow(2),
    },
    {
      name: "Grant Delaney",
      phone: "+15125550112",
      email: "grant.delaney@example.com",
      vehicle: [2021, "Honda", "Africa Twin", "JH2SD0417MK100562", "S21079", 27400, VehicleRelationship.SERVICE_UNIT] as const,
      department: Department.SERVICE,
      assignedUserId: service.id,
      priority: Priority.HIGH,
      status: ConversationStatus.FOLLOW_UP_NEEDED,
      tagNames: [],
      subject: "RO 48244 repeat repair",
      messages: [
        [MessageDirection.INBOUND, "The fork seal you replaced last month is weeping again.", DeliveryStatus.RECEIVED],
        [MessageDirection.OUTBOUND, "Sorry about that. Bring it in and we will look at it under our workmanship warranty.", DeliveryStatus.DELIVERED],
        [MessageDirection.INTERNAL, "Comeback on RO 48244. Same tech, same fork. Check the seal supplier lot.", DeliveryStatus.INTERNAL],
      ] as const,
      task: "Book Grant's comeback and pull the original RO",
      dueDate: hoursFromNow(6),
    },
    {
      name: "Kelsey Nakamura",
      phone: "+15125550113",
      email: "kelsey.nakamura@example.com",
      vehicle: [2024, "Kawasaki", "Ninja 500", "JKAEXMF10RA004417", "S24132", 2610, VehicleRelationship.SERVICE_UNIT] as const,
      department: Department.SERVICE,
      assignedUserId: service.id,
      priority: Priority.LOW,
      status: ConversationStatus.OPEN,
      tagNames: [],
      subject: "First service scheduling",
      messages: [
        [MessageDirection.INBOUND, "My Ninja is coming up on its 600 mile service. What days do you have open next week?", DeliveryStatus.RECEIVED],
      ] as const,
      task: "Offer Kelsey two first-service slots",
      dueDate: daysFromNow(2),
    },
    {
      name: "Owen Price",
      phone: "+15125550106",
      email: "owen.price@example.com",
      vehicle: [2021, "Triumph", "Street Triple", "SMTL03NE7MT000219", "T21042", 9360, VehicleRelationship.TRADE_IN] as const,
      department: Department.SALES,
      assignedUserId: sales.id,
      priority: Priority.HIGH,
      status: ConversationStatus.FOLLOW_UP_NEEDED,
      tagNames: ["Trade-in"],
      subject: "Trade-in follow-up",
      messages: [
        [MessageDirection.INBOUND, "I uploaded photos of my Street Triple. What do you think it is worth?", DeliveryStatus.RECEIVED],
      ] as const,
      task: "Review Street Triple trade photos",
      dueDate: hoursFromNow(4),
    },
    {
      name: "Camila Reyes",
      phone: "+15125550107",
      email: "camila.reyes@example.com",
      vehicle: [2025, "Aprilia", "RSV4", "ZD4KZUA09SS000321", "A25009", 4, VehicleRelationship.INTERESTED] as const,
      department: Department.FINANCE,
      assignedUserId: manager.id,
      priority: Priority.HIGH,
      status: ConversationStatus.OPEN,
      tagNames: ["Financing", "Hot lead"],
      subject: "Financing question",
      messages: [
        [MessageDirection.INBOUND, "Can you text me the financing options on the RSV4?", DeliveryStatus.RECEIVED],
        [MessageDirection.OUTBOUND, "Yes. I can send the worksheet with estimated monthly options and cash due at signing.", DeliveryStatus.DELIVERED],
        [MessageDirection.INBOUND, "Please include the lowest payment option and the shortest term option.", DeliveryStatus.RECEIVED],
      ] as const,
      task: "Send finance worksheet options",
      dueDate: hoursFromNow(3),
    },
    {
      name: "Theo Hamilton",
      phone: "+15125550108",
      email: "theo.hamilton@example.com",
      vehicle: [2024, "MV Agusta", "Brutale", "ZCGM3R0W5RV000551", "M24018", 18, VehicleRelationship.INTERESTED] as const,
      department: Department.SALES,
      assignedUserId: null,
      priority: Priority.NORMAL,
      status: ConversationStatus.OPEN,
      tagNames: [],
      subject: "Test ride request",
      messages: [
        [MessageDirection.INBOUND, "Do you allow test rides on the MV Agusta Brutale?", DeliveryStatus.RECEIVED],
      ] as const,
      task: "Assign MV Brutale test ride request",
      dueDate: hoursFromNow(6),
    },
    {
      name: "Lena Ortiz",
      phone: "+15125550109",
      email: "lena.ortiz@example.com",
      vehicle: [2022, "Ducati", "Monster", "ZDM2A00W7NB003109", "U22166", 6900, VehicleRelationship.OWNED] as const,
      // In the service advisor's lane so `View demo` can open the one seeded
      // thread whose message box is locked.
      department: Department.SERVICE,
      assignedUserId: service.id,
      priority: Priority.NORMAL,
      status: ConversationStatus.WAITING_ON_STAFF,
      tagNames: [],
      subject: "Accessory availability",
      preferredContactMethod: PreferredContactMethod.PHONE,
      customerNotes: "SMS opt-out captured through seeded STOP workflow. Use phone or email for outreach.",
      messages: [
        [MessageDirection.INBOUND, "Do you have the lower Monster seat in stock?", DeliveryStatus.RECEIVED],
        [MessageDirection.INBOUND, "STOP", DeliveryStatus.RECEIVED],
        [MessageDirection.INTERNAL, "Customer opted out by SMS STOP. Do not send outbound SMS.", DeliveryStatus.INTERNAL],
      ] as const,
      task: "Follow up with Lena by phone or email",
      dueDate: hoursFromNow(7),
    },
  ];
  const seededPhones = customerData.map((entry) => entry.phone);
  // The text this seed writes, which is all the demo's model may read.
  const samples: SampleThreads = {};

  for (const entry of customerData) {
    const customerNotes = entry.customerNotes ?? `${entry.name} is part of the ${dealershipName} demo workflow.`;
    const customer = await prisma.customer.upsert({
      where: { phone: entry.phone },
      update: {
        name: entry.name,
        email: entry.email,
        preferredContactMethod: entry.preferredContactMethod ?? PreferredContactMethod.SMS,
        notes: customerNotes,
        timeZone: null,
      },
      create: {
        name: entry.name,
        phone: entry.phone,
        email: entry.email,
        preferredContactMethod: entry.preferredContactMethod ?? PreferredContactMethod.SMS,
        notes: customerNotes,
      },
    });

    await resetCustomerDemoData(prisma, customer.id);

    const [year, make, model, vin, stockNumber, mileage, relationship] = entry.vehicle;
    await prisma.customerVehicle.create({
      data: {
        customerId: customer.id,
        year,
        make,
        model,
        vin,
        stockNumber,
        mileage,
        relationship,
      },
    });

    const messageTimes = entry.messages.map((_, index) => hoursFromNow(-entry.messages.length + index));
    const lastMessageCreatedAt = messageTimes.at(-1) ?? new Date();
    const conversation = await prisma.conversation.create({
      data: {
        customerId: customer.id,
        assignedUserId: entry.assignedUserId,
        department: entry.department,
        priority: entry.priority,
        status: entry.status,
        subject: entry.subject,
        unread: entry.messages.at(-1)?.[0] === MessageDirection.INBOUND,
        lastMessageAt: lastMessageCreatedAt,
      },
    });

    const sample = { customerName: entry.name, customerNotes, messageIds: [] as string[], taskIds: [] as string[] };
    samples[conversation.id] = sample;

    const inbound: Array<{ id: string; body: string; createdAt: Date }> = [];

    for (const [index, message] of entry.messages.entries()) {
      const [direction, body, deliveryStatus] = message;
      const created = await prisma.message.create({
        data: {
          conversationId: conversation.id,
          senderUserId:
            direction === MessageDirection.OUTBOUND
              ? entry.assignedUserId ?? manager.id
              : direction === MessageDirection.INTERNAL
                ? admin.id
                : null,
          direction,
          kind: direction === MessageDirection.INTERNAL ? MessageKind.NOTE : MessageKind.SMS,
          body,
          deliveryStatus,
          createdAt: messageTimes[index],
        },
      });

      sample.messageIds.push(created.id);

      if (direction === MessageDirection.INBOUND) {
        inbound.push(created);
      }
    }

    for (const tagName of entry.tagNames) {
      const tagId = tags.get(tagName);
      if (tagId) {
        await prisma.conversationTag.create({
          data: { conversationId: conversation.id, tagId },
        });
      }
    }

    const task = await prisma.task.create({
      data: {
        title: entry.task,
        customerId: customer.id,
        conversationId: conversation.id,
        assignedUserId: entry.assignedUserId,
        department: entry.department,
        dueDate: entry.dueDate,
        priority: entry.priority,
        status: entry.taskStatus ?? TaskStatus.OPEN,
      },
    });
    sample.taskIds.push(task.id);

    await seedCustomerConsent(prisma, {
      customerId: customer.id,
      staffConsent: entry.staffConsent
        ? { ...entry.staffConsent, recordedByUserId: entry.assignedUserId ?? manager.id }
        : undefined,
      inbound,
    });
  }

  const seededConversations = await prisma.conversation.findMany({
    where: {
      customer: {
        phone: { in: seededPhones },
      },
    },
    include: {
      customer: true,
      assignedUser: true,
      messages: true,
      tasks: true,
    },
    orderBy: { createdAt: "asc" },
  });

  const panigaleLead = seededConversations.find((conversation) =>
    conversation.subject?.includes("Panigale"),
  );
  const tigerService = seededConversations.find((conversation) =>
    conversation.subject?.includes("RO 48219"),
  );
  const mvTestRide = seededConversations.find((conversation) =>
    conversation.subject?.includes("Test ride"),
  );
  const tiresParts = seededConversations.find((conversation) =>
    conversation.subject?.includes("Tires"),
  );
  const financeLead = seededConversations.find((conversation) =>
    conversation.subject?.includes("Financing"),
  );
  const smsOptOutConversation = seededConversations.find((conversation) =>
    conversation.customer.name === "Lena Ortiz",
  );
  const warrantyService = seededConversations.find((conversation) =>
    conversation.subject?.includes("RO 48257"),
  );
  const stallService = seededConversations.find((conversation) =>
    conversation.subject?.includes("RO 48261"),
  );
  const comebackService = seededConversations.find((conversation) =>
    conversation.subject?.includes("RO 48244"),
  );
  const firstService = seededConversations.find((conversation) =>
    conversation.subject?.includes("First service"),
  );

  if (panigaleLead) {
    await prisma.notification.createMany({
      data: [
        {
          ...notificationSubjectColumns({
            type: NotificationType.SLA_MISSED,
            conversationId: panigaleLead.id,
          }),
          title: "Sales response SLA missed",
          body: `${panigaleLead.customer.name} asked for an OTD number and still needs a staff response.`,
          recipientUserId: manager.id,
          department: panigaleLead.department,
          priority: notificationPriority(NotificationType.SLA_MISSED, panigaleLead.priority),
          dueAt: hoursFromNow(-1),
        },
        {
          ...notificationSubjectColumns({
            type: NotificationType.NEW_INBOUND_MESSAGE,
            conversationId: panigaleLead.id,
            raisedByMessageId: panigaleLead.messages.at(-1)?.id,
          }),
          title: "New customer message",
          body: `${panigaleLead.customer.name}: Can you send the OTD number?`,
          recipientUserId: sales.id,
          department: panigaleLead.department,
          priority: notificationPriority(
            NotificationType.NEW_INBOUND_MESSAGE,
            panigaleLead.priority,
          ),
        },
      ],
    });
  }

  if (tigerService?.tasks[0]) {
    await prisma.notification.create({
      data: {
        ...notificationSubjectColumns({
          type: NotificationType.FOLLOW_UP_OVERDUE,
          taskId: tigerService.tasks[0].id,
          conversationId: tigerService.id,
        }),
        title: "Follow-up overdue",
        body: `${tigerService.customer.name} needs estimate approval on RO 48219.`,
        recipientUserId: service.id,
        department: tigerService.department,
        priority: notificationPriority(
          NotificationType.FOLLOW_UP_OVERDUE,
          tigerService.tasks[0].priority,
        ),
        dueAt: tigerService.tasks[0].dueDate,
      },
    });
  }

  if (mvTestRide) {
    await prisma.notification.create({
      data: {
        ...notificationSubjectColumns({
          type: NotificationType.UNASSIGNED_CONVERSATION,
          conversationId: mvTestRide.id,
        }),
        title: "Unassigned sales lead",
        body: `${mvTestRide.customer.name} asked about an MV Agusta Brutale test ride.`,
        recipientUserId: manager.id,
        department: mvTestRide.department,
        priority: notificationPriority(
          NotificationType.UNASSIGNED_CONVERSATION,
          mvTestRide.priority,
        ),
        dueAt: hoursFromNow(-2),
      },
    });
  }

  if (tiresParts?.messages[1]) {
    await prisma.message.update({
      where: { id: tiresParts.messages[1].id },
      data: {
        deliveryStatus: DeliveryStatus.FAILED,
        errorMessage: "Carrier rejected message: unreachable destination.",
      },
    });
    await prisma.notification.create({
      data: {
        ...notificationSubjectColumns({
          type: NotificationType.MESSAGE_FAILED,
          conversationId: tiresParts.id,
          messageId: tiresParts.messages[1].id,
        }),
        title: "Message failed",
        body: `${tiresParts.customer.name}: Carrier rejected message: unreachable destination.`,
        recipientUserId: manager.id,
        department: tiresParts.department,
        priority: notificationPriority(NotificationType.MESSAGE_FAILED, tiresParts.priority),
      },
    });
  }

  if (panigaleLead) {
    const acceptedAt = minutesFromNow(-40);
    const followUpCreatedAt = minutesFromNow(-35);
    await createAiInsightWithEvents(prisma, {
      conversationId: panigaleLead.id,
      requestedByUserId: manager.id,
      summary: "Urgent Panigale lead is asking for an out-the-door number and is ready to place a deposit today.",
      customerNeed: "Needs final pricing before leaving work for a 1:30 visit.",
      riskLevel: Priority.URGENT,
      riskReasons: [
        "Customer is ready to buy today.",
        "Customer explicitly asked for pricing before arrival.",
        "Delayed response could lose the deposit.",
      ],
      escalationRecommended: true,
      escalationReason: "Sales manager should own the pricing response because the customer is purchase-ready.",
      suggestedDepartment: Department.SALES,
      suggestedNextAction: "Sales manager should send the OTD quote and confirm the 1:30 appointment.",
      suggestedReply: "Evan, I am confirming the OTD number now and will have the red Panigale ready for your 1:30 visit.",
      suggestedTaskTitle: "Send OTD quote and confirm 1:30 visit",
      confidence: 92,
      acceptedAt,
      events: [
        {
          type: ProductEventType.AI_INSIGHT_GENERATED,
          userId: manager.id,
          createdAt: minutesFromNow(-45),
          metadata: {
            model: "seeded-demo",
            riskLevel: Priority.URGENT,
            escalationRecommended: true,
            source: "seed",
          },
        },
        {
          type: ProductEventType.AI_RECOMMENDATION_ACCEPTED,
          userId: manager.id,
          createdAt: acceptedAt,
          metadata: { action: "ACCEPTED", source: "seed" },
        },
        {
          type: ProductEventType.AI_REPLY_COPIED,
          userId: sales.id,
          createdAt: minutesFromNow(-38),
          metadata: { action: "REPLY_COPIED", source: "seed" },
        },
        {
          type: ProductEventType.AI_FOLLOW_UP_CREATED,
          userId: manager.id,
          createdAt: followUpCreatedAt,
          metadata: { source: "seed" },
        },
      ],
    });
    const quoteTask = await prisma.task.create({
      data: {
        title: "Send OTD quote and confirm 1:30 visit",
        description: "Created from seeded AI Ops Brief recommendation.",
        customerId: panigaleLead.customerId,
        conversationId: panigaleLead.id,
        assignedUserId: sales.id,
        department: Department.SALES,
        dueDate: hoursFromNow(1),
        priority: Priority.URGENT,
        status: TaskStatus.OPEN,
        createdAt: followUpCreatedAt,
      },
    });
    samples[panigaleLead.id]?.taskIds.push(quoteTask.id);
  }

  if (tigerService) {
    const noteCreatedAt = minutesFromNow(-45);
    await createAiInsightWithEvents(prisma, {
      conversationId: tigerService.id,
      requestedByUserId: manager.id,
      ...demoUnbriefedCustomerSavedBrief,
      events: [
        {
          type: ProductEventType.AI_INSIGHT_GENERATED,
          userId: manager.id,
          createdAt: minutesFromNow(-50),
          metadata: {
            model: "seeded-demo",
            riskLevel: Priority.HIGH,
            escalationRecommended: true,
            source: "seed",
          },
        },
        {
          type: ProductEventType.AI_NOTE_CREATED,
          userId: service.id,
          createdAt: noteCreatedAt,
          metadata: { source: "seed" },
        },
      ],
    });
    const estimateNote = await prisma.message.create({
      data: {
        conversationId: tigerService.id,
        senderUserId: service.id,
        direction: MessageDirection.INTERNAL,
        kind: MessageKind.NOTE,
        body: "Customer needs estimate approval before weekend trip; service should call with tire and brake options.",
        deliveryStatus: DeliveryStatus.INTERNAL,
        createdAt: noteCreatedAt,
      },
    });
    samples[tigerService.id]?.messageIds.push(estimateNote.id);
    await prisma.conversation.update({
      where: { id: tigerService.id },
      data: { lastMessageAt: noteCreatedAt },
    });
  }

  if (tiresParts) {
    const dismissedAt = minutesFromNow(-52);
    await createAiInsightWithEvents(prisma, {
      conversationId: tiresParts.id,
      requestedByUserId: manager.id,
      summary: "Parts update is at risk because the outbound tire ETA message failed and the rear tire slipped.",
      customerNeed: "Needs an accurate rear tire ETA and a working outreach channel.",
      riskLevel: Priority.HIGH,
      riskReasons: [
        "Most recent outbound customer update failed.",
        "Supplier ETA changed after the customer asked for status.",
        "Parts delay can turn into a service pickup issue.",
      ],
      escalationRecommended: false,
      suggestedDepartment: Department.PARTS,
      suggestedNextAction: "Parts team should confirm the rear tire ETA, then call or resend the update.",
      suggestedReply: "Marco, the front tire is here. The rear ETA slipped, so we are checking an alternate distributor and will call with the confirmed timing.",
      suggestedTaskTitle: "Confirm rear tire ETA and update Marco",
      confidence: 84,
      dismissedAt,
      events: [
        {
          type: ProductEventType.AI_INSIGHT_GENERATED,
          userId: manager.id,
          createdAt: minutesFromNow(-55),
          metadata: {
            model: "seeded-demo",
            riskLevel: Priority.HIGH,
            escalationRecommended: false,
            source: "seed",
          },
        },
        {
          type: ProductEventType.AI_RECOMMENDATION_DISMISSED,
          userId: parts.id,
          createdAt: dismissedAt,
          metadata: { action: "DISMISSED", source: "seed" },
        },
      ],
    });
  }

  if (financeLead) {
    const acceptedAt = minutesFromNow(-30);
    await createAiInsightWithEvents(prisma, {
      conversationId: financeLead.id,
      requestedByUserId: manager.id,
      summary: "Finance lead wants payment options for the RSV4 and asked for two specific worksheet views.",
      customerNeed: "Needs lowest-payment and shortest-term financing options by text.",
      riskLevel: Priority.NORMAL,
      riskReasons: [
        "Customer is engaged and asking for purchase-path details.",
        "Finance response should compare options clearly.",
      ],
      escalationRecommended: false,
      suggestedDepartment: Department.FINANCE,
      suggestedNextAction: "Send finance worksheet options that compare lowest payment and shortest term.",
      suggestedReply: "Camila, I will send both options: lowest estimated monthly payment and shortest available term, with cash due at signing.",
      suggestedTaskTitle: "Send RSV4 finance worksheet options",
      confidence: 86,
      acceptedAt,
      events: [
        {
          type: ProductEventType.AI_INSIGHT_GENERATED,
          userId: manager.id,
          createdAt: minutesFromNow(-35),
          metadata: {
            model: "seeded-demo",
            riskLevel: Priority.NORMAL,
            escalationRecommended: false,
            source: "seed",
          },
        },
        {
          type: ProductEventType.AI_RECOMMENDATION_ACCEPTED,
          userId: manager.id,
          createdAt: acceptedAt,
          metadata: { action: "ACCEPTED", source: "seed" },
        },
        {
          type: ProductEventType.AI_REPLY_COPIED,
          userId: manager.id,
          createdAt: minutesFromNow(-28),
          metadata: { action: "REPLY_COPIED", source: "seed" },
        },
      ],
    });
  }

  if (smsOptOutConversation) {
    await createAiInsightWithEvents(prisma, {
      conversationId: smsOptOutConversation.id,
      requestedByUserId: manager.id,
      summary: "Customer asked about a Monster accessory but opted out by SMS STOP in the same thread.",
      customerNeed: "Needs accessory availability answered through a non-SMS channel.",
      riskLevel: Priority.NORMAL,
      riskReasons: [
        "Customer is opted out of SMS.",
        "Any outbound follow-up must use phone or email.",
      ],
      escalationRecommended: false,
      suggestedDepartment: Department.SERVICE,
      suggestedNextAction: "Use a non-SMS channel before any customer outreach because the customer is opted out.",
      suggestedReply: null,
      suggestedTaskTitle: "Follow up with Lena by phone or email",
      confidence: 93,
      events: [
        {
          type: ProductEventType.AI_INSIGHT_GENERATED,
          userId: manager.id,
          createdAt: minutesFromNow(-25),
          metadata: {
            model: "seeded-demo",
            riskLevel: Priority.NORMAL,
            escalationRecommended: false,
            source: "seed",
          },
        },
      ],
    });
  }

  if (warrantyService) {
    await createAiInsightWithEvents(prisma, {
      conversationId: warrantyService.id,
      requestedByUserId: null,
      summary: "Ninth day on an unpaid warranty claim, and the customer has now asked for the service manager.",
      customerNeed: "Wants a firm answer on the warranty claim or the bike back unrepaired.",
      riskLevel: Priority.URGENT,
      riskReasons: [
        "Customer asked the same question three times.",
        "Customer asked to speak to the service manager.",
        "Follow-up task is overdue and the claim is unresolved after nine days.",
      ],
      escalationRecommended: true,
      escalationReason: "The claim is stalled with the regional rep, which is above what the advisor can resolve alone.",
      suggestedDepartment: Department.SERVICE,
      suggestedNextAction: "Get the service manager on the warranty claim today and give the customer a dated commitment.",
      suggestedReply: "Renee, I have escalated your warranty claim to our service manager this morning. I will call you before 4pm today with a firm answer either way.",
      suggestedTaskTitle: warrantySuggestedFollowUp,
      confidence: 91,
      events: [
        {
          type: ProductEventType.AI_INSIGHT_GENERATED,
          userId: null,
          createdAt: minutesFromNow(-20),
          metadata: {
            model: "seeded-demo",
            riskLevel: Priority.URGENT,
            escalationRecommended: true,
            source: "ambient_pass",
          },
        },
      ],
    });
  }

  if (stallService) {
    await createAiInsightWithEvents(prisma, {
      conversationId: stallService.id,
      requestedByUserId: null,
      summary: "Diagnosis is incomplete and the customer has a Saturday ride that depends on the answer.",
      customerNeed: "Needs to know whether the bike will be ready for Saturday, or to make other plans.",
      riskLevel: Priority.HIGH,
      riskReasons: [
        "Technician could not reproduce the fault on the first road test.",
        "Customer has a dated trip dependency.",
      ],
      escalationRecommended: false,
      suggestedDepartment: Department.SERVICE,
      suggestedNextAction: "Confirm the cold-start test is scheduled, then tell the customer today whether Saturday is realistic.",
      suggestedReply: "Ruben, the tech could not reproduce the stall on the first road test, so we are running a cold-start test in the morning. I will confirm by tomorrow afternoon whether Saturday is realistic.",
      suggestedTaskTitle: "Give Ruben a diagnostic answer before Saturday",
      confidence: 84,
      events: [
        {
          type: ProductEventType.AI_INSIGHT_GENERATED,
          userId: null,
          createdAt: minutesFromNow(-20),
          metadata: {
            model: "seeded-demo",
            riskLevel: Priority.HIGH,
            escalationRecommended: false,
            source: "ambient_pass",
          },
        },
      ],
    });
  }

  if (comebackService) {
    await createAiInsightWithEvents(prisma, {
      conversationId: comebackService.id,
      requestedByUserId: null,
      summary: "Repeat failure of a fork seal replaced last month, already accepted as a workmanship comeback.",
      customerNeed: "Wants the same repair done again without paying for it twice.",
      riskLevel: Priority.HIGH,
      riskReasons: [
        "Second failure of the same component within a month.",
        "Comeback work is unbilled labor until the cause is found.",
      ],
      escalationRecommended: false,
      suggestedDepartment: Department.SERVICE,
      suggestedNextAction: "Book the comeback and pull the original repair order before the bike arrives.",
      suggestedReply: "Grant, I have you down for the fork seal comeback. Bring it by any morning this week and we will have the original repair order pulled before you get here.",
      suggestedTaskTitle: "Book Grant's comeback and pull the original RO",
      confidence: 86,
      events: [
        {
          type: ProductEventType.AI_INSIGHT_GENERATED,
          userId: null,
          createdAt: minutesFromNow(-20),
          metadata: {
            model: "seeded-demo",
            riskLevel: Priority.HIGH,
            escalationRecommended: false,
            source: "ambient_pass",
          },
        },
      ],
    });
  }

  if (firstService) {
    await createAiInsightWithEvents(prisma, {
      conversationId: firstService.id,
      requestedByUserId: null,
      summary: "Routine first-service scheduling request on a new bike, with no time pressure stated.",
      customerNeed: "Wants two or three appointment options for the 600 mile service.",
      riskLevel: Priority.LOW,
      riskReasons: [
        "No deadline, complaint, or unresolved work in the thread.",
      ],
      escalationRecommended: false,
      suggestedDepartment: Department.SERVICE,
      suggestedNextAction: "Send two open first-service slots for next week.",
      suggestedReply: "Kelsey, we have Tuesday morning and Thursday afternoon open next week for the 600 mile service. Either one work?",
      suggestedTaskTitle: "Offer Kelsey two first-service slots",
      confidence: 90,
      events: [
        {
          type: ProductEventType.AI_INSIGHT_GENERATED,
          userId: null,
          createdAt: minutesFromNow(-20),
          metadata: {
            model: "seeded-demo",
            riskLevel: Priority.LOW,
            escalationRecommended: false,
            source: "ambient_pass",
          },
        },
      ],
    });
  }

  await recordSampleThreads(samples, prisma);
  await upgradeSeededBriefsWithRealAi(prisma, samples, hasBudget);

  console.log(`Seeded ${dealershipName}.`);
}

