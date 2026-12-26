import { NextResponse } from "next/server";
import { DeliveryStatus, MessageDirection, NotificationType } from "@/generated/prisma/client";
import { resolveConversationNotificationsTx } from "@/lib/notifications";
import { prisma } from "@/lib/prisma";
import { raiseFailedTextAlert, recordLateSentReply } from "@/lib/sms-send";
import { logAuthenticatedTwilioPayloadIssue, twilioStatusMap, verifyTwilioWebhook } from "@/lib/twilio";

export async function POST(request: Request) {
  const webhook = await verifyTwilioWebhook(request, "status");

  if (!webhook.ok) {
    return webhook.response;
  }

  const sid = webhook.get("MessageSid");
  const status = webhook.get("MessageStatus").toLowerCase();
  const errorMessage = webhook.get("ErrorMessage");

  if (!sid) {
    logAuthenticatedTwilioPayloadIssue("status", "missing-message-sid", {
      url: request.url,
      status,
    });
    return new NextResponse("ignored", { status: 200 });
  }

  if (!status || !(status in twilioStatusMap)) {
    logAuthenticatedTwilioPayloadIssue("status", "unrecognized-message-status", {
      url: request.url,
      twilioSid: sid,
      status,
    });
    return new NextResponse("ignored", { status: 200 });
  }

  const mappedStatus = twilioStatusMap[status];
  const include = { conversation: { include: { customer: true } } } as const;

  // The send names its row in the callback URL, because Twilio's first
  // callback can land before Attend has written the sid, and a send whose
  // write failed has no sid at all. The id is only trusted for a row whose sid
  // is unset or the same; anything else is found by sid, as before.
  const messageId = new URL(request.url).searchParams.get("messageId")?.trim() || null;
  const named = messageId ? await prisma.message.findUnique({ where: { id: messageId }, include }) : null;
  const message =
    named && (named.twilioSid === null || named.twilioSid === sid)
      ? named
      : await prisma.message.findUnique({ where: { twilioSid: sid }, include });

  if (!message || message.direction !== MessageDirection.OUTBOUND || !message.conversation) {
    logAuthenticatedTwilioPayloadIssue("status", "unknown-message-sid", {
      url: request.url,
      messageId,
      twilioSid: sid,
      status,
    });
    return new NextResponse("ignored", { status: 200 });
  }

  const normalizedErrorMessage = errorMessage || null;
  const isUnchanged =
    message.twilioSid === sid &&
    message.deliveryStatus === mappedStatus &&
    (message.errorMessage ?? null) === normalizedErrorMessage;

  // The mark commits before the alert, so a repeat of a report whose alert could
  // not be written finds nothing to change and an alert still owed.
  const owesFailureAlert =
    isUnchanged &&
    mappedStatus === DeliveryStatus.FAILED &&
    !(await prisma.notification.findFirst({
      where: { messageId: message.id, type: NotificationType.MESSAGE_FAILED },
      select: { id: true },
    }));

  if (isUnchanged && !owesFailureAlert) {
    return new NextResponse("ok", { status: 200 });
  }

  const enteredFailed = message.deliveryStatus !== DeliveryStatus.FAILED && mappedStatus === DeliveryStatus.FAILED;
  const enteredDelivered =
    message.deliveryStatus !== DeliveryStatus.DELIVERED && mappedStatus === DeliveryStatus.DELIVERED;

  // Twilio has a text Attend never recorded as sent - its own write failed or
  // has not landed yet - so the thread gets what that write would have done.
  const settlesUnconfirmedSend =
    message.deliveryStatus === DeliveryStatus.SENDING && mappedStatus !== DeliveryStatus.FAILED;

  await prisma.$transaction(async (tx) => {
    await tx.message.update({
      where: { id: message.id },
      data: {
        twilioSid: sid,
        deliveryStatus: mappedStatus,
        errorMessage: normalizedErrorMessage,
      },
    });

    if (settlesUnconfirmedSend) {
      await recordLateSentReply(tx, message);
    }

    if (enteredDelivered) {
      await resolveConversationNotificationsTx(tx, message.conversationId, [NotificationType.MESSAGE_FAILED]);
    }
  });

  if (enteredFailed || owesFailureAlert) {
    await raiseFailedTextAlert({
      title: "Message delivery failed",
      body: `${message.conversation.customer.name}: ${errorMessage || "Twilio reported delivery failure."}`,
      conversationId: message.conversationId,
      messageId: message.id,
    });
  }

  return new NextResponse("ok", { status: 200 });
}
