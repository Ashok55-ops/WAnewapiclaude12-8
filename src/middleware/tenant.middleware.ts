// ============================================================================
// Multi-Tenant Isolation Middleware
//
// This is the single most important file in the project. Its job is to make
// cross-merchant data leaks structurally hard, not just "usually prevented
// by remembering to add a WHERE clause."
//
// Strategy used here: a scoped Prisma wrapper. Instead of trusting every
// controller to remember `.findMany({ where: { merchantId } })`, we attach
// `req.db` — a pre-scoped client where merchantId is injected automatically
// for the models that need it. Controllers use req.db instead of the raw
// prisma import for anything merchant-scoped.
//
// This does NOT replace Postgres Row-Level Security — in production, also
// enable RLS policies (see prisma/rls.sql) as defense-in-depth. Middleware
// can have bugs; RLS is enforced by the database itself even if application
// code is wrong.
// ============================================================================

import { Request, Response, NextFunction } from "express";
import { prisma } from "../config/prisma";

export interface ScopedDb {
  contact: {
    findMany: (args?: any) => ReturnType<typeof prisma.contact.findMany>;
    findFirst: (args?: any) => ReturnType<typeof prisma.contact.findFirst>;
    create: (args: any) => ReturnType<typeof prisma.contact.create>;
    update: (args: any) => ReturnType<typeof prisma.contact.update>;
  };
  message: {
    findMany: (args?: any) => ReturnType<typeof prisma.message.findMany>;
    create: (args: any) => ReturnType<typeof prisma.message.create>;
  };
  waSession: {
    findUnique: () => ReturnType<typeof prisma.waSession.findUnique>;
    upsert: (args: Omit<Parameters<typeof prisma.waSession.upsert>[0], "where">) => ReturnType<typeof prisma.waSession.upsert>;
  };
}

declare global {
  namespace Express {
    interface Request {
      db?: ScopedDb;
    }
  }
}

/**
 * Must run AFTER authMiddleware (needs req.auth.merchantId).
 * Injects merchantId into every query automatically — controllers cannot
 * forget it because they never see the raw `where` clause.
 */
export function tenantScopeMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (!req.auth?.merchantId) {
    res.status(401).json({ error: "Unauthenticated — no merchant context." });
    return;
  }

  const merchantId = req.auth.merchantId;

  req.db = {
    contact: {
      findMany: (args = {}) =>
        prisma.contact.findMany({
          ...args,
          where: { ...(args.where ?? {}), merchantId },
        }),
      findFirst: (args = {}) =>
        prisma.contact.findFirst({
          ...args,
          where: { ...(args.where ?? {}), merchantId },
        }),
      create: (args) =>
        prisma.contact.create({
          ...args,
          data: { ...args.data, merchantId },
        }),
      update: (args) =>
        // Scoping an update requires findFirst-then-update in the caller,
        // OR pass a where that already includes id — we still stamp merchantId
        // so a mismatched id/merchant combo throws (record not found) instead
        // of silently updating another tenant's row.
        prisma.contact.update({
          ...args,
          where: { ...args.where, merchantId } as any,
        }),
    },
    message: {
      findMany: (args = {}) =>
        prisma.message.findMany({
          ...args,
          where: { ...(args.where ?? {}), merchantId },
        }),
      create: (args) =>
        prisma.message.create({
          ...args,
          data: { ...args.data, merchantId },
        }),
    },
    waSession: {
      findUnique: () => prisma.waSession.findUnique({ where: { merchantId } }),
      upsert: (args) =>
        prisma.waSession.upsert({
          ...args,
          where: { merchantId },
        } as any),
    },
  };

  next();
}
