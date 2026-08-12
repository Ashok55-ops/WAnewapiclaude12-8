// ============================================================================
// AppointOps WhatsApp Gateway — Server Entry Point
// ============================================================================

import express from "express";
import "express-async-errors"; // MUST be imported before any routes — patches Express to route async handler rejections to the error middleware instead of hanging the request silently
import http from "http";
import path from "path";
import cookieParser from "cookie-parser";
import cors from "cors";
import helmet from "helmet";
import { env } from "./config/env";
import whatsappRoutes from "./routes/whatsapp.routes";
import healthRoutes from "./routes/health.routes";
import authRoutes from "./routes/auth.routes";
import apiKeyRoutes from "./routes/api-key.routes";
import webhookRoutes from "./routes/webhook.routes";
import contactRoutes from "./routes/contact.routes";
import mediaRoutes from "./routes/media.routes";
import { generalApiLimiter } from "./middleware/rate-limit.middleware";
import { restoreAllSessions } from "./services/baileys/session-manager";
import { initSocketGateway } from "./services/socket/socket-gateway";
import "./services/baileys/inbound-handler"; // side-effect: persists inbound WhatsApp replies + emits chat:new
import "./services/queue/message-queue"; // side-effect: starts the BullMQ send worker
import "./services/webhook/webhook-dispatcher"; // side-effect: starts the webhook delivery worker + event listeners

const app = express();
const httpServer = http.createServer(app);

// Safety net for errors OUTSIDE Express's request/response cycle — Baileys
// event listeners (session-manager.ts), BullMQ job processors, and the
// webhook dispatcher all run as background event handlers, not Express
// routes, so express-async-errors above doesn't cover them. Without this,
// any unhandled error in one of those (like the pre-key file race condition
// that used to crash persistAuthStateToDb) takes the ENTIRE server down —
// including every other merchant's connection and every in-flight request.
// Logging and continuing is the right call here: one bad background job
// failing should never mean the whole gateway goes offline.
process.on("unhandledRejection", (reason) => {
  // eslint-disable-next-line no-console
  console.error("[FATAL-AVOIDED] Unhandled promise rejection:", reason);
});
process.on("uncaughtException", (err) => {
  // eslint-disable-next-line no-console
  console.error("[FATAL-AVOIDED] Uncaught exception:", err);
});

app.use(helmet({ contentSecurityPolicy: false })); // CSP off so the plain dashboard.html works without a nonce setup
app.use(cors({ origin: process.env.CORS_ORIGIN?.split(",") ?? "*", credentials: true }));
app.use(express.json({ limit: "5mb" }));
app.use(cookieParser());

// Backstop against runaway/abusive clients hitting the REST API itself —
// separate from and in addition to the BullMQ send-queue's own anti-ban
// pacing (that layer paces outbound WhatsApp traffic; this layer paces
// inbound HTTP requests).
app.use(generalApiLimiter);

// Merchant-facing QR/connect dashboard (http://localhost:4000/dashboard.html)
// AND uploaded invoice/media files (http://localhost:4000/uploads/<merchantId>/<file>)
// both live under /public.
app.use(express.static(path.join(__dirname, "..", "public")));

app.use("/api/v1/auth", authRoutes); // unauthenticated (signup/login)
app.use("/api/v1/whatsapp", healthRoutes); // unauthenticated (infra healthcheck)
app.use("/api/v1/whatsapp", whatsappRoutes); // JWT or API-key protected
app.use("/api/v1/api-keys", apiKeyRoutes); // JWT or API-key protected (creation is JWT-only)
app.use("/api/v1/webhooks", webhookRoutes); // JWT or API-key protected
app.use("/api/v1/contacts", contactRoutes); // JWT or API-key protected
app.use("/api/v1/media", mediaRoutes); // JWT or API-key protected

// Global error handler — never leak stack traces in production responses.
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  // eslint-disable-next-line no-console
  console.error(err);
  res.status(500).json({
    error: "Internal server error",
    detail: env.NODE_ENV === "development" ? err.message : undefined,
  });
});

// WebSocket layer — live QR push, connection status, and inbound chat
// messages instead of dashboard polling. See src/services/socket/socket-gateway.ts.
initSocketGateway(httpServer);

httpServer.listen(env.PORT, async () => {
  // eslint-disable-next-line no-console
  console.log(`[AppointOps WA Gateway] listening on port ${env.PORT} (${env.NODE_ENV})`);
  await restoreAllSessions();
  // eslint-disable-next-line no-console
  console.log("[AppointOps WA Gateway] restored previously-connected sessions");
});
