# AppointOps WhatsApp Gateway

Self-hosted, multi-tenant WhatsApp automation API for the AppointOps CRM, built on Baileys.

⚠️ **Before you deploy this for real merchants:** Baileys is an unofficial WhatsApp Web client, not Meta's sanctioned Business API. Numbers can be banned by WhatsApp at their own discretion — this is a real risk, especially for the PROMOTIONAL message tier. Tell your merchants this plainly before they connect their business number.

---

## 0. Prerequisites (aapke system me already hai)

- Node.js LTS 24 ✅
- Docker Desktop ✅
- Git Bash ✅
- Postman ✅

Extra check karo Git Bash me:

```bash
node -v
docker -v
git --version
```

---

## 1. Project folder Git Bash me kholo aur repo init karo

```bash
cd ~/Desktop        # ya jahan bhi aap project rakhna chahte ho
mkdir appointops-whatsapp
cd appointops-whatsapp
git init
```

Ab is chat se saari files ko is folder me copy karo (main niche saari files de raha hu — same structure banao):

```
appointops-whatsapp/
├── prisma/
│   ├── schema.prisma
│   └── rls.sql
├── src/
│   ├── config/
│   │   ├── env.ts
│   │   └── prisma.ts
│   ├── controllers/
│   │   └── whatsapp.controller.ts
│   ├── middleware/
│   │   ├── auth.middleware.ts
│   │   └── tenant.middleware.ts
│   ├── routes/
│   │   ├── whatsapp.routes.ts
│   │   └── health.routes.ts
│   ├── services/
│   │   ├── baileys/session-manager.ts
│   │   ├── queue/message-queue.ts
│   │   └── crypto/encryption.ts
│   ├── types/express.d.ts
│   ├── utils/template.ts
│   └── server.ts
├── docker-compose.yml
├── Dockerfile
├── package.json
├── tsconfig.json
├── .env.example
└── .gitignore
```

(Main is conversation ke end me pura zip bhi de raha hu — download karke seedha extract kar sakte ho, manually copy karne ki zaroorat nahi.)

---

## 2. Dependencies install karo

```bash
npm install
```

Isme Express, Baileys, BullMQ, Prisma, JWT, Zod — sab install ho jayega.

---

## 3. Postgres + Redis start karo (Docker se)

```bash
docker compose up -d postgres redis
docker ps
```

Dono containers `healthy` dikhne chahiye (`docker ps` me STATUS column check karo).

---

## 4. Environment variables set karo

```bash
cp .env.example .env
```

Ab do secrets generate karo aur `.env` me paste karo:

```bash
# JWT_SECRET ke liye:
node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"

# SESSION_ENCRYPTION_KEY ke liye (yeh MUST 32 bytes ho — is exact command se karo):
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

`.env` file kholo (VS Code se: `code .env`) aur `JWT_SECRET=""` aur `SESSION_ENCRYPTION_KEY=""` me yeh values paste karo.

---

## 5. Database schema migrate karo

```bash
npx prisma generate
npx prisma migrate dev --name init
```

Yeh Postgres me saari tables bana dega: `merchants`, `wa_sessions`, `contacts`, `messages`, `logs`.

Verify karne ke liye (optional GUI):

```bash
npx prisma studio
```

---

## 6. Ek test merchant banao (JWT test karne ke liye)

Abhi login endpoint nahi bana — pehle ek merchant seed karo aur token khud generate karo. Git Bash me:

```bash
node -e "
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
prisma.merchant.create({
  data: { name: 'Test Merchant', email: 'test@appointops.dev', role: 'MERCHANT_ADMIN' }
}).then(m => { console.log('Merchant created:', m.id); process.exit(0); });
"
```

Merchant ID console me print hoga — copy kar lo.

Ab uss merchantId ke liye JWT token banao:

```bash
node -e "
require('dotenv').config();
const jwt = require('jsonwebtoken');
const token = jwt.sign(
  { merchantId: 'PASTE_MERCHANT_ID_HERE', role: 'MERCHANT_ADMIN' },
  process.env.JWT_SECRET,
  { expiresIn: '7d' }
);
console.log(token);
"
```

Yeh token Postman me `Authorization: Bearer <token>` header me use karoge.

---

## 7. Server start karo

```bash
npm run dev
```

Terminal me yeh dikhna chahiye:

```
[AppointOps WA Gateway] listening on port 4000 (development)
[AppointOps WA Gateway] restored previously-connected sessions
```

---

## 8. Postman se test karo

**Health check (no auth needed):**
```
GET http://localhost:4000/api/v1/whatsapp/health
```

**QR code lo (JWT required):**
```
GET http://localhost:4000/api/v1/whatsapp/qr
Header: Authorization: Bearer <your-token>
```
Response me `qr` field milega — ek base64 data URL. Ise browser me naye tab me paste karo (`data:image/png;base64,...`) to dekh sakte ho, ya CRM frontend me `<img src="...">` me daal do. Apne phone se WhatsApp > Linked Devices > Link a Device se scan karo.

**Status check:**
```
GET http://localhost:4000/api/v1/whatsapp/status
Header: Authorization: Bearer <your-token>
```
`CONNECTED` dikhna chahiye scan karne ke baad.

**Text message bhejo:**
```
POST http://localhost:4000/api/v1/whatsapp/send-text
Header: Authorization: Bearer <your-token>
Body (JSON):
{
  "waJid": "919999999999@s.whatsapp.net",
  "template": "Hi {{client_name}}, your appointment is on {{appointment_date}}.",
  "variables": { "client_name": "Rahul", "appointment_date": "10 Aug, 4 PM" },
  "tier": "TRANSACTIONAL"
}
```

**Invoice bhejo:**
```
POST http://localhost:4000/api/v1/whatsapp/send-invoice
Body (JSON):
{
  "waJid": "919999999999@s.whatsapp.net",
  "fileUrl": "https://example.com/invoice123.pdf",
  "caption": "Your invoice for {{appointment_date}}",
  "variables": { "appointment_date": "10 Aug" }
}
```

**Chats dekho:**
```
GET http://localhost:4000/api/v1/whatsapp/chats
```

**Logout:**
```
DELETE http://localhost:4000/api/v1/whatsapp/logout
```

---

## 9. Git commit karo

```bash
git add .
git commit -m "Initial commit: multi-tenant WhatsApp gateway (Baileys + BullMQ + Prisma)"
```

GitHub par push karne ke liye (private repo banao — is repo me production secrets/session data kabhi commit mat karo):

```bash
git remote add origin https://github.com/<your-username>/appointops-whatsapp.git
git branch -M main
git push -u origin main
```

---

## What's built vs what's still a stub

**Fully implemented:**
- Multi-tenant Prisma schema + Postgres RLS policy file (defense-in-depth)
- JWT auth middleware + role guard
- Tenant-scoping middleware (auto-injects `merchantId` into every query)
- Baileys session manager: QR generation, connection-state machine, exponential-backoff reconnect, AES-256-GCM encrypted session persistence in Postgres
- BullMQ send queue: jittered delays, separate TRANSACTIONAL/PROMOTIONAL tiers, hourly promotional cap, opt-in enforcement
- All 6 REST endpoints from your spec + `/health`
- `{{variable}}` template rendering

**You still need to add, before production:**
1. **Real login/auth flow** — right now merchant JWTs are minted manually via the Node one-liner in step 6. You need a proper `/auth/login` (email+password or SSO) that calls `signMerchantToken()`.
2. **WebSocket push for QR + inbound messages** — the REST `/qr` endpoint polls with an 8s wait; for a real dashboard you want `sessionEvents.on('qr', ...)` and `sessionEvents.on('message', ...)` piped over Socket.IO to the merchant's browser session.
3. **RLS wiring** — `prisma/rls.sql` is written but not yet called from the middleware (needs a `SET app.current_merchant_id` per request if you want DB-enforced isolation, not just app-layer).
4. **File upload endpoint** for invoices instead of requiring a pre-hosted `fileUrl`.
5. **Rate-limit on the API itself** (e.g. `express-rate-limit`) — the BullMQ queue throttles WhatsApp *sends*, but nothing yet throttles how fast a merchant can hit your REST API.

Want me to build any of these five next — I'd suggest starting with the login flow and the WebSocket layer since your dashboard can't really function without them.
