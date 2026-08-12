-- ============================================================================
-- Row-Level Security policies — defense in depth.
--
-- Application middleware (tenant.middleware.ts) scopes queries by merchantId,
-- but that only protects you if every code path uses it correctly. RLS makes
-- cross-tenant reads impossible at the database layer even if application
-- code has a bug, so a single missed WHERE clause can't leak another
-- merchant's chats.
--
-- NOTE: merchantId columns are Postgres `text`, not the native `uuid` type —
-- Prisma's `String @id @default(uuid())` generates a text column (it would
-- only be native uuid with an explicit `@db.Uuid`). So this compares
-- text = text, no cast needed. (An earlier version of this file incorrectly
-- cast to ::uuid and failed with "operator does not exist: text = uuid".)
--
-- Run this after `prisma migrate dev`. The app sets app.current_merchant_id
-- via src/config/tenant-context.ts (withMerchantContext) before every scoped
-- query — already wired into tenant.middleware.ts, session-manager.ts, and
-- message-queue.ts.
-- ============================================================================

ALTER TABLE contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE media ENABLE ROW LEVEL SECURITY;
ALTER TABLE merchant_settings ENABLE ROW LEVEL SECURITY;

-- NOTE: api_keys AND refresh_tokens deliberately do NOT get RLS, for the
-- same reason the `merchants` table doesn't: both are looked up BY THEIR
-- HASH to discover which merchant they belong to — that lookup IS how the
-- merchantId becomes known, so it can't be pre-scoped to a merchant that
-- isn't known yet. app-layer merchantId filtering is the actual boundary
-- for any listing; the hash itself (unique, high-entropy) is the boundary
-- for the auth/refresh lookup.

CREATE POLICY tenant_isolation_contacts ON contacts
  USING ("merchantId" = current_setting('app.current_merchant_id', true));

CREATE POLICY tenant_isolation_messages ON messages
  USING ("merchantId" = current_setting('app.current_merchant_id', true));

CREATE POLICY tenant_isolation_wa_sessions ON wa_sessions
  USING ("merchantId" = current_setting('app.current_merchant_id', true));

CREATE POLICY tenant_isolation_logs ON logs
  USING ("merchantId" = current_setting('app.current_merchant_id', true));

CREATE POLICY tenant_isolation_webhook_subscriptions ON webhook_subscriptions
  USING ("merchantId" = current_setting('app.current_merchant_id', true));

CREATE POLICY tenant_isolation_media ON media
  USING ("merchantId" = current_setting('app.current_merchant_id', true));

CREATE POLICY tenant_isolation_merchant_settings ON merchant_settings
  USING ("merchantId" = current_setting('app.current_merchant_id', true));

-- Usage per-request (inside a transaction), before any scoped query:
--   SELECT set_config('app.current_merchant_id', $1, true);
