// ============================================================================
// File upload middleware (multer) — for invoices/receipts/media that merchants
// attach to messages. Files are saved under public/uploads/<merchantId>/ and
// served statically, so the returned URL can be passed straight into
// /send-invoice's `fileUrl` field.
// ============================================================================

import multer from "multer";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { Request } from "express";

const UPLOAD_ROOT = path.join(__dirname, "..", "..", "public", "uploads");

const ALLOWED_MIME = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
]);

const storage = multer.diskStorage({
  destination: (req: Request, _file, cb) => {
    const merchantId = req.auth?.merchantId ?? "unknown";
    const dir = path.join(UPLOAD_ROOT, merchantId);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (_req, file, cb) => {
    // Never trust the original filename directly (path traversal / collision
    // risk) — keep only a safe extension, generate a random name for the rest.
    const ext = path.extname(file.originalname).toLowerCase();
    const safeName = `${crypto.randomUUID()}${ext}`;
    cb(null, safeName);
  },
});

export const uploadMiddleware = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB cap
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIME.has(file.mimetype)) {
      cb(new Error("Unsupported file type. Allowed: PDF, PNG, JPEG, WEBP."));
      return;
    }
    cb(null, true);
  },
}).single("file"); // form field name must be "file"
