import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware";
import { createWebhook, listWebhooks, deleteWebhook } from "../controllers/webhook.controller";

const router = Router();

router.use(authMiddleware);

router.post("/", createWebhook);
router.get("/", listWebhooks);
router.delete("/:id", deleteWebhook);

export default router;
