// ============================================================================
// Webhook Subscription Controller
//
// Lets a merchant register a URL on their own backend to receive HTTP POST
// notifications for events (inbound messages, delivery/read acks, connection
// status changes) instead of keeping a WebSocket connection open — the
// standard pattern for server-to-server WhatsApp gateway integrations.
// ============================================================================

import { Request, Response } from "express";
import crypto from "crypto";
import { z } from "zod";
import { withMerchantContext } from "../config/tenant-context";

export const WEBHOOK_EVENTS = [
  "message.received",
  "message.sent",
  "message.delivered",
  "message.read",
  "message.failed",
  "message.reaction",
  "session.status_changed",
] as const;

// ----------------------------------------------------------------------------
// POST /api/v1/webhooks
// ----------------------------------------------------------------------------
const createSchema = z.object({
  url: z.string().url(),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1),
});

export async function createWebhook(req: Request, res: Response): Promise<void> {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid payload", details: parsed.error.flatten() });
    return;
  }
  const merchantId = req.auth!.merchantId;
  const secret = crypto.randomBytes(24).toString("hex");

  const record = await withMerchantContext(merchantId, (tx) =>
    tx.webhookSubscription.create({
      data: { merchantId, url: parsed.data.url, events: parsed.data.events, secret },
    })
  );

  res.status(201).json({
    id: record.id,
    url: record.url,
    events: record.events,
    secret,
    note: "Store this secret — use it to verify the X-AppointOps-Signature header on incoming webhook calls (see docs).",
  });
}

// ----------------------------------------------------------------------------
// GET /api/v1/webhooks
// ----------------------------------------------------------------------------
export async function listWebhooks(req: Request, res: Response): Promise<void> {
  const merchantId = req.auth!.merchantId;
  const webhooks = await withMerchantContext(merchantId, (tx) =>
    tx.webhookSubscription.findMany({
      where: { merchantId },
      orderBy: { createdAt: "desc" },
      select: { id: true, url: true, events: true, isActive: true, createdAt: true }, // secret never returned again
    })
  );
  res.json({ webhooks });
}

// ----------------------------------------------------------------------------
// DELETE /api/v1/webhooks/:id
// ----------------------------------------------------------------------------
export async function deleteWebhook(req: Request, res: Response): Promise<void> {
  const merchantId = req.auth!.merchantId;
  const { id } = req.params;

  const result = await withMerchantContext(merchantId, (tx) =>
    tx.webhookSubscription.deleteMany({ where: { id, merchantId } })
  );

  if (result.count === 0) {
    res.status(404).json({ error: "Webhook not found." });
    return;
  }
  res.json({ deleted: true });
}
