// ============================================================================
// Contacts Controller
//
// Contacts are auto-created today whenever a message is sent/received (see
// whatsapp.controller.ts and inbound-handler.ts) — this adds the ability to
// manage them directly: pre-create a contact before ever messaging them,
// look one up, or update fields like displayName/optedIn.
//
// Identified by phone number in the URL (matches the spec) — internally
// converted to/from the WhatsApp JID format (`<digits>@s.whatsapp.net`).
// ============================================================================

import { Request, Response } from "express";
import { z } from "zod";
import { withMerchantContext } from "../config/tenant-context";

function phoneToJid(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return `${digits}@s.whatsapp.net`;
}

function jidToPhone(waJid: string): string {
  return waJid.replace("@s.whatsapp.net", "").replace("@lid", "");
}

// ----------------------------------------------------------------------------
// POST /api/v1/contacts
// ----------------------------------------------------------------------------
const createSchema = z.object({
  phone: z.string().min(5),
  displayName: z.string().optional(),
  optedIn: z.boolean().optional().default(true),
});

export async function createContact(req: Request, res: Response): Promise<void> {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid payload", details: parsed.error.flatten() });
    return;
  }
  const merchantId = req.auth!.merchantId;
  const waJid = phoneToJid(parsed.data.phone);

  const existing = await withMerchantContext(merchantId, (tx) =>
    tx.contact.findFirst({ where: { merchantId, waJid } })
  );
  if (existing) {
    res.status(409).json({ error: "A contact with this phone number already exists.", id: existing.id });
    return;
  }

  const contact = await withMerchantContext(merchantId, (tx) =>
    tx.contact.create({
      data: { merchantId, waJid, displayName: parsed.data.displayName, optedIn: parsed.data.optedIn },
    })
  );

  res.status(201).json(serialize(contact));
}

// ----------------------------------------------------------------------------
// GET /api/v1/contacts
// ----------------------------------------------------------------------------
export async function listContacts(req: Request, res: Response): Promise<void> {
  const merchantId = req.auth!.merchantId;
  const contacts = await withMerchantContext(merchantId, (tx) =>
    tx.contact.findMany({ where: { merchantId }, orderBy: { lastMessageAt: "desc" }, take: 200 })
  );
  res.json({ contacts: contacts.map(serialize) });
}

// ----------------------------------------------------------------------------
// GET /api/v1/contacts/:phone
// ----------------------------------------------------------------------------
export async function getContact(req: Request, res: Response): Promise<void> {
  const merchantId = req.auth!.merchantId;
  const waJid = phoneToJid(req.params.phone);

  const contact = await withMerchantContext(merchantId, (tx) => tx.contact.findFirst({ where: { merchantId, waJid } }));
  if (!contact) {
    res.status(404).json({ error: "Contact not found." });
    return;
  }
  res.json(serialize(contact));
}

// ----------------------------------------------------------------------------
// PUT /api/v1/contacts/:phone
// ----------------------------------------------------------------------------
const updateSchema = z.object({
  displayName: z.string().optional(),
  optedIn: z.boolean().optional(),
});

export async function updateContact(req: Request, res: Response): Promise<void> {
  const parsed = updateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid payload", details: parsed.error.flatten() });
    return;
  }
  const merchantId = req.auth!.merchantId;
  const waJid = phoneToJid(req.params.phone);

  const existing = await withMerchantContext(merchantId, (tx) => tx.contact.findFirst({ where: { merchantId, waJid } }));
  if (!existing) {
    res.status(404).json({ error: "Contact not found." });
    return;
  }

  const updated = await withMerchantContext(merchantId, (tx) =>
    tx.contact.update({ where: { id: existing.id }, data: parsed.data })
  );
  res.json(serialize(updated));
}

function serialize(c: {
  id: string;
  waJid: string;
  displayName: string | null;
  optedIn: boolean;
  lastMessageAt: Date | null;
  createdAt: Date;
}) {
  return {
    id: c.id,
    phone: jidToPhone(c.waJid),
    waJid: c.waJid,
    displayName: c.displayName,
    optedIn: c.optedIn,
    lastMessageAt: c.lastMessageAt,
    createdAt: c.createdAt,
  };
}
