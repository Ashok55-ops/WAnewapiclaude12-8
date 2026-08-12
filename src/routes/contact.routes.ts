import { Router } from "express";
import { authMiddleware } from "../middleware/auth.middleware";
import { createContact, listContacts, getContact, updateContact } from "../controllers/contact.controller";

const router = Router();

router.use(authMiddleware);

router.post("/", createContact);
router.get("/", listContacts);
router.get("/:phone", getContact);
router.put("/:phone", updateContact);

export default router;
