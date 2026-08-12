// ============================================================================
// Webhook Dispatcher
//
// Bridges internal events (session status, inbound messages, delivery/read
// acks) to merchant-configured HTTP webhooks. Delivery goes through its own
// BullMQ queue (separate from the WhatsApp send queue) so a slow/broken
// merchant endpoint can retry with backoff without blocking anything else.
//
// Every delivery is HMAC-SHA256 signed with the subscription's `secret`, in
// an `X-AppointOps-Signature` header — the merchant's server can verify it
// with:
//   const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
//   if (expected !== req.headers['x-appointops-signature']) reject();
//
// This file is imported once from server.ts purely for its side effect
// (subscribing the sessionEvents listeners).
// ============================================================================

import { Queue, Worker, Job } from "bullmq";
import IORedis from "ioredis";
import crypto from "crypto";
import { env } from "../../config/env";
import { withMerchantContext } from "../../config/tenant-context";
import { sessionEvents } from "../baileys/session-manager";
import { SavedInboundMessage } from "../baileys/inbound-handler";
import { ConnectionStatus } from "@prisma/client";
import { WEBHOOK_EVENTS } from "../../controllers/webhook.controller";

type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

interface WebhookJobData {
  url: string;
  secret: string;
  event: WebhookEvent;
  merchantId: string;
  payload: Record<string, unknown>;
}

const connection = new IORedis(env.REDIS_URL, { maxRetriesPerRequest: null });
const webhookQueue = new Queue<WebhookJobData>("webhook-delivery-queue", { connection });

const DELIVERY_TIMEOUT_MS = 8000;

// ----------------------------------------------------------------------------
// Fan-out: find every active subscription for this merchant+event, enqueue
// one delivery job per subscription.
// ----------------------------------------------------------------------------
async function dispatch(merchantId: string, event: WebhookEvent, payload: Record<string, unknown>): Promise<void> {
  const subs = await withMerchantContext(merchantId, (tx) =>
    tx.webhookSubscription.findMany({ where: { merchantId, isActive: true } })
  );

  const matching = subs.filter((s: { events: string[] }) => s.events.includes(event));
  for (const sub of matching) {
    await webhookQueue.add(
      "deliver",
      { url: sub.url, secret: sub.secret, event, merchantId, payload },
      { attempts: 5, backoff: { type: "exponential", delay: 3000 }, removeOnComplete: 500, removeOnFail: 2000 }
    );
  }
}

// ----------------------------------------------------------------------------
// Event wiring — internal event bus -> dispatch()
// ----------------------------------------------------------------------------
sessionEvents.on("chat:new", (merchantId: string, msg: SavedInboundMessage) => {
  dispatch(merchantId, "message.received", {
    contactId: msg.contactId,
    waJid: msg.waJid,
    displayName: msg.displayName,
    messageId: msg.messageId,
    body: msg.body,
    mediaUrl: msg.mediaUrl,
    mediaType: msg.mediaType,
    receivedAt: msg.createdAt,
  }).catch(() => void 0);
});

sessionEvents.on("chat:reaction", (merchantId: string, data: { contactId: string; messageId: string; reaction: string | null }) => {
  dispatch(merchantId, "message.reaction", data).catch(() => void 0);
});

sessionEvents.on("status", (merchantId: string, status: ConnectionStatus) => {
  dispatch(merchantId, "session.status_changed", { status }).catch(() => void 0);
});

// message.sent / message.delivered / message.read / message.failed are
// emitted from message-queue.ts (outbound lifecycle) and session-manager.ts
// (delivery/read acks from WhatsApp) via this same sessionEvents bus under
// the 'message:status' event name, to keep this file as the only place that
// knows about webhook event-name mapping.
sessionEvents.on(
  "message:status",
  (merchantId: string, data: { messageId: string; waJid: string; status: string; errorReason?: string }) => {
    const eventMap: Record<string, WebhookEvent> = {
      SENT: "message.sent",
      DELIVERED: "message.delivered",
      READ: "message.read",
      FAILED: "message.failed",
    };
    const event = eventMap[data.status];
    if (!event) return;
    dispatch(merchantId, event, data).catch(() => void 0);
  }
);

// ----------------------------------------------------------------------------
// Worker — actually performs the HTTP delivery.
// ----------------------------------------------------------------------------
export const webhookWorker = new Worker<WebhookJobData>(
  "webhook-delivery-queue",
  async (job: Job<WebhookJobData>) => {
    const { url, secret, event, merchantId, payload } = job.data;

    const body = JSON.stringify({ event, merchantId, timestamp: new Date().toISOString(), data: payload });
    const signature = crypto.createHmac("sha256", secret).update(body).digest("hex");

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DELIVERY_TIMEOUT_MS);

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-AppointOps-Signature": signature,
          "X-AppointOps-Event": event,
        },
        body,
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new Error(`Webhook endpoint responded ${res.status}`);
      }
    } finally {
      clearTimeout(timeout);
    }
  },
  { connection, concurrency: 5 }
);

webhookWorker.on("failed", async (job, err) => {
  if (!job) return;
  await withMerchantContext(job.data.merchantId, (tx) =>
    tx.log.create({
      data: {
        merchantId: job.data.merchantId,
        event: "WEBHOOK_DELIVERY_FAILED",
        meta: { url: job.data.url, event: job.data.event, error: err.message, attemptsMade: job.attemptsMade },
      },
    })
  ).catch(() => void 0);
});
