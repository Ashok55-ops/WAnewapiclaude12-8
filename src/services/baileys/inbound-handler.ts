// ============================================================================
// Inbound Message Handler
//
// Subscribes to session-manager's raw 'message' event (fired whenever a
// customer replies on WhatsApp), persists it as a Contact + Message row
// scoped to that merchant, and re-emits a richer 'chat:new' event carrying
// the saved DB row — this is what the WebSocket gateway pushes to the
// merchant's connected dashboard/CRM tab for the live two-way chat inbox.
//
// This file is imported once from server.ts purely for its side effect
// (subscribing the listener) — see the `import "./services/baileys/inbound-handler"`
// line there.
// ============================================================================

import { sessionEvents, IncomingMessage } from "./session-manager";
import { withMerchantContext } from "../../config/tenant-context";

export interface SavedInboundMessage {
  merchantId: string;
  contactId: string;
  waJid: string;
  displayName: string | null;
  messageId: string;
  body: string;
  mediaUrl: string | null;
  mediaType: "IMAGE" | "DOCUMENT" | "AUDIO" | "LOCATION" | "CONTACT" | null;
  quotedText: string | null;
  createdAt: Date;
}

sessionEvents.on("message", async (merchantId: string, incoming: IncomingMessage) => {
  try {
    const saved = await withMerchantContext(merchantId, async (tx) => {
      const contact = await tx.contact.upsert({
        where: { merchantId_waJid: { merchantId, waJid: incoming.waJid } },
        update: {
          lastMessageAt: new Date(incoming.timestamp * 1000),
          ...(incoming.displayName ? { displayName: incoming.displayName } : {}),
        },
        create: {
          merchantId,
          waJid: incoming.waJid,
          displayName: incoming.displayName,
          lastMessageAt: new Date(incoming.timestamp * 1000),
        },
      });

      const message = await tx.message.create({
        data: {
          merchantId,
          contactId: contact.id,
          direction: "INBOUND",
          type: incoming.mediaType ?? "TEXT",
          tier: "TRANSACTIONAL", // inbound messages aren't throttle-tiered, but the column is NOT NULL
          body: incoming.text || null,
          mediaUrl: incoming.mediaUrl,
          waMessageId: incoming.waMessageId,
          quotedText: incoming.quotedText,
          status: "DELIVERED",
        },
      });

      return { contact, message };
    });

    const payload: SavedInboundMessage = {
      merchantId,
      contactId: saved.contact.id,
      waJid: saved.contact.waJid,
      displayName: saved.contact.displayName,
      messageId: saved.message.id,
      body: incoming.text,
      mediaUrl: incoming.mediaUrl ?? null,
      mediaType: incoming.mediaType ?? null,
      quotedText: incoming.quotedText ?? null,
      createdAt: saved.message.queuedAt,
    };

    sessionEvents.emit("chat:new", merchantId, payload);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[inbound-handler] failed to persist message for merchant=${merchantId}:`, err);
  }
});

// ----------------------------------------------------------------------------
// A customer reacted (or removed a reaction) to a message. Updates that
// message's `reaction` column directly rather than creating a new chat
// bubble, and pushes a lightweight live-update event so the dashboard can
// refresh just that one message instead of a full thread reload.
// ----------------------------------------------------------------------------
export interface SavedReaction {
  contactId: string;
  messageId: string;
  reaction: string | null;
}

sessionEvents.on(
  "reaction",
  async (merchantId: string, data: { targetWaMessageId: string; emoji: string | null }) => {
    try {
      const updated = await withMerchantContext(merchantId, (tx) =>
        tx.message.updateMany({
          where: { merchantId, waMessageId: data.targetWaMessageId },
          data: { reaction: data.emoji },
        })
      );
      if (updated.count === 0) return; // reaction on a message we don't have a record of — nothing to update

      const message = await withMerchantContext(merchantId, (tx) =>
        tx.message.findFirst({ where: { merchantId, waMessageId: data.targetWaMessageId } })
      );
      if (!message) return;

      const payload: SavedReaction = { contactId: message.contactId, messageId: message.id, reaction: data.emoji };
      sessionEvents.emit("chat:reaction", merchantId, payload);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[inbound-handler] failed to apply reaction for merchant=${merchantId}:`, err);
    }
  }
);
