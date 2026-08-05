// ============================================================================
// WhatsApp Controller — implements the 6 core endpoints from the spec.
// All handlers assume authMiddleware + tenantScopeMiddleware already ran,
// so req.auth.merchantId and req.db are available and pre-scoped.
// ============================================================================

import { Request, Response } from "express";
import { z } from "zod";
import { prisma } from "../config/prisma";
import { startSession, teardownSession, sessionEvents } from "../services/baileys/session-manager";
import { enqueueSend } from "../services/queue/message-queue";
import { renderTemplate } from "../utils/template";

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
    status: record?.status ?? "DISCONNECTED",
    phoneNumber: record?.phoneNumber ?? null,
    waJid: record?.waJid ?? null,
    lastConnectedAt: record?.lastConnectedAt ?? null,
  });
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
