// ============================================================================
// WhatsApp Extra Controller — voice notes, location, contact cards,
// mark-as-read, resending a failed message, and usage statistics.
// Split from whatsapp.controller.ts purely to keep that file from growing
// unwieldy — same conventions (req.auth, req.db) apply here.
// ============================================================================

import { Request, Response } from "express";
import { z } from "zod";
import { withMerchantContext } from "../config/tenant-context";
import { getSocket } from "../services/baileys/session-manager";
import { enqueueSend } from "../services/queue/message-queue";
import { resolveMediaForSend } from "./media.controller";

// ----------------------------------------------------------------------------
// POST /api/v1/whatsapp/send-voice
// Voice note (ptt=true renders as a WhatsApp voice-message bubble, not a
// generic audio file attachment). Accepts url OR mediaId like send-image etc.
// ----------------------------------------------------------------------------
const sendVoiceSchema = z
  .object({
    waJid: z.string().min(5),
    url: z.string().url().optional(),
    mediaId: z.string().uuid().optional(),
  })
  .refine((d) => d.url || d.mediaId, { message: "Provide either `url` or `mediaId`." });

export async function sendVoice(req: Request, res: Response): Promise<void> {
  const parsed = sendVoiceSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid payload", details: parsed.error.flatten() });
    return;
  }
  const merchantId = req.auth!.merchantId;
  const { waJid, url, mediaId } = parsed.data;

  let sourceUrl = url;
  let mimetype: string | undefined;
  if (mediaId) {
    const media = await resolveMediaForSend(merchantId, mediaId);
    if (!media) {
      res.status(400).json({ error: "mediaId not found or does not belong to this merchant." });
      return;
    }
    sourceUrl = media.path;
    mimetype = media.mimetype;
  }

  const contact =
    (await req.db!.contact.findFirst({ where: { waJid } })) ?? (await req.db!.contact.create({ data: { waJid } }));

  const message = await req.db!.message.create({
    data: {
      contactId: contact.id,
      direction: "OUTBOUND",
      type: "AUDIO",
      tier: "TRANSACTIONAL",
      mediaUrl: sourceUrl,
      status: "QUEUED",
    },
  });

  await enqueueSend({
    merchantId,
    messageId: message.id,
    waJid,
    tier: "TRANSACTIONAL",
    content: { kind: "media", url: sourceUrl!, mediaType: "audio", mimetype, ptt: true },
  });

  res.status(202).json({ queued: true, messageId: message.id });
}

// ----------------------------------------------------------------------------
// POST /api/v1/whatsapp/send-location
// ----------------------------------------------------------------------------
const sendLocationSchema = z.object({
  waJid: z.string().min(5),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  name: z.string().optional(),
  address: z.string().optional(),
});

export async function sendLocation(req: Request, res: Response): Promise<void> {
  const parsed = sendLocationSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid payload", details: parsed.error.flatten() });
    return;
  }
  const merchantId = req.auth!.merchantId;
  const { waJid, latitude, longitude, name, address } = parsed.data;

  const contact =
    (await req.db!.contact.findFirst({ where: { waJid } })) ?? (await req.db!.contact.create({ data: { waJid } }));

  const message = await req.db!.message.create({
    data: {
      contactId: contact.id,
      direction: "OUTBOUND",
      type: "LOCATION",
      tier: "TRANSACTIONAL",
      body: JSON.stringify({ latitude, longitude, name, address }),
      status: "QUEUED",
    },
  });

  await enqueueSend({
    merchantId,
    messageId: message.id,
    waJid,
    tier: "TRANSACTIONAL",
    content: { kind: "location", latitude, longitude, name, address },
  });

  res.status(202).json({ queued: true, messageId: message.id });
}

// ----------------------------------------------------------------------------
// POST /api/v1/whatsapp/send-contact
// Sends a single-contact vCard. WhatsApp's `waid` field must be digits only
// (no +, spaces, or dashes) for the "message this contact" button to work.
// ----------------------------------------------------------------------------
const sendContactSchema = z.object({
  waJid: z.string().min(5),
  contactName: z.string().min(1),
  contactPhone: z.string().min(5), // e.g. "+919999999999" or "919999999999"
});

export async function sendContact(req: Request, res: Response): Promise<void> {
  const parsed = sendContactSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid payload", details: parsed.error.flatten() });
    return;
  }
  const merchantId = req.auth!.merchantId;
  const { waJid, contactName, contactPhone } = parsed.data;
  const digits = contactPhone.replace(/\D/g, "");

  const vcard = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `FN:${contactName}`,
    `TEL;type=CELL;type=VOICE;waid=${digits}:+${digits}`,
    "END:VCARD",
  ].join("\n");

  const contact =
    (await req.db!.contact.findFirst({ where: { waJid } })) ?? (await req.db!.contact.create({ data: { waJid } }));

  const message = await req.db!.message.create({
    data: {
      contactId: contact.id,
      direction: "OUTBOUND",
      type: "CONTACT",
      tier: "TRANSACTIONAL",
      body: JSON.stringify({ contactName, contactPhone }),
      status: "QUEUED",
    },
  });

  await enqueueSend({
    merchantId,
    messageId: message.id,
    waJid,
    tier: "TRANSACTIONAL",
    content: { kind: "contact", displayName: contactName, vcard },
  });

  res.status(202).json({ queued: true, messageId: message.id });
}

// ----------------------------------------------------------------------------
// POST /api/v1/whatsapp/chats/:contactId/read
// Sends an actual WhatsApp read receipt for every unread inbound message in
// this thread (the blue double-tick the customer sees), and reflects it in
// our own `messages` table too.
// ----------------------------------------------------------------------------
export async function markChatAsRead(req: Request, res: Response): Promise<void> {
  const merchantId = req.auth!.merchantId;
  const { contactId } = req.params;

  const contact = await req.db!.contact.findFirst({ where: { id: contactId } });
  if (!contact) {
    res.status(404).json({ error: "Contact not found." });
    return;
  }

  const unread = await req.db!.message.findMany({
    where: { contactId, direction: "INBOUND", status: { not: "READ" }, waMessageId: { not: null } },
  });

  if (unread.length === 0) {
    res.json({ marked: 0 });
    return;
  }

  const socket = getSocket(merchantId);
  if (socket) {
    const keys = unread.map((m: { waMessageId: string | null }) => ({
      remoteJid: contact.waJid,
      id: m.waMessageId!,
      fromMe: false,
    }));
    try {
      await socket.readMessages(keys);
    } catch (err) {
      // Non-fatal — we still mark our own records, even if the WhatsApp-side
      // receipt failed to send (e.g. connection hiccup).
      // eslint-disable-next-line no-console
      console.error(`[markChatAsRead] socket.readMessages failed for merchant=${merchantId}:`, err);
    }
  }

  await withMerchantContext(merchantId, (tx) =>
    tx.message.updateMany({
      where: { id: { in: unread.map((m: { id: string }) => m.id) } },
      data: { status: "READ", readAt: new Date() },
    })
  );

  res.json({ marked: unread.length });
}

// ----------------------------------------------------------------------------
// POST /api/v1/whatsapp/messages/:id/resend
// Re-enqueues a FAILED outbound message using its already-stored fields —
// no need to resubmit the original request.
// ----------------------------------------------------------------------------
export async function resendMessage(req: Request, res: Response): Promise<void> {
  const merchantId = req.auth!.merchantId;
  const { id } = req.params;

  const message = await withMerchantContext(merchantId, (tx) =>
    tx.message.findFirst({ where: { id, merchantId, direction: "OUTBOUND" }, include: { contact: true } })
  );

  if (!message) {
    res.status(404).json({ error: "Message not found." });
    return;
  }
  if (message.status !== "FAILED") {
    res.status(400).json({ error: `Only FAILED messages can be resent (current status: ${message.status}).` });
    return;
  }

  let content: Parameters<typeof enqueueSend>[0]["content"];
  switch (message.type) {
    case "TEXT":
      content = { kind: "text", text: message.body ?? "" };
      break;
    case "IMAGE":
      content = { kind: "media", url: message.mediaUrl!, caption: message.body ?? undefined, mediaType: "image" };
      break;
    case "VIDEO":
      content = { kind: "media", url: message.mediaUrl!, caption: message.body ?? undefined, mediaType: "video" };
      break;
    case "AUDIO":
      content = { kind: "media", url: message.mediaUrl!, mediaType: "audio", ptt: true };
      break;
    case "DOCUMENT":
    case "INVOICE":
      content = { kind: "media", url: message.mediaUrl!, caption: message.body ?? undefined, mediaType: "document" };
      break;
    case "LOCATION": {
      const loc = JSON.parse(message.body ?? "{}");
      content = {
        kind: "location",
        latitude: loc.latitude,
        longitude: loc.longitude,
        name: loc.name,
        address: loc.address,
      };
      break;
    }
    case "CONTACT": {
      const c = JSON.parse(message.body ?? "{}");
      const digits = String(c.contactPhone ?? "").replace(/\D/g, "");
      const vcard = [
        "BEGIN:VCARD",
        "VERSION:3.0",
        `FN:${c.contactName}`,
        `TEL;type=CELL;type=VOICE;waid=${digits}:+${digits}`,
        "END:VCARD",
      ].join("\n");
      content = { kind: "contact", displayName: c.contactName, vcard };
      break;
    }
    default:
      res.status(400).json({ error: `Resend not supported for message type ${message.type}.` });
      return;
  }

  await withMerchantContext(merchantId, (tx) =>
    tx.message.update({ where: { id: message.id }, data: { status: "QUEUED", errorReason: null } })
  );

  await enqueueSend({ merchantId, messageId: message.id, waJid: message.contact.waJid, tier: message.tier, content });

  res.status(202).json({ queued: true, messageId: message.id });
}

// ----------------------------------------------------------------------------
// GET /api/v1/whatsapp/statistics?from=<ISO>&to=<ISO>
// Defaults to the last 30 days if no range given.
// ----------------------------------------------------------------------------
const statsQuerySchema = z.object({
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
});

export async function getStatistics(req: Request, res: Response): Promise<void> {
  const parsed = statsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid query params", details: parsed.error.flatten() });
    return;
  }
  const merchantId = req.auth!.merchantId;
  const to = parsed.data.to ? new Date(parsed.data.to) : new Date();
  const from = parsed.data.from ? new Date(parsed.data.from) : new Date(to.getTime() - 30 * 24 * 60 * 60 * 1000);

  const [sent, delivered, read, failed, received, totalContacts] = await withMerchantContext(
    merchantId,
    async (tx) => {
      const where = { merchantId, queuedAt: { gte: from, lte: to } };
      return Promise.all([
        tx.message.count({ where: { ...where, direction: "OUTBOUND", status: { in: ["SENT", "DELIVERED", "READ"] } } }),
        tx.message.count({ where: { ...where, direction: "OUTBOUND", status: { in: ["DELIVERED", "READ"] } } }),
        tx.message.count({ where: { ...where, direction: "OUTBOUND", status: "READ" } }),
        tx.message.count({ where: { ...where, direction: "OUTBOUND", status: "FAILED" } }),
        tx.message.count({ where: { ...where, direction: "INBOUND" } }),
        tx.contact.count({ where: { merchantId } }),
      ]);
    }
  );

  res.json({
    range: { from: from.toISOString(), to: to.toISOString() },
    outbound: { sent, delivered, read, failed },
    inbound: { received },
    totalContacts,
  });
}
