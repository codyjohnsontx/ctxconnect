import { NextResponse } from "next/server";
import { parseOptOutType } from "@/lib/consent";
import { isUniqueViolation } from "@/lib/database-error";
import { receiveInboundText } from "@/lib/inbound-text";
import { normalizePhone } from "@/lib/phone";
import { prisma } from "@/lib/prisma";
import { logAuthenticatedTwilioPayloadIssue, verifyTwilioWebhook } from "@/lib/twilio";

export async function POST(request: Request) {
  const webhook = await verifyTwilioWebhook(request, "inbound");

  if (!webhook.ok) {
    return webhook.response;
  }

  const from = normalizePhone(webhook.get("From"));
  const body = webhook.get("Body");
  const twilioSid = webhook.get("MessageSid");
  const mediaUrl = webhook.get("MediaUrl0");
  const numMedia = Number(webhook.get("NumMedia") || 0);
  const optOutType = parseOptOutType(webhook.get("OptOutType"));

  if (!twilioSid) {
    logAuthenticatedTwilioPayloadIssue("inbound", "missing-message-sid", {
      url: request.url,
      from,
    });
    return new NextResponse("ignored", { status: 200 });
  }

  const existingMessage = await prisma.message.findUnique({
    where: { twilioSid },
    select: { id: true },
  });

  if (existingMessage) {
    return new NextResponse("ok", { status: 200 });
  }

  if (!from || (!body && numMedia === 0)) {
    logAuthenticatedTwilioPayloadIssue("inbound", "incomplete-payload", {
      url: request.url,
      twilioSid,
      hasFrom: Boolean(from),
      hasBody: Boolean(body),
      numMedia,
    });
    return new NextResponse("ignored", { status: 200 });
  }

  try {
    await receiveInboundText({ from, body, twilioSid, mediaUrl: mediaUrl || null, numMedia, optOutType });
  } catch (error) {
    // Another delivery of this same text got there first and has stored it.
    if (isUniqueViolation(error, "twilioSid")) {
      return new NextResponse("ok", { status: 200 });
    }

    throw error;
  }

  return new NextResponse("ok", { status: 200 });
}
