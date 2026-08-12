// ============================================================================
// Merchant Settings Controller
//
// Per-merchant overrides for the anti-ban pacing defaults in src/config/env.ts.
// Every field is optional/nullable — omit a field (or pass null) to fall
// back to the platform-wide default. Restricted to MERCHANT_ADMIN since
// loosening these directly affects ban risk for that merchant's number.
// ============================================================================

import { Request, Response } from "express";
import { z } from "zod";
import { withMerchantContext } from "../config/tenant-context";
import { env } from "../config/env";

const settingsSchema = z.object({
  transactionalDelayMinMs: z.number().int().min(500).max(60000).nullable().optional(),
  transactionalDelayMaxMs: z.number().int().min(500).max(60000).nullable().optional(),
  promotionalDelayMinMs: z.number().int().min(1000).max(120000).nullable().optional(),
  promotionalDelayMaxMs: z.number().int().min(1000).max(120000).nullable().optional(),
  promotionalHourlyCap: z.number().int().min(1).max(1000).nullable().optional(),
});

// ----------------------------------------------------------------------------
// GET /api/v1/whatsapp/settings
// Always returns the EFFECTIVE values (merchant override if set, else the
// platform default) plus which ones are actually overridden.
// ----------------------------------------------------------------------------
export async function getSettings(req: Request, res: Response): Promise<void> {
  const merchantId = req.auth!.merchantId;
  const settings = await withMerchantContext(merchantId, (tx) =>
    tx.merchantSettings.findUnique({ where: { merchantId } })
  );

  res.json({
    effective: {
      transactionalDelayMinMs: settings?.transactionalDelayMinMs ?? env.TRANSACTIONAL_DELAY_MIN_MS,
      transactionalDelayMaxMs: settings?.transactionalDelayMaxMs ?? env.TRANSACTIONAL_DELAY_MAX_MS,
      promotionalDelayMinMs: settings?.promotionalDelayMinMs ?? env.PROMOTIONAL_DELAY_MIN_MS,
      promotionalDelayMaxMs: settings?.promotionalDelayMaxMs ?? env.PROMOTIONAL_DELAY_MAX_MS,
      promotionalHourlyCap: settings?.promotionalHourlyCap ?? env.PROMOTIONAL_HOURLY_CAP_PER_MERCHANT,
    },
    overrides: settings ?? {},
  });
}

// ----------------------------------------------------------------------------
// PUT /api/v1/whatsapp/settings
// Partial update — only fields present in the body are changed. Pass `null`
// for a field to clear an override and fall back to the platform default.
// ----------------------------------------------------------------------------
export async function updateSettings(req: Request, res: Response): Promise<void> {
  const parsed = settingsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid payload", details: parsed.error.flatten() });
    return;
  }

  // Sanity check: if both min and max for a pair are being set, min must be <= max.
  const merged = parsed.data;
  const pairs: [keyof typeof merged, keyof typeof merged][] = [
    ["transactionalDelayMinMs", "transactionalDelayMaxMs"],
    ["promotionalDelayMinMs", "promotionalDelayMaxMs"],
  ];
  for (const [minKey, maxKey] of pairs) {
    const min = merged[minKey];
    const max = merged[maxKey];
    if (typeof min === "number" && typeof max === "number" && min > max) {
      res.status(400).json({ error: `${minKey} cannot be greater than ${maxKey}.` });
      return;
    }
  }

  const merchantId = req.auth!.merchantId;
  const updated = await withMerchantContext(merchantId, (tx) =>
    tx.merchantSettings.upsert({
      where: { merchantId },
      update: parsed.data,
      create: { merchantId, ...parsed.data },
    })
  );

  res.json({ overrides: updated });
}
