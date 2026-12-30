import { NextResponse } from "next/server";
import { parseOptOutType } from "@/lib/consent";
import { databaseErrorCode, isUniqueViolation } from "@/lib/database-error";
import { receiveInboundText } from "@/lib/inbound-text";
import { normalizePhone } from "@/lib/phone";
import { prisma } from "@/lib/prisma";
import { logAuthenticatedTwilioPayloadIssue, verifyTwilioWebhook } from "@/lib/twilio";

/**
 * Twilio's documented answer for taking a text without replying to it. Twilio
 * sends a `text/plain` answer on to the customer as a text, whatever it says.
 */
function takenWithoutReply() {
  return new NextResponse("<Response></Response>", { status: 200, headers: { "Content-Type": "text/xml" } });
}

export async function POST(request: Request) {
  const webhook = await verifyTwilioWebhook(request, "inbound");

  if (!webhook.ok) {
    return webhook.response;
  }

  const sender = webhook.get("From");
  // Asked of the raw field: `normalizePhone` answers "+" for no sender at all,
  // and also for a real one with no digits in it, such as an alphanumeric name.
  const hasFrom = sender !== "" && sender !== "+";
  const body = webhook.get("Body");
  const twilioSid = webhook.get("MessageSid");
  const mediaUrl = webhook.get("MediaUrl0");
  const numMedia = Number(webhook.get("NumMedia") || 0);
  const optOutType = parseOptOutType(webhook.get("OptOutType"));

  if (!twilioSid) {
    logAuthenticatedTwilioPayloadIssue("inbound", "missing-message-sid", {
      url: request.url,
      hasFrom,
    });
    return takenWithoutReply();
  }

  if (!hasFrom) {
    logAuthenticatedTwilioPayloadIssue("inbound", "missing-sender", { twilioSid });
    return takenWithoutReply();
  }

  if (!body && numMedia === 0) {
    logAuthenticatedTwilioPayloadIssue("inbound", "incomplete-payload", {
      url: request.url,
      twilioSid,
      hasBody: Boolean(body),
      numMedia,
    });
    return takenWithoutReply();
  }

  try {
    const existingMessage = await prisma.message.findUnique({
      where: { twilioSid },
      select: { id: true },
    });

    if (existingMessage) {
      return takenWithoutReply();
    }

    await receiveInboundText({ from: normalizePhone(sender), body, twilioSid, mediaUrl: mediaUrl || null, numMedia, optOutType });
  } catch (error) {
    // Another delivery of this same text got there first and has stored it.
    if (isUniqueViolation(error, "twilioSid")) {
      return takenWithoutReply();
    }

    // Not rethrown: Next would print the whole error, and Postgres quotes the
    // refused row in it. The answer is the one Next gave, so Twilio sees the failure.
    console.error(`A customer's text could not be stored. twilioSid=${twilioSid} code=${databaseErrorCode(error)}`);
    return new NextResponse(null, { status: 500 });
  }

  return takenWithoutReply();
}
