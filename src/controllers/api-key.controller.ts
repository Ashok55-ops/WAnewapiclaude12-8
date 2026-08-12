// ============================================================================
// API Key Controller
//
// Creating a key requires a JWT session (real human, logged into the
// dashboard) with MERCHANT_ADMIN role — not another API key — so a leaked
// key can't be used to mint further keys for itself.
// Listing/revoking are allowed via either credential type, since a merchant's
// CRM backend might reasonably need to rotate its own key programmatically.
// ============================================================================

import { Request, Response } from "express";
import { z } from "zod";
import { withMerchantContext } from "../config/tenant-context";
import { generateApiKey } from "../utils/api-key";

// ----------------------------------------------------------------------------
// POST /api/v1/api-keys
// ----------------------------------------------------------------------------
const createSchema = z.object({
  label: z.string().min(1).max(100),
});

export async function createApiKey(req: Request, res: Response): Promise<void> {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid payload", details: parsed.error.flatten() });
    return;
  }
  const merchantId = req.auth!.merchantId;
  const { rawKey, keyPrefix, keyHash } = generateApiKey();

  const record = await withMerchantContext(merchantId, (tx) =>
    tx.apiKey.create({
      data: { merchantId, label: parsed.data.label, keyPrefix, keyHash },
    })
  );

  // The raw key is returned ONCE, here, and never again — the DB only ever
  // stores its hash. Make sure the merchant copies it now.
  res.status(201).json({
    id: record.id,
    label: record.label,
    apiKey: rawKey,
    warning: "Copy this key now — it will not be shown again.",
  });
}

// ----------------------------------------------------------------------------
// GET /api/v1/api-keys
// ----------------------------------------------------------------------------
export async function listApiKeys(req: Request, res: Response): Promise<void> {
  const merchantId = req.auth!.merchantId;
  const keys = await withMerchantContext(merchantId, (tx) =>
    tx.apiKey.findMany({
      where: { merchantId, revokedAt: null },
      orderBy: { createdAt: "desc" },
      select: { id: true, label: true, keyPrefix: true, isActive: true, lastUsedAt: true, createdAt: true },
    })
  );
  res.json({ apiKeys: keys });
}

// ----------------------------------------------------------------------------
// DELETE /api/v1/api-keys/:id
// ----------------------------------------------------------------------------
export async function revokeApiKey(req: Request, res: Response): Promise<void> {
  const merchantId = req.auth!.merchantId;
  const { id } = req.params;

  const result = await withMerchantContext(merchantId, (tx) =>
    tx.apiKey.updateMany({
      where: { id, merchantId },
      data: { isActive: false, revokedAt: new Date() },
    })
  );

  if (result.count === 0) {
    res.status(404).json({ error: "API key not found." });
    return;
  }
  res.json({ revoked: true });
}
