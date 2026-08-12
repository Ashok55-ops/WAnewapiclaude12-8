// ============================================================================
// Media Controller
//
// Standalone media management, decoupled from any specific send — a
// merchant (or their CRM backend) uploads once, gets a `mediaId` back, and
// can reference that id from send-image/send-video/send-document instead of
// re-uploading or needing a pre-hosted URL every time.
//
// GET /:id is authenticated (unlike the older /public/uploads static files)
// — it checks the requester's merchantId owns the file before streaming it.
// Since an <img>/<video> HTML tag can't send a custom Authorization header,
// this endpoint also accepts the same JWT/API-key via a `?access_token=`
// query param as a fallback — same credential, same trust level, just a
// different transport for browser-rendered contexts.
// ============================================================================

import { Request, Response } from "express";
import fs from "fs";
import { withMerchantContext } from "../config/tenant-context";

// ----------------------------------------------------------------------------
// POST /api/v1/media/upload
// ----------------------------------------------------------------------------
export async function uploadMedia(req: Request, res: Response): Promise<void> {
  if (!req.file) {
    res.status(400).json({ error: "No file uploaded. Attach it under the 'file' field." });
    return;
  }
  const merchantId = req.auth!.merchantId;

  const record = await withMerchantContext(merchantId, (tx) =>
    tx.media.create({
      data: {
        merchantId,
        filename: req.file!.originalname,
        mimetype: req.file!.mimetype,
        sizeBytes: req.file!.size,
        storagePath: req.file!.path,
      },
    })
  );

  res.status(201).json({
    id: record.id,
    filename: record.filename,
    mimetype: record.mimetype,
    sizeBytes: record.sizeBytes,
    url: `${req.protocol}://${req.get("host")}/api/v1/media/${record.id}`,
  });
}

// ----------------------------------------------------------------------------
// GET /api/v1/media/:id
// ----------------------------------------------------------------------------
export async function getMedia(req: Request, res: Response): Promise<void> {
  const merchantId = req.auth!.merchantId;
  const { id } = req.params;

  const record = await withMerchantContext(merchantId, (tx) =>
    tx.media.findFirst({ where: { id, merchantId } })
  );

  if (!record || !fs.existsSync(record.storagePath)) {
    res.status(404).json({ error: "Media not found." });
    return;
  }

  res.setHeader("Content-Type", record.mimetype);
  res.setHeader("Content-Disposition", `inline; filename="${record.filename}"`);
  fs.createReadStream(record.storagePath).pipe(res);
}

// ----------------------------------------------------------------------------
// DELETE /api/v1/media/:id
// ----------------------------------------------------------------------------
export async function deleteMedia(req: Request, res: Response): Promise<void> {
  const merchantId = req.auth!.merchantId;
  const { id } = req.params;

  const record = await withMerchantContext(merchantId, (tx) => tx.media.findFirst({ where: { id, merchantId } }));
  if (!record) {
    res.status(404).json({ error: "Media not found." });
    return;
  }

  await withMerchantContext(merchantId, (tx) => tx.media.delete({ where: { id } }));
  fs.promises.unlink(record.storagePath).catch(() => void 0); // ok if already gone

  res.json({ deleted: true });
}

/** Internal helper — used by send-image/send-video/send-document to resolve
 *  a mediaId into a local file path + mimetype, without going through HTTP. */
export async function resolveMediaForSend(
  merchantId: string,
  mediaId: string
): Promise<{ path: string; mimetype: string; filename: string } | null> {
  const record = await withMerchantContext(merchantId, (tx) =>
    tx.media.findFirst({ where: { id: mediaId, merchantId } })
  );
  if (!record || !fs.existsSync(record.storagePath)) return null;
  return { path: record.storagePath, mimetype: record.mimetype, filename: record.filename };
}
