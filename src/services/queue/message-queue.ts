// ============================================================================
// Outbound Message Queue (BullMQ + Redis)
//
// Every outbound WhatsApp send goes through this queue — never call the
// Baileys socket directly from a controller. This is what actually prevents
// bans: real-looking, jittered pacing instead of firing messages back-to-back.
//
// Two tiers, deliberately different risk profiles:
//   TRANSACTIONAL — reminders, invoices, replies the customer expects.
//                    Shorter delay (2-5s), no hard cap.
//   PROMOTIONAL   — offers/discounts. Longer delay (8-20s) AND a per-merchant
//                    hourly send cap, because this is the traffic WhatsApp's
//                    abuse detection is built to catch. Requires the contact
//                    to be opted in (enforced in the controller before
//                    enqueue, not here — queue just paces what it's given).
//
// RLS NOTE: every DB read/write in the worker runs through
// withMerchantContext(merchantId, ...) — job.data.merchantId is trusted here
// because jobs are only ever enqueued by our own authenticated controllers,
// never by external input directly.
// ============================================================================

import { Queue, Worker, Job, DelayedError } from "bullmq";
import IORedis from "ioredis";
import { env } from "../../config/env";
import { withMerchantContext } from "../../config/tenant-context";
import { getSocket, sessionEvents } from "../baileys/session-manager";
import { MessageTier, MessageStatus } from "@prisma/client";

export interface SendJobData {
  merchantId: string;
  messageId: string; // Message row already created with status QUEUED
  waJid: string;
  tier: MessageTier;
  content:
    | { kind: "text"; text: string }
    | {
        kind: "media";
        // Either a remote http(s) URL OR a local absolute file path — Baileys'
        // internal media loader (getStream) auto-detects and handles both,
        // so a mediaId resolved to a local disk path works here directly
        // without needing to round-trip through our own HTTP server.
        url: string;
        caption?: string;
        mediaType: "image" | "document" | "video" | "audio";
        mimetype?: string; // required for "document" so WhatsApp shows the right icon/extension
        filename?: string;
        ptt?: boolean; // "push to talk" — true renders as a voice-note bubble instead of a generic audio file attachment
      }
    | { kind: "location"; latitude: number; longitude: number; name?: string; address?: string }
    | { kind: "contact"; displayName: string; vcard: string };
}

const connection = new IORedis(env.REDIS_URL, { maxRetriesPerRequest: null });

export const sendQueue = new Queue<SendJobData>("wa-send-queue", { connection });

// ----------------------------------------------------------------------------
// Jitter helpers — now merchant-settings-aware. Every field in
// MerchantSettings is nullable; null means "use the platform default."
// ----------------------------------------------------------------------------
function randomDelay(minMs: number, maxMs: number): number {
  return Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
}

async function delayForTier(merchantId: string, tier: MessageTier): Promise<number> {
  const settings = await withMerchantContext(merchantId, (tx) =>
    tx.merchantSettings.findUnique({ where: { merchantId } })
  );

  if (tier === "PROMOTIONAL") {
    return randomDelay(
      settings?.promotionalDelayMinMs ?? env.PROMOTIONAL_DELAY_MIN_MS,
      settings?.promotionalDelayMaxMs ?? env.PROMOTIONAL_DELAY_MAX_MS
    );
  }
  return randomDelay(
    settings?.transactionalDelayMinMs ?? env.TRANSACTIONAL_DELAY_MIN_MS,
    settings?.transactionalDelayMaxMs ?? env.TRANSACTIONAL_DELAY_MAX_MS
  );
}

// ----------------------------------------------------------------------------
// Hourly cap check for PROMOTIONAL tier — sliding window via DB count.
// ----------------------------------------------------------------------------
async function withinPromotionalCap(merchantId: string): Promise<boolean> {
  const [settings, oneHourAgo] = await Promise.all([
    withMerchantContext(merchantId, (tx) => tx.merchantSettings.findUnique({ where: { merchantId } })),
    Promise.resolve(new Date(Date.now() - 60 * 60 * 1000)),
  ]);
  const cap = settings?.promotionalHourlyCap ?? env.PROMOTIONAL_HOURLY_CAP_PER_MERCHANT;

  const count = await withMerchantContext(merchantId, (tx) =>
    tx.message.count({
      where: {
        merchantId,
        tier: "PROMOTIONAL",
        direction: "OUTBOUND",
        status: { in: ["SENT", "DELIVERED", "READ"] },
        sentAt: { gte: oneHourAgo },
      },
    })
  );
  return count < cap;
}

/**
 * Enqueues a message for sending. Delay is computed per-job so pacing is
 * randomized rather than a fixed rate limiter (fixed intervals look robotic;
 * WhatsApp's detection looks for exactly that pattern).
 */
export async function enqueueSend(data: SendJobData): Promise<Job<SendJobData>> {
  const delay = await delayForTier(data.merchantId, data.tier);
  return sendQueue.add("send-message", data, {
    delay,
    attempts: 3,
    backoff: { type: "exponential", delay: 5000 },
    removeOnComplete: 1000,
    removeOnFail: 5000,
  });
}

// ----------------------------------------------------------------------------
// Per-merchant lock — this is the actual correct way to scale.
//
// Multiple DIFFERENT merchants (independent WhatsApp numbers, independent
// Baileys sockets) can and SHOULD be processed in parallel — there's no
// anti-ban reason to serialize unrelated numbers behind each other, and
// doing so just makes the whole system slower as merchant count grows.
//
// But two messages for the SAME merchant must never process at the same
// time — that's what the jittered per-message delay exists to prevent, and
// raw concurrency would silently defeat it (two "ready" jobs for one number
// firing back-to-back regardless of their individual delay values). This
// lock guarantees per-number serialization while allowing cross-merchant
// parallelism, using BullMQ's official "re-delay and retry" mechanism
// (DelayedError) rather than blocking the worker thread.
// ----------------------------------------------------------------------------
const merchantLocks = new Set<string>();
const LOCK_RETRY_DELAY_MS = 1500;

// ----------------------------------------------------------------------------
// Worker — concurrency > 1 lets independent merchants' sends run in
// parallel; the per-merchant lock above (not this number) is what actually
// guarantees one number is never sent to twice at once. Tune via env if
// you scale to many merchants.
// ----------------------------------------------------------------------------
export const sendWorker = new Worker<SendJobData>(
  "wa-send-queue",
  async (job: Job<SendJobData>, token?: string) => {
    const { merchantId, messageId, waJid, tier, content } = job.data;

    if (merchantLocks.has(merchantId)) {
      // Another job for this same merchant is already in flight — re-delay
      // this one a little and let a different merchant's job run instead.
      await job.moveToDelayed(Date.now() + LOCK_RETRY_DELAY_MS, token);
      throw new DelayedError();
    }
    merchantLocks.add(merchantId);

    try {
      if (tier === "PROMOTIONAL") {
        const ok = await withinPromotionalCap(merchantId);
        if (!ok) {
          await withMerchantContext(merchantId, (tx) =>
            tx.message.update({
              where: { id: messageId },
              data: { status: MessageStatus.FAILED, errorReason: "Hourly promotional cap reached" },
            })
          );
          sessionEvents.emit("message:status", merchantId, {
            messageId,
            waJid,
            status: "FAILED",
            errorReason: "Hourly promotional cap reached",
          });
          throw new Error("Promotional hourly cap reached — will not retry automatically");
        }
      }

      const socket = getSocket(merchantId);
      if (!socket) {
        await withMerchantContext(merchantId, (tx) =>
          tx.message.update({
            where: { id: messageId },
            data: { status: MessageStatus.FAILED, errorReason: "WhatsApp session not connected" },
          })
        );
        sessionEvents.emit("message:status", merchantId, {
          messageId,
          waJid,
          status: "FAILED",
          errorReason: "WhatsApp session not connected",
        });
        throw new Error("Session not connected");
      }

      let waMessageId: string | undefined;

      if (content.kind === "text") {
        const result = await socket.sendMessage(waJid, { text: content.text });
        waMessageId = result?.key.id ?? undefined;
      } else if (content.kind === "location") {
        const result = await socket.sendMessage(waJid, {
          location: {
            degreesLatitude: content.latitude,
            degreesLongitude: content.longitude,
            name: content.name,
            address: content.address,
          },
        });
        waMessageId = result?.key.id ?? undefined;
      } else if (content.kind === "contact") {
        const result = await socket.sendMessage(waJid, {
          contacts: { displayName: content.displayName, contacts: [{ vcard: content.vcard }] },
        });
        waMessageId = result?.key.id ?? undefined;
      } else {
        let mediaPayload: any;
        if (content.mediaType === "image") {
          mediaPayload = { image: { url: content.url }, caption: content.caption };
        } else if (content.mediaType === "video") {
          mediaPayload = { video: { url: content.url }, caption: content.caption };
        } else if (content.mediaType === "audio") {
          mediaPayload = {
            audio: { url: content.url },
            mimetype: content.mimetype ?? "audio/ogg; codecs=opus",
            ptt: content.ptt ?? true, // true = renders as a voice-note bubble, not a file attachment
          };
        } else {
          mediaPayload = {
            document: { url: content.url },
            mimetype: content.mimetype ?? "application/pdf",
            fileName: content.filename,
            caption: content.caption,
          };
        }
        const result = await socket.sendMessage(waJid, mediaPayload);
        waMessageId = result?.key.id ?? undefined;
      }

      await withMerchantContext(merchantId, (tx) =>
        tx.message.update({
          where: { id: messageId },
          data: { status: MessageStatus.SENT, sentAt: new Date(), waMessageId },
        })
      );
      sessionEvents.emit("message:status", merchantId, { messageId, waJid, status: "SENT", waMessageId });
    } finally {
      merchantLocks.delete(merchantId);
    }
  },
  { connection, concurrency: env.SEND_WORKER_CONCURRENCY }
);

sendWorker.on("failed", async (job, err) => {
  if (!job) return;
  await withMerchantContext(job.data.merchantId, (tx) =>
    tx.log.create({
      data: {
        merchantId: job.data.merchantId,
        event: "SEND_FAILED",
        meta: { messageId: job.data.messageId, error: err.message, attemptsMade: job.attemptsMade },
      },
    })
  );
});
