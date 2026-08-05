import { Router } from "express";
import { authMiddleware, requireRole } from "../middleware/auth.middleware";
import { tenantScopeMiddleware } from "../middleware/tenant.middleware";
import {
  getQr,
  getStatus,
  sendText,
  sendInvoice,
  getChats,
  getChatMessages,
  logout,
} from "../controllers/whatsapp.controller";

const router = Router();

// Every route below requires a valid JWT AND gets an auto-scoped `req.db`.
router.use(authMiddleware);
router.use(tenantScopeMiddleware);

router.get("/qr", getQr);
router.get("/status", getStatus);
router.post("/send-text", sendText);
router.post("/send-invoice", sendInvoice);
router.get("/chats", getChats);
router.get("/chats/:contactId/messages", getChatMessages);

// Logout is destructive (wipes session) — restrict to admins.
router.delete("/logout", requireRole("MERCHANT_ADMIN"), logout);

export default router;
