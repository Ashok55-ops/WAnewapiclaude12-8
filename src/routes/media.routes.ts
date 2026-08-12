import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware";
import { tenantScopeMiddleware } from "../middleware/tenant.middleware";
import { mediaUploadMiddleware } from "../middleware/media-upload.middleware";
import { uploadMedia, getMedia, deleteMedia } from "../controllers/media.controller";

const router = Router();

router.use(authMiddleware);
router.use(tenantScopeMiddleware);

router.post("/upload", mediaUploadMiddleware, uploadMedia);
router.get("/:id", getMedia);
router.delete("/:id", deleteMedia);

export default router;
