// ============================================================================
// WhatsApp Controller — implements the 6 core endpoints from the spec.
// All handlers assume authMiddleware + tenantScopeMiddleware already ran,
// so req.auth.merchantId and req.db are available and pre-scoped.
// ============================================================================

import { Request, Response } from "express";
import { z } from "zod";
import { prisma } from "../config/prisma";
import { startSession, teardownSession, reconnectSession, sessionEvents } from "../services/baileys/session-manager";
import { enqueueSend } from "../services/queue/message-queue";
import { renderTemplate } from "../utils/template";
import { resolveMediaForSend } from "./media.controller";

// ----------------------------------------------------------------------------
// GET /api/v1/whatsapp/qr
// Kicks off session init if not already running, and returns the latest QR
// (or CONNECTED status if already linked). For a true live stream, wire
// sessionEvents 'qr' to a WebSocket — this REST endpoint is the polling
// fallback / initial-load path.
// ----------------------------------------------------------------------------
export async function getQr(req: Request, res: Response): Promise<void> {
  const merchantId = req.auth!.merchantId;

  await startSession(merchantId); // idempotent

  const record = await prisma.waSession.findUnique({ where: { merchantId } });

  if (record?.status === "CONNECTED") {
    res.json({ status: "CONNECTED", waJid: record.waJid });
    return;
  }

  // Wait briefly for the first QR event if session was just started.
  const qrDataUrl = await new Promise<string | null>((resolve) => {
    const timeout = setTimeout(() => resolve(null), 8000);
    sessionEvents.once("qr", (mId: string, qr: string) => {
      if (mId === merchantId) {
        clearTimeout(timeout);
        resolve(qr);
      }
    });
  });

  if (!qrDataUrl) {
    res.status(202).json({ status: record?.status ?? "INITIALIZING", qr: null });
    return;
  }

  res.json({ status: "QR_READY", qr: qrDataUrl });
}

// ----------------------------------------------------------------------------
// GET /api/v1/whatsapp/status
// ----------------------------------------------------------------------------
export async function getStatus(req: Request, res: Response): Promise<void> {
  const merchantId = req.auth!.merchantId;
  const record = await prisma.waSession.findUnique({ where: { merchantId } });

  res.json({
    sessionId: record?.id ?? null, // WaSession's own row id — a stable "instance id" independent of merchantId, for parity with providers like ultramsg's instance_id
    status: record?.status ?? "DISCONNECTED",
    phoneNumber: record?.phoneNumber ?? null,
    waJid: record?.waJid ?? null,
    lastConnectedAt: record?.lastConnectedAt ?? null,
  });
}

// ----------------------------------------------------------------------------
// POST /api/v1/whatsapp/reconnect
// Explicit soft-restart — reuses existing pairing, no QR re-scan needed.
// Use when a connection seems stuck rather than waiting for automatic retry.
// ----------------------------------------------------------------------------
export async function reconnect(req: Request, res: Response): Promise<void> {
  const merchantId = req.auth!.merchantId;
  await reconnectSession(merchantId);
  res.json({ reconnecting: true });
}

// ----------------------------------------------------------------------------
// POST /api/v1/whatsapp/send-text
// ----------------------------------------------------------------------------
const sendTextSchema = z.object({
  waJid: z.string().min(5), // e.g. "919999999999@s.whatsapp.net"
  template: z.string().min(1),
  variables: z.record(z.union([z.string(), z.number()])).optional().default({}),
  tier: z.enum(["TRANSACTIONAL", "PROMOTIONAL"]).optional().default("TRANSACTIONAL"),
});

export async function sendText(req: Request, res: Response): Promise<void> {
  const parsed = sendTextSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid payload", details: parsed.error.flatten() });
    return;
  }
  const { waJid, template, variables, tier } = parsed.data;
  const merchantId = req.auth!.merchantId;

  // Promotional traffic requires opt-in — checked here, not just in the queue,
  // so the merchant gets an immediate 403 instead of a silently failed job.
  const contact = await req.db!.contact.findFirst({ where: { waJid } });
  if (tier === "PROMOTIONAL" && contact && !contact.optedIn) {
    res.status(403).json({ error: "Contact has not opted in to promotional messages." });
    return;
  }

  const body = renderTemplate(template, variables);

  const contactRecord =
    contact ?? (await req.db!.contact.create({ data: { waJid } }));

  const message = await req.db!.message.create({
    data: {
      contactId: contactRecord.id,
      direction: "OUTBOUND",
      type: "TEXT",
      tier,
      body,
      status: "QUEUED",
    },
  });

  await enqueueSend({
    merchantId,
    messageId: message.id,
    waJid,
    tier,
    content: { kind: "text", text: body },
  });

  res.status(202).json({ queued: true, messageId: message.id });
}

// ----------------------------------------------------------------------------
// POST /api/v1/whatsapp/send-invoice
// ----------------------------------------------------------------------------
const sendInvoiceSchema = z.object({
  waJid: z.string().min(5),
  fileUrl: z.string().url(),
  caption: z.string().optional(),
  variables: z.record(z.union([z.string(), z.number()])).optional().default({}),
});

export async function sendInvoice(req: Request, res: Response): Promise<void> {
  const parsed = sendInvoiceSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid payload", details: parsed.error.flatten() });
    return;
  }
  const { waJid, fileUrl, caption, variables } = parsed.data;
  const merchantId = req.auth!.merchantId;

  const contact =
    (await req.db!.contact.findFirst({ where: { waJid } })) ??
    (await req.db!.contact.create({ data: { waJid } }));

  const renderedCaption = caption ? renderTemplate(caption, variables) : undefined;

  const message = await req.db!.message.create({
    data: {
      contactId: contact.id,
      direction: "OUTBOUND",
      type: "INVOICE",
      tier: "TRANSACTIONAL", // invoices are always transactional, never throttled as promo
      mediaUrl: fileUrl,
      body: renderedCaption,
      status: "QUEUED",
    },
  });

  await enqueueSend({
    merchantId,
    messageId: message.id,
    waJid,
    tier: "TRANSACTIONAL",
    content: { kind: "media", url: fileUrl, caption: renderedCaption, mediaType: "document" },
  });

  res.status(202).json({ queued: true, messageId: message.id });
}

// ----------------------------------------------------------------------------
// Shared helper for the three handlers below: resolves either a `url` or a
// `mediaId` (from POST /api/v1/media/upload) into whatever the queue needs.
// A mediaId resolves to a LOCAL file path — Baileys reads it directly from
// disk, no HTTP round-trip through our own server required.
// ----------------------------------------------------------------------------
const mediaSourceSchema = z
  .object({
    waJid: z.string().min(5),
    url: z.string().url().optional(),
    mediaId: z.string().uuid().optional(),
    caption: z.string().optional(),
    variables: z.record(z.union([z.string(), z.number()])).optional().default({}),
  })
  .refine((d) => d.url || d.mediaId, { message: "Provide either `url` or `mediaId`." });

async function resolveSendSource(
  merchantId: string,
  data: z.infer<typeof mediaSourceSchema>
): Promise<{ url: string; mimetype?: string; filename?: string } | { error: string }> {
  if (data.mediaId) {
    const media = await resolveMediaForSend(merchantId, data.mediaId);
    if (!media) return { error: "mediaId not found or does not belong to this merchant." };
    return { url: media.path, mimetype: media.mimetype, filename: media.filename };
  }
  return { url: data.url! };
}

// ----------------------------------------------------------------------------
// POST /api/v1/whatsapp/send-image
// ----------------------------------------------------------------------------
export async function sendImage(req: Request, res: Response): Promise<void> {
  const parsed = mediaSourceSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid payload", details: parsed.error.flatten() });
    return;
  }
  const merchantId = req.auth!.merchantId;
  const source = await resolveSendSource(merchantId, parsed.data);
  if ("error" in source) {
    res.status(400).json({ error: source.error });
    return;
  }

  const { waJid, caption, variables } = parsed.data;
  const contact =
    (await req.db!.contact.findFirst({ where: { waJid } })) ?? (await req.db!.contact.create({ data: { waJid } }));
  const renderedCaption = caption ? renderTemplate(caption, variables) : undefined;

  const message = await req.db!.message.create({
    data: {
      contactId: contact.id,
      direction: "OUTBOUND",
      type: "IMAGE",
      tier: "TRANSACTIONAL",
      mediaUrl: source.url,
      body: renderedCaption,
      status: "QUEUED",
    },
  });

  await enqueueSend({
    merchantId,
    messageId: message.id,
    waJid,
    tier: "TRANSACTIONAL",
    content: { kind: "media", url: source.url, caption: renderedCaption, mediaType: "image" },
  });

  res.status(202).json({ queued: true, messageId: message.id });
}

// ----------------------------------------------------------------------------
// POST /api/v1/whatsapp/send-video
// ----------------------------------------------------------------------------
export async function sendVideo(req: Request, res: Response): Promise<void> {
  const parsed = mediaSourceSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid payload", details: parsed.error.flatten() });
    return;
  }
  const merchantId = req.auth!.merchantId;
  const source = await resolveSendSource(merchantId, parsed.data);
  if ("error" in source) {
    res.status(400).json({ error: source.error });
    return;
  }

  const { waJid, caption, variables } = parsed.data;
  const contact =
    (await req.db!.contact.findFirst({ where: { waJid } })) ?? (await req.db!.contact.create({ data: { waJid } }));
  const renderedCaption = caption ? renderTemplate(caption, variables) : undefined;

  const message = await req.db!.message.create({
    data: {
      contactId: contact.id,
      direction: "OUTBOUND",
      type: "VIDEO",
      tier: "TRANSACTIONAL",
      mediaUrl: source.url,
      body: renderedCaption,
      status: "QUEUED",
    },
  });

  await enqueueSend({
    merchantId,
    messageId: message.id,
    waJid,
    tier: "TRANSACTIONAL",
    content: { kind: "media", url: source.url, caption: renderedCaption, mediaType: "video" },
  });

  res.status(202).json({ queued: true, messageId: message.id });
}

// ----------------------------------------------------------------------------
// POST /api/v1/whatsapp/send-document
// Generic version of send-invoice (same mechanics, not invoice-specific
// naming/type) — accepts url OR mediaId like send-image/send-video above.
// ----------------------------------------------------------------------------
export async function sendDocument(req: Request, res: Response): Promise<void> {
  const parsed = mediaSourceSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid payload", details: parsed.error.flatten() });
    return;
  }
  const merchantId = req.auth!.merchantId;
  const source = await resolveSendSource(merchantId, parsed.data);
  if ("error" in source) {
    res.status(400).json({ error: source.error });
    return;
  }

  const { waJid, caption, variables } = parsed.data;
  const contact =
    (await req.db!.contact.findFirst({ where: { waJid } })) ?? (await req.db!.contact.create({ data: { waJid } }));
  const renderedCaption = caption ? renderTemplate(caption, variables) : undefined;

  const message = await req.db!.message.create({
    data: {
      contactId: contact.id,
      direction: "OUTBOUND",
      type: "DOCUMENT",
      tier: "TRANSACTIONAL",
      mediaUrl: source.url,
      body: renderedCaption,
      status: "QUEUED",
    },
  });

  await enqueueSend({
    merchantId,
    messageId: message.id,
    waJid,
    tier: "TRANSACTIONAL",
    content: {
      kind: "media",
      url: source.url,
      caption: renderedCaption,
      mediaType: "document",
      mimetype: source.mimetype,
      filename: source.filename,
    },
  });

  res.status(202).json({ queued: true, messageId: message.id });
}
// pass a URL directly.
// ----------------------------------------------------------------------------
const sendInvoiceUploadFieldsSchema = z.object({
  waJid: z.string().min(5),
  caption: z.string().optional(),
  variables: z.string().optional(), // JSON string, parsed below
});

export async function sendInvoiceUpload(req: Request, res: Response): Promise<void> {
  if (!req.file) {
    res.status(400).json({ error: "No file uploaded. Attach it under the 'file' field." });
    return;
  }

  const parsed = sendInvoiceUploadFieldsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid payload", details: parsed.error.flatten() });
    return;
  }

  let variables: Record<string, string | number> = {};
  if (parsed.data.variables) {
    try {
      variables = JSON.parse(parsed.data.variables);
    } catch {
      res.status(400).json({ error: "`variables` must be a valid JSON string." });
      return;
    }
  }

  const { waJid, caption } = parsed.data;
  const merchantId = req.auth!.merchantId;

  // Publicly reachable URL for the file we just saved to public/uploads/<merchantId>/<file>
  const fileUrl = `${req.protocol}://${req.get("host")}/uploads/${merchantId}/${req.file.filename}`;

  const contact =
    (await req.db!.contact.findFirst({ where: { waJid } })) ??
    (await req.db!.contact.create({ data: { waJid } }));

  const renderedCaption = caption ? renderTemplate(caption, variables) : undefined;
  const mediaType: "document" | "image" = req.file.mimetype === "application/pdf" ? "document" : "image";

  const message = await req.db!.message.create({
    data: {
      contactId: contact.id,
      direction: "OUTBOUND",
      type: mediaType === "document" ? "INVOICE" : "IMAGE",
      tier: "TRANSACTIONAL",
      mediaUrl: fileUrl,
      body: renderedCaption,
      status: "QUEUED",
    },
  });

  await enqueueSend({
    merchantId,
    messageId: message.id,
    waJid,
    tier: "TRANSACTIONAL",
    content: { kind: "media", url: fileUrl, caption: renderedCaption, mediaType },
  });

  res.status(202).json({ queued: true, messageId: message.id, fileUrl });
}

// ----------------------------------------------------------------------------
// GET /api/v1/whatsapp/chats
// ----------------------------------------------------------------------------
export async function getChats(req: Request, res: Response): Promise<void> {
  const contacts = await req.db!.contact.findMany({
    orderBy: { lastMessageAt: "desc" },
    take: 100,
  });
  res.json({ chats: contacts });
}

// GET /api/v1/whatsapp/chats/:contactId/messages
export async function getChatMessages(req: Request, res: Response): Promise<void> {
  const { contactId } = req.params;
  const messages = await req.db!.message.findMany({
    where: { contactId },
    orderBy: { queuedAt: "asc" },
    take: 200,
  });
  res.json({ messages });
}

// ----------------------------------------------------------------------------
// DELETE /api/v1/whatsapp/logout
// ----------------------------------------------------------------------------
export async function logout(req: Request, res: Response): Promise<void> {
  const merchantId = req.auth!.merchantId;
  await teardownSession(merchantId, { wipe: true });
  res.json({ loggedOut: true });
}
