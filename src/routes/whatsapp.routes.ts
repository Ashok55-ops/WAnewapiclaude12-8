import { Router } from "express";
import { authMiddleware, requireRole } from "../middleware/auth.middleware";
import { tenantScopeMiddleware } from "../middleware/tenant.middleware";
import { uploadMiddleware } from "../middleware/upload.middleware";
import { sendEndpointLimiter } from "../middleware/rate-limit.middleware";
import {
  getQr,
  getStatus,
  reconnect,
  sendText,
  sendInvoice,
  sendInvoiceUpload,
  sendImage,
  sendVideo,
  sendDocument,
  getChats,
  getChatMessages,
  logout,
} from "../controllers/whatsapp.controller";
import {
  sendVoice,
  sendLocation,
  sendContact,
  markChatAsRead,
  resendMessage,
  getStatistics,
} from "../controllers/whatsapp-extra.controller";
import { getSettings, updateSettings } from "../controllers/settings.controller";

const router = Router();

// Every route below requires a valid JWT AND gets an auto-scoped `req.db`.
router.use(authMiddleware);
router.use(tenantScopeMiddleware);

router.get("/qr", getQr);
router.get("/status", getStatus);
router.post("/reconnect", reconnect);

// Send endpoints get the tighter per-minute limiter — each hit can enqueue
// a real WhatsApp send (on top of the queue's own anti-ban pacing).
router.post("/send-text", sendEndpointLimiter, sendText);
router.post("/send-invoice", sendEndpointLimiter, sendInvoice);
router.post("/send-invoice-upload", sendEndpointLimiter, uploadMiddleware, sendInvoiceUpload);
router.post("/send-image", sendEndpointLimiter, sendImage);
router.post("/send-video", sendEndpointLimiter, sendVideo);
router.post("/send-document", sendEndpointLimiter, sendDocument);
router.post("/send-voice", sendEndpointLimiter, sendVoice);
router.post("/send-location", sendEndpointLimiter, sendLocation);
router.post("/send-contact", sendEndpointLimiter, sendContact);

router.get("/chats", getChats);
router.get("/chats/:contactId/messages", getChatMessages);
router.post("/chats/:contactId/read", markChatAsRead);

router.post("/messages/:id/resend", sendEndpointLimiter, resendMessage);

router.get("/statistics", getStatistics);

router.get("/settings", getSettings);
router.put("/settings", requireRole("MERCHANT_ADMIN"), updateSettings);

// Logout is destructive (wipes session) — restrict to admins.
router.delete("/logout", requireRole("MERCHANT_ADMIN"), logout);

export default router;
