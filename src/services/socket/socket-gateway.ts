// ============================================================================
// WebSocket Gateway (Socket.IO)
//
// Replaces polling for QR codes and inbound messages. Each merchant's
// dashboard/CRM tab opens one authenticated socket connection and joins a
// room scoped to their merchantId — so events for Merchant A's WhatsApp
// session are structurally impossible to leak to Merchant B's socket
// (Socket.IO rooms are server-side; a client can only receive what the
// server explicitly emits to its own room).
//
// Client usage (see public/dashboard.html for the real implementation):
//
//   const socket = io({ auth: { token: "<jwt>" } });
//   socket.on("qr", (dataUrl) => ...);
//   socket.on("status", (status) => ...);
//   socket.on("chat:new", (message) => ...);
//
// Auth: the JWT is passed in the Socket.IO handshake `auth` payload (NOT a
// query string, which can leak into proxy/access logs). Verified once at
// connection time using the same jsonwebtoken secret as the REST API.
// ============================================================================

import { Server as HttpServer } from "http";
import { Server as SocketIOServer, Socket } from "socket.io";
import jwt from "jsonwebtoken";
import { env } from "../../config/env";
import { sessionEvents } from "../baileys/session-manager";
import { SavedInboundMessage, SavedReaction } from "../baileys/inbound-handler";
import { ConnectionStatus } from "@prisma/client";

interface SocketAuthPayload {
  merchantId: string;
  role: string;
}

function roomFor(merchantId: string): string {
  return `merchant:${merchantId}`;
}

export function initSocketGateway(httpServer: HttpServer): SocketIOServer {
  const io = new SocketIOServer(httpServer, {
    cors: { origin: process.env.CORS_ORIGIN?.split(",") ?? "*", credentials: true },
  });

  // ---- Auth middleware: runs once per connection attempt ----
  io.use((socket: Socket, next) => {
    const token = socket.handshake.auth?.token as string | undefined;
    if (!token) {
      next(new Error("Missing auth token"));
      return;
    }
    try {
      const decoded = jwt.verify(token, env.JWT_SECRET) as SocketAuthPayload;
      if (!decoded.merchantId) {
        next(new Error("Malformed token"));
        return;
      }
      (socket.data as SocketAuthPayload) = { merchantId: decoded.merchantId, role: decoded.role };
      next();
    } catch {
      next(new Error("Invalid or expired token"));
    }
  });

  io.on("connection", (socket: Socket) => {
    const { merchantId } = socket.data as SocketAuthPayload;
    socket.join(roomFor(merchantId));
  });

  // ---- Bridge session-manager's internal event bus -> this merchant's room ----
  sessionEvents.on("qr", (merchantId: string, qrDataUrl: string) => {
    io.to(roomFor(merchantId)).emit("qr", qrDataUrl);
  });

  sessionEvents.on("status", (merchantId: string, status: ConnectionStatus) => {
    io.to(roomFor(merchantId)).emit("status", status);
  });

  sessionEvents.on("chat:new", (merchantId: string, message: SavedInboundMessage) => {
    io.to(roomFor(merchantId)).emit("chat:new", message);
  });

  sessionEvents.on("chat:reaction", (merchantId: string, data: SavedReaction) => {
    io.to(roomFor(merchantId)).emit("chat:reaction", data);
  });

  return io;
}
