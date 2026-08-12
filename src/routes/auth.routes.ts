import { Router } from "express";
import { register, login, refresh, logout } from "../controllers/auth.controller";
import { authRateLimiter } from "../middleware/rate-limit.middleware";

const router = Router();

// Stricter rate limit here than the general API limiter — login/register
// endpoints are the classic brute-force / credential-stuffing target.
router.post("/register", authRateLimiter, register);
router.post("/login", authRateLimiter, login);
router.post("/refresh", authRateLimiter, refresh);
router.post("/logout", authRateLimiter, logout);

export default router;
