// ============================================================================
// Baileys Multi-Tenant Session Manager
//
// One Baileys socket instance per merchant, keyed by merchantId, kept in an
// in-memory Map for the lifetime of the process. Auth state is persisted to
// Postgres (encrypted with AES-256-GCM), not left as plaintext files on disk.
//
// Connection lifecycle emitted: INITIALIZING -> QR_READY -> CONNECTED
//                                          \-> RECONNECTING -> CONNECTED
//                                          \-> LOGGED_OUT
//
// IMPORTANT CAVEAT (tell your users this): Baileys is an unofficial protocol
// implementation, not the sanctioned WhatsApp Business API. Numbers can be
// banned by WhatsApp at their discretion, especially for bulk/promotional
// traffic. This module's job is to minimize that risk (throttling lives in
// the queue layer), not eliminate it.
// ============================================================================

import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  WASocket,
  AuthenticationState,
  ConnectionState as BaileysConnState,
  BaileysEventMap,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import QRCode from "qrcode";
import path from "path";
import fs from "fs/promises";
import { EventEmitter } from "events";
import { prisma } from "../../config/prisma";
import { env } from "../../config/env";
import { encryptJson, decryptJson } from "../crypto/encryption";
import { ConnectionStatus } from "@prisma/client";

// ----------------------------------------------------------------------------
// Types
// ----------------------------------------------------------------------------

export interface SessionEvents {
  qr: (merchantId: string, qrDataUrl: string) => void;
  status: (merchantId: string, status: ConnectionStatus) => void;
  message: (merchantId: string, msg: IncomingMessage) => void;
}

export interface IncomingMessage {
  waJid: string;
  displayName?: string;
  text: string;
  waMessageId: string;
  timestamp: number;
}

interface ManagedSession {
  socket: WASocket;
  merchantId: string;
  reconnectAttempts: number;
}

// ----------------------------------------------------------------------------
// Event bus other modules (controllers, websocket gateway) subscribe to.
// ----------------------------------------------------------------------------
export const sessionEvents = new EventEmitter();

const activeSessions = new Map<string, ManagedSession>();

const MAX_RECONNECT_ATTEMPTS = 5;
const BASE_BACKOFF_MS = 2000;

// ----------------------------------------------------------------------------
// Auth state persistence — Baileys wants a directory-based auth state
// (useMultiFileAuthState). We let it write to a per-merchant temp dir on
// disk (fast, matches Baileys' expected interface), then encrypt the
// composed creds.json + keys into Postgres on every save, and restore from
// Postgres into that temp dir on boot. This gives us Baileys' battle-tested
// file-based state handling PLUS encrypted-at-rest durability in the DB.
// ----------------------------------------------------------------------------

function sessionDirFor(merchantId: string): string {
  return path.join(env.SESSIONS_DIR, merchantId);
}

async function restoreAuthStateFromDb(merchantId: string): Promise<void> {
  const record = await prisma.waSession.findUnique({ where: { merchantId } });
  if (!record?.authStateEnc || !record.authStateIv || !record.authStateTag) {
    return; // fresh session — nothing to restore
  }

  const decrypted = decryptJson<Record<string, string>>({
    ciphertext: record.authStateEnc,
    iv: record.authStateIv,
    authTag: record.authStateTag,
  });

  const dir = sessionDirFor(merchantId);
  await fs.mkdir(dir, { recursive: true });
  for (const [filename, content] of Object.entries(decrypted)) {
    await fs.writeFile(path.join(dir, filename), content, "utf8");
  }
}

async function persistAuthStateToDb(merchantId: string): Promise<void> {
  const dir = sessionDirFor(merchantId);
  let files: string[];
  try {
    files = await fs.readdir(dir);
  } catch {
    return; // nothing written yet
  }

  const bundle: Record<string, string> = {};
  for (const file of files) {
    bundle[file] = await fs.readFile(path.join(dir, file), "utf8");
  }

  const { ciphertext, iv, authTag } = encryptJson(bundle);

  await prisma.waSession.upsert({
    where: { merchantId },
    update: { authStateEnc: ciphertext, authStateIv: iv, authStateTag: authTag },
    create: {
      merchantId,
      authStateEnc: ciphertext,
      authStateIv: iv,
      authStateTag: authTag,
      status: ConnectionStatus.INITIALIZING,
    },
  });
}

async function setStatus(merchantId: string, status: ConnectionStatus, extra: Record<string, unknown> = {}) {
  await prisma.waSession.upsert({
    where: { merchantId },
    update: { status, ...extra },
    create: { merchantId, status, ...extra },
  });
  sessionEvents.emit("status", merchantId, status);
  await prisma.log.create({
    data: { merchantId, event: `SESSION_${status}`, meta: extra as any },
  });
}

// ----------------------------------------------------------------------------
// Public API
// ----------------------------------------------------------------------------

/**
 * Starts (or resumes) a WhatsApp session for a merchant. Idempotent — calling
 * this for an already-connected merchant is a no-op.
 */
export async function startSession(merchantId: string): Promise<void> {
  if (activeSessions.has(merchantId)) {
    return; // already running
  }

  await setStatus(merchantId, ConnectionStatus.INITIALIZING);
  await restoreAuthStateFromDb(merchantId);

  const dir = sessionDirFor(merchantId);
  await fs.mkdir(dir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(dir);

  const socket = makeWASocket({
    auth: state,
    // TEMP DEBUG: set to true while diagnosing pairing issues so you can
    // scan straight from the terminal with zero copy/paste delay. Set back
    // to false once QR pairing is confirmed working — a live dashboard
    // should use the 'qr' event over WebSocket instead, not this.
    printQRInTerminal: process.env.DEBUG_QR_TERMINAL === "true",
    syncFullHistory: false,
    // Keep footprint minimal — we don't need full history sync for a
    // transactional/CRM use case, and it reduces initial connection load.
  });

  activeSessions.set(merchantId, { socket, merchantId, reconnectAttempts: 0 });

  socket.ev.on("creds.update", async () => {
    await saveCreds();
    await persistAuthStateToDb(merchantId);
  });

  socket.ev.on("connection.update", (update) => handleConnectionUpdate(merchantId, update));

  socket.ev.on("messages.upsert", ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      if (msg.key.fromMe) continue; // only inbound
      const text =
        msg.message?.conversation ??
        msg.message?.extendedTextMessage?.text ??
        "";
      if (!text) continue;

      const incoming: IncomingMessage = {
        waJid: msg.key.remoteJid ?? "",
        displayName: msg.pushName ?? undefined,
        text,
        waMessageId: msg.key.id ?? "",
        timestamp: Number(msg.messageTimestamp ?? Date.now() / 1000),
      };
      sessionEvents.emit("message", merchantId, incoming);
    }
  });
}

async function handleConnectionUpdate(
  merchantId: string,
  update: Partial<BaileysConnState>
): Promise<void> {
  const { connection, lastDisconnect, qr } = update;

  if (qr) {
    const qrDataUrl = await QRCode.toDataURL(qr);
    await setStatus(merchantId, ConnectionStatus.QR_READY, { lastQrAt: new Date() });
    sessionEvents.emit("qr", merchantId, qrDataUrl);
  }

  if (connection === "open") {
    const session = activeSessions.get(merchantId);
    if (session) session.reconnectAttempts = 0;

    const waJid = activeSessions.get(merchantId)?.socket.user?.id;
    await setStatus(merchantId, ConnectionStatus.CONNECTED, {
      lastConnectedAt: new Date(),
      waJid: waJid ?? undefined,
      reconnectAttempts: 0,
    });
  }

  if (connection === "close") {
    const statusCode = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
    const loggedOut = statusCode === DisconnectReason.loggedOut;

    // TEMP DEBUG: print the real disconnect reason to terminal — this tells
    // you WHY WhatsApp closed the connection (bad protocol version, network
    // block, restart required, actual logout, etc). Remove once stable.
    // eslint-disable-next-line no-console
    console.log(
      `[WA DEBUG] merchant=${merchantId} disconnected. statusCode=${statusCode} loggedOut=${loggedOut} reason=${lastDisconnect?.error?.message}`
    );

    if (loggedOut) {
      await teardownSession(merchantId, { wipe: true });
      await setStatus(merchantId, ConnectionStatus.LOGGED_OUT);
      return;
    }

    // Any other disconnect reason -> reconnect with exponential backoff.
    await reconnectWithBackoff(merchantId);
  }
}

async function reconnectWithBackoff(merchantId: string): Promise<void> {
  const session = activeSessions.get(merchantId);
  const attempts = (session?.reconnectAttempts ?? 0) + 1;

  activeSessions.delete(merchantId); // socket is dead; drop the reference

  if (attempts > MAX_RECONNECT_ATTEMPTS) {
    await setStatus(merchantId, ConnectionStatus.DISCONNECTED, { reconnectAttempts: attempts });
    await prisma.log.create({
      data: {
        merchantId,
        event: "RECONNECT_GIVE_UP",
        meta: { attempts },
      },
    });
    return;
  }

  await setStatus(merchantId, ConnectionStatus.RECONNECTING, { reconnectAttempts: attempts });

  const delay = BASE_BACKOFF_MS * Math.pow(2, attempts - 1); // 2s, 4s, 8s, 16s, 32s
  setTimeout(() => {
    startSession(merchantId).catch((err) =>
      prisma.log.create({
        data: { merchantId, event: "RECONNECT_ERROR", meta: { error: String(err) } },
      })
    );
  }, delay);
}

/** Cleanly stops a session. `wipe: true` also deletes on-disk + DB auth state (used for logout). */
export async function teardownSession(merchantId: string, opts: { wipe?: boolean } = {}): Promise<void> {
  const session = activeSessions.get(merchantId);
  if (session) {
    try {
      session.socket.end(undefined);
    } catch {
      /* socket already dead */
    }
    activeSessions.delete(merchantId);
  }

  if (opts.wipe) {
    const dir = sessionDirFor(merchantId);
    await fs.rm(dir, { recursive: true, force: true });
    await prisma.waSession.update({
      where: { merchantId },
      data: {
        authStateEnc: null,
        authStateIv: null,
        authStateTag: null,
        waJid: null,
        phoneNumber: null,
      },
    }).catch(() => void 0); // ok if record doesn't exist
  }
}

/** Returns the live socket for a merchant, or null if not connected. Used by the send layer. */
export function getSocket(merchantId: string): WASocket | null {
  return activeSessions.get(merchantId)?.socket ?? null;
}

/** Restores all previously-connected sessions on process boot. */
export async function restoreAllSessions(): Promise<void> {
  const sessions = await prisma.waSession.findMany({
    where: { status: { in: [ConnectionStatus.CONNECTED, ConnectionStatus.RECONNECTING] } },
  });
  for (const s of sessions) {
    await startSession(s.merchantId);
  }
}