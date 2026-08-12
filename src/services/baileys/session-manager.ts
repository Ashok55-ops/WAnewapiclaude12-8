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
// RLS NOTE: every DB write here that touches ONE merchant's row runs through
// withMerchantContext() so Postgres RLS policies (prisma/rls.sql) can enforce
// tenant isolation at the database layer too, not just in application code.
// The one exception is restoreAllSessions() at the bottom, which is a
// boot-time system job that legitimately needs to see every tenant's rows —
// it is not reachable from any merchant-facing endpoint, so it intentionally
// uses the raw, unscoped prisma client.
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
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  WASocket,
  ConnectionState as BaileysConnState,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import QRCode from "qrcode";
import path from "path";
import fs from "fs/promises";
import { EventEmitter } from "events";
import { prisma } from "../../config/prisma";
import { withMerchantContext } from "../../config/tenant-context";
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
  mediaUrl?: string;
  mediaType?: "IMAGE" | "DOCUMENT" | "AUDIO" | "LOCATION" | "CONTACT";
  waMessageId: string;
  timestamp: number;
  quotedText?: string; // short preview of the message this was a reply/quote to
}

interface ManagedSession {
  socket: WASocket;
  merchantId: string;
  reconnectAttempts: number;
}

// ----------------------------------------------------------------------------
// WhatsApp wraps some message types inside a container key instead of
// putting the real content at the top level of `message`. Known wrappers:
//   - documentWithCaptionMessage: any document sent WITH a caption (very
//     common for PDFs — most people add a caption)
//   - viewOnceMessage / viewOnceMessageV2 / viewOnceMessageV2Extension:
//     "view once" photos/videos
//   - ephemeralMessage: disappearing-messages chats
// This walks through them until it finds the actual content object.
// ----------------------------------------------------------------------------
function unwrapMessage(message: any): any {
  let current: any = message;
  const wrapperKeys = [
    "documentWithCaptionMessage",
    "viewOnceMessage",
    "viewOnceMessageV2",
    "viewOnceMessageV2Extension",
    "ephemeralMessage",
  ];
  // Follow nested wrappers up to a few levels deep (they can theoretically
  // stack, e.g. an ephemeral chat + document-with-caption together).
  for (let depth = 0; depth < 4; depth++) {
    const wrapperKey = wrapperKeys.find((k) => current?.[k]?.message);
    if (!wrapperKey) break;
    current = current[wrapperKey].message;
  }
  return current;
}

// Builds a short "what was this a reply to" preview string, matching the
// small quote-box WhatsApp itself shows above a reply. Falls back to a
// generic label for quoted media that has no caption text.
function extractQuotedPreview(quotedMessage: any): string | undefined {
  if (!quotedMessage) return undefined;
  const q = unwrapMessage(quotedMessage);
  const text = q.conversation ?? q.extendedTextMessage?.text ?? q.imageMessage?.caption ?? q.documentMessage?.caption;
  if (text) return text.length > 120 ? text.slice(0, 120) + "…" : text;
  if (q.imageMessage) return "[Image]";
  if (q.documentMessage) return `[Document] ${q.documentMessage.fileName ?? ""}`.trim();
  if (q.videoMessage) return "[Video]";
  if (q.audioMessage) return "[Voice message]";
  return "[Message]";
}

// Pulls the phone number out of a vCard's TEL line, e.g.
// "TEL;type=CELL;type=VOICE;waid=919999999999:+919999999999" -> "+919999999999".
// Prefers the `waid=` param (always digits-only, most reliable) over the
// free-text value after the colon.
function extractPhoneFromVcard(vcard: string): string | undefined {
  const waidMatch = vcard.match(/waid=(\d+)/);
  if (waidMatch) return "+" + waidMatch[1];
  const telMatch = vcard.match(/TEL[^:]*:([+\d\s-]+)/);
  return telMatch ? telMatch[1].trim() : undefined;
}

// ----------------------------------------------------------------------------
// Event bus other modules (controllers, inbound-handler, websocket gateway)
// subscribe to. Kept as a plain Node EventEmitter — simplest thing that
// works for a single-process deployment. If you ever scale to multiple
// server instances, replace this with a Redis pub/sub bridge so 'qr' /
// 'status' / 'message' events reach whichever instance holds the merchant's
// socket vs. whichever instance holds the merchant's websocket connection.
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
  const record = await withMerchantContext(merchantId, (tx) =>
    tx.waSession.findUnique({ where: { merchantId } })
  );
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
    try {
      bundle[file] = await fs.readFile(path.join(dir, file), "utf8");
    } catch (err: any) {
      // Baileys actively rotates/deletes pre-key files during normal
      // operation — a file listed by readdir() a moment ago can legitimately
      // be gone by the time we read it. That's not corruption, just a race;
      // skip it and keep going instead of crashing the whole process.
      if (err?.code !== "ENOENT") throw err;
    }
  }

  const { ciphertext, iv, authTag } = encryptJson(bundle);

  await withMerchantContext(merchantId, (tx) =>
    tx.waSession.upsert({
      where: { merchantId },
      update: { authStateEnc: ciphertext, authStateIv: iv, authStateTag: authTag },
      create: {
        merchantId,
        authStateEnc: ciphertext,
        authStateIv: iv,
        authStateTag: authTag,
        status: ConnectionStatus.INITIALIZING,
      },
    })
  );
}

async function setStatus(merchantId: string, status: ConnectionStatus, extra: Record<string, unknown> = {}) {
  await withMerchantContext(merchantId, (tx) =>
    tx.waSession.upsert({
      where: { merchantId },
      update: { status, ...extra },
      create: { merchantId, status, ...extra },
    })
  );
  sessionEvents.emit("status", merchantId, status);
  await withMerchantContext(merchantId, (tx) =>
    tx.log.create({ data: { merchantId, event: `SESSION_${status}`, meta: extra as any } })
  );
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

  // FIX for the well-known Baileys "405 Connection Failure" bug: the library
  // ships with a hardcoded WA-Web protocol version that goes stale quickly
  // (WhatsApp updates it often). Passing a stale version makes WA's servers
  // reject the handshake outright — no QR is ever generated. Fetching the
  // current version at connect-time avoids this. Falls back to Baileys'
  // bundled default if the version-check request itself fails (e.g. no
  // internet), so a transient fetch failure doesn't block startup entirely.
  let waVersion: [number, number, number] | undefined;
  try {
    const { version } = await fetchLatestBaileysVersion();
    waVersion = version;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.log(`[WA DEBUG] fetchLatestBaileysVersion failed, using library default: ${err}`);
  }

  const socket = makeWASocket({
    auth: state,
    version: waVersion,
    // TEMP DEBUG: set to true while diagnosing pairing issues so you can
    // scan straight from the terminal with zero copy/paste delay. Set back
    // to false once QR pairing is confirmed working — the dashboard uses
    // the 'qr' WebSocket event instead, not this.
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

  socket.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      if (msg.key.fromMe) continue; // only inbound
      if (!msg.message) continue;

      // WhatsApp nests some message types inside a "wrapper" key instead of
      // sending the real content directly — most commonly a document sent
      // WITH A CAPTION (documentWithCaptionMessage), and view-once photos/
      // videos (viewOnceMessage / viewOnceMessageV2 / viewOnceMessageV2Extension).
      // Without unwrapping these, a document-with-caption or a forwarded
      // message using one of these wrappers is silently skipped below —
      // this was the actual bug behind "PDF not received" (most PDFs are
      // sent with a caption) and some forwarded/replied messages.
      const content = unwrapMessage(msg.message);

      const text =
        content.conversation ?? content.extendedTextMessage?.text ?? content.imageMessage?.caption ?? content.documentMessage?.caption ?? "";

      // contextInfo (and therefore the quoted message) can live on any
      // content type, not just extendedTextMessage — a reply can be a photo
      // or document too, not only text.
      const contextInfo =
        content.extendedTextMessage?.contextInfo ?? content.imageMessage?.contextInfo ?? content.documentMessage?.contextInfo;
      const quotedText = extractQuotedPreview(contextInfo?.quotedMessage);

      const isImage = !!content.imageMessage;
      const isDocument = !!content.documentMessage;
      const isAudio = !!content.audioMessage;
      const isLocation = !!content.locationMessage || !!content.liveLocationMessage;
      const isContact = !!content.contactMessage || !!content.contactsArrayMessage;

      // Reactions target an EXISTING message rather than being new content
      // of their own — handle them on a completely separate path that
      // updates the original message's `reaction` field, instead of
      // creating a new chat bubble for "Reacted 👍".
      if (content.reactionMessage) {
        const targetWaMessageId = content.reactionMessage.key?.id;
        const emoji = content.reactionMessage.text || null; // WhatsApp sends an empty string when a reaction is REMOVED
        if (targetWaMessageId) {
          sessionEvents.emit("reaction", merchantId, { targetWaMessageId, emoji });
        }
        continue;
      }

      if (!text && !isImage && !isDocument && !isAudio && !isLocation && !isContact) {
        // eslint-disable-next-line no-console
        console.log(
          `[WA DEBUG] unrecognized inbound message type for merchant=${merchantId}, top-level keys=`,
          Object.keys(msg.message),
          "unwrapped keys=",
          Object.keys(content)
        );
        continue; // unsupported/unrecognized type — logged above for diagnosis
      }

      let mediaUrl: string | undefined;
      let mediaType: "IMAGE" | "DOCUMENT" | "AUDIO" | "LOCATION" | "CONTACT" | undefined;
      let finalText = text;

      if (isImage || isDocument || isAudio) {
        try {
          // downloadMediaMessage needs the ORIGINAL msg object (it reads
          // msg.message internally and knows how to unwrap itself for
          // decryption purposes) — pass `msg`, not the unwrapped `content`.
          const buffer = (await downloadMediaMessage(msg, "buffer", {})) as Buffer;
          const dir = path.join(env.SESSIONS_DIR, "..", "public", "uploads", merchantId);
          await fs.mkdir(dir, { recursive: true });

          const ext = isImage ? "jpg" : isAudio ? "ogg" : (content.documentMessage?.fileName?.split(".").pop() ?? "bin");
          const filename = `inbound-${msg.key.id}.${ext}`;
          await fs.writeFile(path.join(dir, filename), buffer);

          mediaUrl = `${env.PUBLIC_BASE_URL}/uploads/${merchantId}/${filename}`;
          mediaType = isImage ? "IMAGE" : isAudio ? "AUDIO" : "DOCUMENT";
        } catch (err) {
          // eslint-disable-next-line no-console
          console.error(`[session-manager] failed to download inbound media for merchant=${merchantId}:`, err);
          // Fall through — still record the text/caption even if the media download failed.
        }
      } else if (isLocation) {
        const loc = content.locationMessage ?? content.liveLocationMessage;
        mediaType = "LOCATION";
        finalText = JSON.stringify({
          latitude: loc.degreesLatitude,
          longitude: loc.degreesLongitude,
          name: loc.name ?? undefined,
          address: loc.address ?? undefined,
        });
      } else if (isContact) {
        // contactMessage = single contact, contactsArrayMessage = multiple —
        // we store whichever came through; multi-contact shares just take
        // the first one's vcard for the summary (good enough for chat display).
        const single = content.contactMessage;
        const multi = content.contactsArrayMessage?.contacts?.[0];
        const vcard = single?.vcard ?? multi?.vcard ?? "";
        mediaType = "CONTACT";
        finalText = JSON.stringify({
          displayName: single?.displayName ?? multi?.displayName ?? "Contact",
          vcard,
          phone: extractPhoneFromVcard(vcard),
        });
      }

      const incoming: IncomingMessage = {
        waJid: msg.key.remoteJid ?? "",
        displayName: msg.pushName ?? undefined,
        text: finalText,
        mediaUrl,
        mediaType,
        waMessageId: msg.key.id ?? "",
        timestamp: Number(msg.messageTimestamp ?? Date.now() / 1000),
        quotedText,
      };
      // Persistence to Contact/Message tables happens in
      // src/services/baileys/inbound-handler.ts, which subscribes to this
      // event — kept separate so this file stays focused on connection
      // lifecycle, not chat storage.
      sessionEvents.emit("message", merchantId, incoming);
    }
  });

  // Delivery/read acknowledgments for OUR outbound messages. Baileys'
  // `update.status` is a numeric enum: 2=SERVER_ACK, 3=DELIVERY_ACK,
  // 4=READ, 5=PLAYED (voice notes). We only care about DELIVERY_ACK and
  // READ/PLAYED — this is what finally closes the "delivery status" gap:
  // Message.deliveredAt/readAt were columns that existed but were never
  // written to before this.
  socket.ev.on("messages.update", (updates) => {
    for (const { key, update } of updates) {
      if (!key.fromMe || !key.id || update.status == null) continue;

      const numericStatus = update.status as unknown as number;
      let newStatus: "DELIVERED" | "READ" | null = null;
      if (numericStatus === 3) newStatus = "DELIVERED";
      if (numericStatus === 4 || numericStatus === 5) newStatus = "READ";
      if (!newStatus) continue;

      handleAckUpdate(merchantId, key.id, newStatus).catch((err) =>
        // eslint-disable-next-line no-console
        console.error(`[session-manager] ack update failed for merchant=${merchantId}:`, err)
      );
    }
  });
}

async function handleAckUpdate(
  merchantId: string,
  waMessageId: string,
  newStatus: "DELIVERED" | "READ"
): Promise<void> {
  const timestampField = newStatus === "DELIVERED" ? "deliveredAt" : "readAt";

  const result = await withMerchantContext(merchantId, (tx) =>
    tx.message.updateMany({
      where: { merchantId, waMessageId },
      data: { status: newStatus, [timestampField]: new Date() },
    })
  );

  if (result.count > 0) {
    sessionEvents.emit("message:status", merchantId, { waMessageId, status: newStatus });
  }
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
      await teardownSession(merchantId, { wipe: true, status: ConnectionStatus.LOGGED_OUT });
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
    await withMerchantContext(merchantId, (tx) =>
      tx.log.create({ data: { merchantId, event: "RECONNECT_GIVE_UP", meta: { attempts } } })
    );
    return;
  }

  await setStatus(merchantId, ConnectionStatus.RECONNECTING, { reconnectAttempts: attempts });

  const delay = BASE_BACKOFF_MS * Math.pow(2, attempts - 1); // 2s, 4s, 8s, 16s, 32s
  setTimeout(() => {
    startSession(merchantId).catch((err) =>
      withMerchantContext(merchantId, (tx) =>
        tx.log.create({ data: { merchantId, event: "RECONNECT_ERROR", meta: { error: String(err) } } })
      )
    );
  }, delay);
}

/**
 * Cleanly stops a session. `wipe: true` also deletes on-disk + DB auth state
 * (used for logout) AND sets the DB status so a subsequent /qr call actually
 * starts a fresh session instead of thinking the old one is still CONNECTED.
 */
export async function teardownSession(
  merchantId: string,
  opts: { wipe?: boolean; status?: ConnectionStatus } = {}
): Promise<void> {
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
    await withMerchantContext(merchantId, (tx) =>
      tx.waSession.update({
        where: { merchantId },
        data: { authStateEnc: null, authStateIv: null, authStateTag: null, waJid: null, phoneNumber: null },
      })
    ).catch(() => void 0); // ok if record doesn't exist

    // This was previously missing — status stayed CONNECTED in the DB even
    // after a manual logout, so the next /qr call short-circuited thinking
    // a session was still live and never started a fresh one.
    await setStatus(merchantId, opts.status ?? ConnectionStatus.DISCONNECTED);
  }
}

/** Returns the live socket for a merchant, or null if not connected. Used by the send layer. */
export function getSocket(merchantId: string): WASocket | null {
  return activeSessions.get(merchantId)?.socket ?? null;
}

/**
 * Explicit soft-restart: tears down the current socket WITHOUT wiping saved
 * credentials, then starts a fresh one — reuses the existing pairing, no QR
 * re-scan needed. Useful when a merchant's connection seems stuck/stale and
 * they want to force a reconnect rather than waiting for automatic retry.
 */
export async function reconnectSession(merchantId: string): Promise<void> {
  await teardownSession(merchantId, { wipe: false });
  await startSession(merchantId);
}

/**
 * Restores all previously-connected sessions on process boot.
 * INTENTIONALLY unscoped (raw prisma, not withMerchantContext) — this is a
 * system-level job that must see every tenant's rows at once, and it only
 * ever runs from server.ts at startup, never from a merchant-facing route.
 */
export async function restoreAllSessions(): Promise<void> {
  const sessions = await prisma.waSession.findMany({
    where: { status: { in: [ConnectionStatus.CONNECTED, ConnectionStatus.RECONNECTING] } },
  });
  for (const s of sessions) {
    await startSession(s.merchantId);
  }
}
