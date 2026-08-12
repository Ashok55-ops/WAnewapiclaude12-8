import { Router } from "express";
import { authMiddleware, requireRole, requireJwtAuth } from "../middleware/auth.middleware";
import { createApiKey, listApiKeys, revokeApiKey } from "../controllers/api-key.controller";

const router = Router();

router.use(authMiddleware);

// Minting a new key is a sensitive admin action — require a real logged-in
// session (JWT), not another API key, so a leaked key can't mint more keys.
router.post("/", requireJwtAuth, requireRole("MERCHANT_ADMIN"), createApiKey);

router.get("/", listApiKeys);
router.delete("/:id", revokeApiKey);

export default router;
