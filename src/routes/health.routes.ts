// ============================================================================
// GET /api/v1/whatsapp/health — unauthenticated infra healthcheck.
// Deliberately does NOT require JWT (used by Docker/K8s/uptime monitors)
// and deliberately does NOT expose per-merchant data — aggregate counts only.
// ============================================================================

import { Router, Request, Response } from "express";
import { prisma } from "../config/prisma";
import { sendQueue } from "../services/queue/message-queue";

const router = Router();

router.get("/health", async (_req: Request, res: Response) => {
  const [connectedSessions, waiting, active, failed] = await Promise.all([
    prisma.waSession.count({ where: { status: "CONNECTED" } }),
    sendQueue.getWaitingCount(),
    sendQueue.getActiveCount(),
    sendQueue.getFailedCount(),
  ]);

  const mem = process.memoryUsage();

  res.json({
    status: "ok",
    uptimeSeconds: Math.floor(process.uptime()),
    memory: {
      rssMb: Math.round(mem.rss / 1024 / 1024),
      heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
    },
    sockets: { connected: connectedSessions },
    queue: { waiting, active, failed },
  });
});

export default router;
