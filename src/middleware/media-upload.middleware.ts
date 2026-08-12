// ============================================================================
// Private file upload middleware (multer) for the standalone Media API.
// Unlike upload.middleware.ts (which writes to /public/uploads — openly
// reachable by anyone with the URL), this writes to MEDIA_STORAGE_DIR,
// which is NOT served statically. Files are only reachable through the
// authenticated GET /api/v1/media/:id endpoint.
// ============================================================================

import multer from "multer";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { Request } from "express";
import { env } from "../config/env";

const ALLOWED_MIME = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
  "video/mp4",
  "video/3gpp",
  "audio/ogg",
  "audio/mpeg",
  "audio/mp4",
  "audio/aac",
  "audio/wav",
]);

const storage = multer.diskStorage({
  destination: (req: Request, _file, cb) => {
    const merchantId = req.auth?.merchantId ?? "unknown";
    const dir = path.join(env.MEDIA_STORAGE_DIR, merchantId);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${crypto.randomUUID()}${ext}`);
  },
});

export const mediaUploadMiddleware = multer({
  storage,
  limits: { fileSize: 25 * 1024 * 1024 }, // 25MB cap — a bit higher than invoice uploads to allow short videos
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIME.has(file.mimetype)) {
      cb(new Error("Unsupported file type. Allowed: PDF, PNG, JPEG, WEBP, MP4, 3GPP."));
      return;
    }
    cb(null, true);
  },
}).single("file");
