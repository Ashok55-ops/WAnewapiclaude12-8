// ============================================================================
// AppointOps WhatsApp Gateway — Server Entry Point
// ============================================================================

import express from "express";
import path from "path";
import cookieParser from "cookie-parser";
import cors from "cors";
import helmet from "helmet";
import { env } from "./config/env";
import whatsappRoutes from "./routes/whatsapp.routes";
import healthRoutes from "./routes/health.routes";
import { restoreAllSessions } from "./services/baileys/session-manager";
import "./services/queue/message-queue"; // starts the BullMQ worker

const app = express();

app.use(helmet({ contentSecurityPolicy: false })); // CSP off so the plain dashboard.html works without a nonce setup
app.use(cors({ origin: process.env.CORS_ORIGIN?.split(",") ?? "*", credentials: true }));
app.use(express.json({ limit: "5mb" }));
app.use(cookieParser());

// Merchant-facing QR/connect dashboard — http://localhost:4000/dashboard.html
app.use(express.static(path.join(__dirname, "..", "public")));

app.use("/api/v1/whatsapp", healthRoutes); // unauthenticated
app.use("/api/v1/whatsapp", whatsappRoutes); // JWT-protected

// Global error handler — never leak stack traces in production responses.
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  // eslint-disable-next-line no-console
  console.error(err);
  res.status(500).json({
    error: "Internal server error",
    detail: env.NODE_ENV === "development" ? err.message : undefined,
  });
});

app.listen(env.PORT, async () => {
  // eslint-disable-next-line no-console
  console.log(`[AppointOps WA Gateway] listening on port ${env.PORT} (${env.NODE_ENV})`);
  await restoreAllSessions();
  // eslint-disable-next-line no-console
  console.log("[AppointOps WA Gateway] restored previously-connected sessions");
});