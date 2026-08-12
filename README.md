# AppointOps WhatsApp Gateway

Self-hosted, multi-tenant WhatsApp automation API. Built on Baileys.

⚠️ Baileys is an unofficial WhatsApp Web client, not Meta's sanctioned Business API. Numbers can be banned by WhatsApp at their own discretion. Tell your merchants this plainly.

---

## What's new in v7

- **Reactions now attach to the message they belong to** — instead of a floating "Reacted 👍" bubble, the emoji shows as a small badge on the corner of the actual message that was reacted to (matching real WhatsApp). Removing a reaction on WhatsApp clears the badge too.
- **Contact cards now show the phone number**, not just the name — extracted from the vCard's `waid=` field.
- New `message.reaction` webhook event.

### Migration required (new `reaction` column)

```bash
npx prisma generate
npx prisma migrate dev --name add_message_reaction
npm run dev
```

---

## What's new in v6 — root-cause fix for dashboard logouts + inbound gaps

**The dashboard used to force a re-login every time the access token expired (~1 day).** This is now fixed properly:
- Dashboard replaced manual token-paste with a real **login form** (email/password).
- On any `401`, the dashboard **silently exchanges the stored refresh token for a new access token** and retries — the merchant only sees a login screen again if the refresh token itself is invalid (logged out elsewhere, or truly inactive for `REFRESH_TOKEN_EXPIRES_DAYS`).
- The WebSocket connection now also re-authenticates with the latest token automatically on every reconnect attempt, instead of being stuck with whatever token existed at page load.

**Inbound message gaps closed** (previously silently dropped — confirmed via the diagnostic log): customer-sent **location pins, contact cards, voice notes, and reactions** are now captured and shown in the chat inbox.

**New endpoints:**
- `POST /api/v1/whatsapp/reconnect` — explicit soft-restart (reuses existing pairing, no QR re-scan) — also wired to a "Reconnect" button in the dashboard.
- `GET /status` now returns a `sessionId` field (the WaSession row's own id) for parity with providers that expose an explicit `instance_id`.

**Dashboard:** opening a chat thread now automatically sends a real WhatsApp read receipt (mark-as-read), matching how the API endpoint (`POST /chats/:contactId/read`, added in v5) was designed to be used.

No new migration needed for this update — just replace the files and restart:

```bash
npm run dev
```

---

## What's new in v5

- **Voice notes** — `POST /send-voice` (url or mediaId, sent as a proper WhatsApp voice-message bubble via `ptt: true`)
- **Location pins** — `POST /send-location` (latitude/longitude/name/address)
- **Contact cards** — `POST /send-contact` (sends a vCard the recipient can tap to save/message)
- **Mark chat as read** — `POST /chats/:contactId/read` (sends a real WhatsApp read receipt, not just a DB flag)
- **Resend a failed message** — `POST /messages/:id/resend` (re-enqueues using already-stored fields, no need to resubmit)
- **Usage statistics** — `GET /statistics?from=&to=` (sent/delivered/read/failed/received counts, contact count)
- **Per-merchant settings** — `GET/PUT /settings` (override the platform's anti-ban delay/cap defaults for one merchant specifically — e.g. a brand-new number that should pace itself more conservatively)

### Migration required

```bash
npx prisma generate
npx prisma migrate dev --name add_voice_location_contact_settings
cat prisma/rls.sql | docker exec -i appointops-postgres psql -U appointops -d appointops_whatsapp
npm run dev
```

### Quick test examples

```
POST /api/v1/whatsapp/send-location
{ "waJid": "919999999999@s.whatsapp.net", "latitude": 28.6139, "longitude": 77.2090, "name": "Our Shop" }

POST /api/v1/whatsapp/send-contact
{ "waJid": "919999999999@s.whatsapp.net", "contactName": "Support", "contactPhone": "+919888888888" }

POST /api/v1/whatsapp/chats/<contactId>/read

POST /api/v1/whatsapp/messages/<messageId>/resend

GET /api/v1/whatsapp/statistics

GET /api/v1/whatsapp/settings
PUT /api/v1/whatsapp/settings   { "transactionalDelayMinMs": 4000, "transactionalDelayMaxMs": 9000 }
```

**Note:** dashboard.html doesn't visually render location/contact-card messages yet (they'll show as a small placeholder) — flag if you want that built out too.

---

## What's new in v4

- **Contacts CRUD** — `POST/GET/PUT /api/v1/contacts` — manage customers directly (pre-create, look up, update opt-in status) instead of only auto-creating them via message send/receive.
- **Standalone Media API** — `POST /api/v1/media/upload`, `GET /:id`, `DELETE /:id` — upload once, get a `mediaId`, reference it from any send-* endpoint. Stored in a **private** directory (unlike the older invoice-upload flow, which writes to `/public/uploads` — openly reachable by anyone with the URL). `GET /:id` checks ownership before streaming.
- **Refresh tokens + auth logout** — `POST /api/v1/auth/refresh` and `/logout`. Register/login now return both `token` (access, short-lived) and `refreshToken` (long-lived, rotated on every use).
- **Dedicated send-image / send-video / send-document** — accept either a pre-hosted `url` or a `mediaId` from the new Media API.
- **Queue scaling fix** — different merchants now process in parallel (`SEND_WORKER_CONCURRENCY`), while a per-merchant lock guarantees one WhatsApp number's messages still always go out one at a time, jittered — this preserves anti-ban pacing while actually scaling.
- **Inbound images/documents** — customer-sent media is now downloaded and shown in the chat inbox; links in messages are clickable.

---

## Upgrade steps (from v3)

### 1. Add/overwrite these files
```
prisma/schema.prisma                    (Media, RefreshToken models; VIDEO message type)
prisma/rls.sql                          (media RLS; refresh_tokens intentionally NOT RLS'd, see comment)
src/utils/refresh-token.ts              (NEW)
src/controllers/auth.controller.ts      (updated — refresh/logout)
src/routes/auth.routes.ts               (updated)
src/controllers/media.controller.ts     (NEW)
src/middleware/media-upload.middleware.ts (NEW)
src/routes/media.routes.ts              (NEW)
src/controllers/contact.controller.ts   (NEW)
src/routes/contact.routes.ts            (NEW)
src/controllers/whatsapp.controller.ts  (updated — send-image/video/document)
src/routes/whatsapp.routes.ts           (updated)
src/services/queue/message-queue.ts     (updated — video support, local-path media)
src/middleware/auth.middleware.ts       (updated — ?access_token= query fallback)
src/config/env.ts                       (updated — new config)
src/server.ts                           (updated — mounts new routes)
public/dashboard.html                   (updated — image/link rendering)
```

### 2. Migrate + apply RLS

```bash
npx prisma generate
npx prisma migrate dev --name add_media_and_refresh_tokens
cat prisma/rls.sql | docker exec -i appointops-postgres psql -U appointops -d appointops_whatsapp
```

(The RLS script re-declares policies that already exist for `contacts`/`messages`/etc — if it errors on those specifically with "already exists", that's fine; only the new `media` policy needs to actually land.)

### 3. Restart

```bash
npm run dev
```

---

## Testing the new pieces

**Contacts:**
```
POST /api/v1/contacts        { "phone": "919999999999", "displayName": "Rahul" }
GET  /api/v1/contacts
GET  /api/v1/contacts/919999999999
PUT  /api/v1/contacts/919999999999   { "optedIn": false }
```

**Media (multipart form-data, field `file`):**
```
POST /api/v1/media/upload   -> { "id": "...", "url": ".../api/v1/media/<id>" }
GET  /api/v1/media/<id>     -> streams the file back (auth required — header or ?access_token=)
DELETE /api/v1/media/<id>
```

**Send using a mediaId instead of a URL:**
```
POST /api/v1/whatsapp/send-image
{ "waJid": "919999999999@s.whatsapp.net", "mediaId": "<id from upload>", "caption": "Here's your {{item}}", "variables": {"item":"receipt"} }
```

**Refresh tokens:**
```
POST /api/v1/auth/login       -> { token, refreshToken, merchant }
POST /api/v1/auth/refresh     { "refreshToken": "aops_rt_..." }  -> new { token, refreshToken }
POST /api/v1/auth/logout      { "refreshToken": "aops_rt_..." }  -> revokes it
```

---

## Full endpoint list (v4)

| Method | Path | Auth |
|---|---|---|
| POST | `/api/v1/auth/register` | none |
| POST | `/api/v1/auth/login` | none |
| POST | `/api/v1/auth/refresh` | none (refresh token itself is the credential) |
| POST | `/api/v1/auth/logout` | none |
| GET | `/api/v1/whatsapp/health` | none |
| GET | `/api/v1/whatsapp/qr` | JWT or API key |
| GET | `/api/v1/whatsapp/status` | JWT or API key |
| POST | `/api/v1/whatsapp/send-text` | JWT or API key |
| POST | `/api/v1/whatsapp/send-image` | JWT or API key |
| POST | `/api/v1/whatsapp/send-video` | JWT or API key |
| POST | `/api/v1/whatsapp/send-document` | JWT or API key |
| POST | `/api/v1/whatsapp/send-invoice` | JWT or API key |
| POST | `/api/v1/whatsapp/send-invoice-upload` | JWT or API key |
| GET | `/api/v1/whatsapp/chats` | JWT or API key |
| GET | `/api/v1/whatsapp/chats/:contactId/messages` | JWT or API key |
| DELETE | `/api/v1/whatsapp/logout` | JWT or API key, MERCHANT_ADMIN |
| POST/GET | `/api/v1/contacts` | JWT or API key |
| GET/PUT | `/api/v1/contacts/:phone` | JWT or API key |
| POST | `/api/v1/media/upload` | JWT or API key |
| GET/DELETE | `/api/v1/media/:id` | JWT or API key (or `?access_token=`) |
| POST | `/api/v1/api-keys` | JWT only, MERCHANT_ADMIN |
| GET/DELETE | `/api/v1/api-keys` | JWT or API key |
| POST/GET/DELETE | `/api/v1/webhooks` | JWT or API key |

---

## Git commit

```bash
git add .
git commit -m "v4: contacts CRUD, media API, refresh tokens, send-image/video/document, queue scaling"
```

---

## Known inconsistency (be aware, not urgent)

Invoice uploads (`/send-invoice-upload`) still write to `/public/uploads/<merchantId>/` — openly reachable by anyone with the URL, no auth check. The new Media API (`/api/v1/media/*`) is the more secure pattern (private storage, ownership-checked access). Not unified yet to avoid touching a working path under this pass — worth migrating invoice uploads onto the Media API later if you want consistent access control everywhere.

## What's still genuinely missing

- Interactive buttons/list messages — deliberately not built; unreliable on unofficial WhatsApp clients like Baileys, flag if you want it anyway.
- Booking calendar — this is a CRM-side feature, not something a WhatsApp gateway itself should own.
- Contacts/Media/Webhooks management screens in the dashboard — still REST-only, no UI yet.
- Horizontal scaling beyond one process (Redis-backed Socket.IO adapter, distributed session state) — fine for one server today.
