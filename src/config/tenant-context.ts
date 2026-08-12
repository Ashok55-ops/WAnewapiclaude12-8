// ============================================================================
// Shared RLS tenant-context helper.
//
// Anything that writes to a merchant-scoped table (contacts, messages,
// wa_sessions, logs) — whether from an HTTP request or a background service
// like the Baileys session manager or the BullMQ worker — must run inside
// this wrapper once RLS is enabled (prisma/rls.sql), or Postgres will
// silently filter/reject the write because app.current_merchant_id is unset.
//
// Used by:
//   - src/middleware/tenant.middleware.ts (HTTP requests)
//   - src/services/baileys/session-manager.ts (connection lifecycle writes)
//   - src/services/queue/message-queue.ts (send worker writes)
// ============================================================================

import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";

/**
 * Runs `fn` inside a transaction pinned to one Postgres connection, with
 * `app.current_merchant_id` already set on it for that transaction's
 * lifetime. RLS policies read this to scope every query to one tenant.
 */
export async function withMerchantContext<T>(
  merchantId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.current_merchant_id', ${merchantId}, true)`;
    return fn(tx);
  });
}
