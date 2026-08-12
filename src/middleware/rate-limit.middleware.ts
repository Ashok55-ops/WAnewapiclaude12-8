// ============================================================================
// API-level rate limiting (protects the REST API itself from abuse).
//
// This is separate from and in addition to the BullMQ send-queue throttling
// (message-queue.ts) — that layer paces actual outbound WhatsApp traffic to
// avoid bans; this layer stops someone from hammering your HTTP endpoints
// with requests in the first place (e.g. credential stuffing on /login, or
// a broken CRM integration retry-looping /send-text).
// ============================================================================

import rateLimit from "express-rate-limit";

// General API traffic — generous, just a backstop against runaway clients.
export const generalApiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests. Please slow down and try again shortly." },
});

// Send endpoints — tighter, since each hit can enqueue a real WhatsApp send.
// This does NOT replace the queue's own anti-ban pacing; it just stops the
// API from accepting an unreasonable burst of send requests in the first place.
export const sendEndpointLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Send rate limit exceeded. Please wait a moment before sending more messages." },
});

// Auth endpoints — strict, keyed by IP, targets brute-force / credential stuffing.
export const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many attempts. Please try again in a few minutes." },
});
