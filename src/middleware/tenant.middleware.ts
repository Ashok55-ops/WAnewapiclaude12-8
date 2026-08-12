// ============================================================================
// Multi-Tenant Isolation Middleware
//
// This is the single most important file in the project. Its job is to make
// cross-merchant data leaks structurally hard, not just "usually prevented
// by remembering to add a WHERE clause."
//
// TWO layers of defense, both active:
//  1. App-layer scoping: every query below has merchantId injected into its
//     where/data clause automatically — controllers never see the raw clause.
//  2. DB-layer RLS (prisma/rls.sql): each scoped call runs inside a Prisma
//     interactive transaction that first runs
//       SELECT set_config('app.current_merchant_id', $1, true)
//     on that same connection, then the actual query. Postgres' Row-Level
//     Security policies then enforce merchantId matching at the database
//     itself — so even a bug in layer 1 (e.g. a forgotten merchantId in a
//     future controller) cannot leak another tenant's rows, because the DB
//     silently filters them out regardless of what the app queried for.
//
// Why a transaction and not a plain $executeRaw before the query: Prisma
// uses a connection pool, so a bare `set_config` call before a query gives
// no guarantee the next query reuses the same physical connection. Wrapping
// both statements in one `$transaction(async (tx) => {...})` pins them to
// the same connection for the life of that transaction.
// ============================================================================

import { Request, Response, NextFunction } from "express";
import { withMerchantContext } from "../config/tenant-context";

export interface ScopedDb {
  contact: {
    findMany: (args?: any) => Promise<any>;
    findFirst: (args?: any) => Promise<any>;
    create: (args: any) => Promise<any>;
    update: (args: any) => Promise<any>;
  };
  message: {
    findMany: (args?: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  };
  waSession: {
    findUnique: () => Promise<any>;
    upsert: (args: any) => Promise<any>;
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
 * forget it because they never see the raw `where` clause — AND wraps every
 * call so the DB's own RLS policies are the backstop.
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
        withMerchantContext(merchantId, (tx) =>
          tx.contact.findMany({ ...args, where: { ...(args.where ?? {}), merchantId } })
        ),
      findFirst: (args = {}) =>
        withMerchantContext(merchantId, (tx) =>
          tx.contact.findFirst({ ...args, where: { ...(args.where ?? {}), merchantId } })
        ),
      create: (args) =>
        withMerchantContext(merchantId, (tx) =>
          tx.contact.create({ ...args, data: { ...args.data, merchantId } })
        ),
      update: (args) =>
        // Scoping an update requires findFirst-then-update in the caller,
        // OR pass a where that already includes id — we still stamp merchantId
        // so a mismatched id/merchant combo throws (record not found) instead
        // of silently updating another tenant's row.
        withMerchantContext(merchantId, (tx) =>
          tx.contact.update({ ...args, where: { ...args.where, merchantId } })
        ),
    },
    message: {
      findMany: (args = {}) =>
        withMerchantContext(merchantId, (tx) =>
          tx.message.findMany({ ...args, where: { ...(args.where ?? {}), merchantId } })
        ),
      create: (args) =>
        withMerchantContext(merchantId, (tx) =>
          tx.message.create({ ...args, data: { ...args.data, merchantId } })
        ),
    },
    waSession: {
      findUnique: () =>
        withMerchantContext(merchantId, (tx) => tx.waSession.findUnique({ where: { merchantId } })),
      upsert: (args) =>
        withMerchantContext(merchantId, (tx) => tx.waSession.upsert({ ...args, where: { merchantId } })),
    },
  };

  next();
}
