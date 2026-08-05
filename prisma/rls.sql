-- ============================================================================
-- Row-Level Security policies — defense in depth.
--
-- Application middleware (tenant.middleware.ts) scopes queries by merchantId,
-- but that only protects you if every code path uses it correctly. RLS makes
-- cross-tenant reads impossible at the database layer even if application
-- code has a bug, so a single missed WHERE clause can't leak another
-- merchant's chats.
--
-- Run this after `prisma migrate deploy`. Requires the app's DB role to SET
-- app.current_merchant_id at the start of each request/transaction — wire
-- this into tenant.middleware.ts via prisma.$executeRaw before scoped queries
-- if you adopt RLS in production.
-- ============================================================================

ALTER TABLE contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE logs ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_contacts ON contacts
  USING ("merchantId" = current_setting('app.current_merchant_id', true)::uuid);

CREATE POLICY tenant_isolation_messages ON messages
  USING ("merchantId" = current_setting('app.current_merchant_id', true)::uuid);

CREATE POLICY tenant_isolation_wa_sessions ON wa_sessions
  USING ("merchantId" = current_setting('app.current_merchant_id', true)::uuid);

CREATE POLICY tenant_isolation_logs ON logs
  USING ("merchantId" = current_setting('app.current_merchant_id', true)::uuid);

-- Usage per-request (inside a transaction), before any scoped query:
--   SELECT set_config('app.current_merchant_id', $1, true);
