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
// ============================================================================

import { Queue, Worker, Job } from "bullmq";
import IORedis from "ioredis";
import { env } from "../../config/env";
import { prisma } from "../../config/prisma";
import { getSocket } from "../baileys/session-manager";
import { MessageTier, MessageStatus } from "@prisma/client";

export interface SendJobData {
  merchantId: string;
  messageId: string; // Message row already created with status QUEUED
  waJid: string;
  tier: MessageTier;
  content:
    | { kind: "text"; text: string }
    | { kind: "media"; url: string; caption?: string; mediaType: "image" | "document" };
}

const connection = new IORedis(env.REDIS_URL, { maxRetriesPerRequest: null });

export const sendQueue = new Queue<SendJobData>("wa-send-queue", { connection });

// ----------------------------------------------------------------------------
// Jitter helpers
// ----------------------------------------------------------------------------
function randomDelay(minMs: number, maxMs: number): number {
  return Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
}

function delayForTier(tier: MessageTier): number {
  return tier === "PROMOTIONAL"
    ? randomDelay(env.PROMOTIONAL_DELAY_MIN_MS, env.PROMOTIONAL_DELAY_MAX_MS)
    : randomDelay(env.TRANSACTIONAL_DELAY_MIN_MS, env.TRANSACTIONAL_DELAY_MAX_MS);
}

// ----------------------------------------------------------------------------
// Hourly cap check for PROMOTIONAL tier — sliding window via DB count.
// ----------------------------------------------------------------------------
async function withinPromotionalCap(merchantId: string): Promise<boolean> {
  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const count = await prisma.message.count({
    where: {
      merchantId,
      tier: "PROMOTIONAL",
      direction: "OUTBOUND",
      status: { in: ["SENT", "DELIVERED", "READ"] },
      sentAt: { gte: oneHourAgo },
    },
  });
  return count < env.PROMOTIONAL_HOURLY_CAP_PER_MERCHANT;
}

/**
 * Enqueues a message for sending. Delay is computed per-job so pacing is
 * randomized rather than a fixed rate limiter (fixed intervals look robotic;
 * WhatsApp's detection looks for exactly that pattern).
 */
export async function enqueueSend(data: SendJobData): Promise<Job<SendJobData>> {
  const delay = delayForTier(data.tier);
  return sendQueue.add("send-message", data, {
    delay,
    attempts: 3,
    backoff: { type: "exponential", delay: 5000 },
    removeOnComplete: 1000,
    removeOnFail: 5000,
  });
}

// ----------------------------------------------------------------------------
// Worker — processes one job at a time PER PROCESS. Concurrency is
// deliberately conservative; scale by running more merchants, not by racing
// messages for the same merchant's socket.
// ----------------------------------------------------------------------------
export const sendWorker = new Worker<SendJobData>(
  "wa-send-queue",
  async (job: Job<SendJobData>) => {
    const { merchantId, messageId, waJid, tier, content } = job.data;

    if (tier === "PROMOTIONAL") {
      const ok = await withinPromotionalCap(merchantId);
      if (!ok) {
        await prisma.message.update({
          where: { id: messageId },
          data: { status: MessageStatus.FAILED, errorReason: "Hourly promotional cap reached" },
        });
        throw new Error("Promotional hourly cap reached — will not retry automatically");
      }
    }

    const socket = getSocket(merchantId);
    if (!socket) {
      await prisma.message.update({
        where: { id: messageId },
        data: { status: MessageStatus.FAILED, errorReason: "WhatsApp session not connected" },
      });
      throw new Error("Session not connected");
    }

    let waMessageId: string | undefined;

    if (content.kind === "text") {
      const result = await socket.sendMessage(waJid, { text: content.text });
      waMessageId = result?.key.id ?? undefined;
    } else {
      const mediaPayload =
        content.mediaType === "image"
          ? { image: { url: content.url }, caption: content.caption }
          : { document: { url: content.url }, mimetype: "application/pdf", caption: content.caption };
      const result = await socket.sendMessage(waJid, mediaPayload as any);
      waMessageId = result?.key.id ?? undefined;
    }

    await prisma.message.update({
      where: { id: messageId },
      data: { status: MessageStatus.SENT, sentAt: new Date(), waMessageId },
    });
  },
  { connection, concurrency: 1 }
);

sendWorker.on("failed", async (job, err) => {
  if (!job) return;
  await prisma.log.create({
    data: {
      merchantId: job.data.merchantId,
      event: "SEND_FAILED",
      meta: { messageId: job.data.messageId, error: err.message, attemptsMade: job.attemptsMade },
    },
  });
});
