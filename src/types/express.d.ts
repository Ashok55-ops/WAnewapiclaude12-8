// Augments Express's Request type so `req.auth` is available and typed
// everywhere after the JWT middleware runs. This is what every downstream
// handler and the tenant-isolation middleware relies on.

import { Role } from "@prisma/client";

export interface AuthClaims {
  merchantId: string;
  role: Role;
  via: "jwt" | "apiKey";
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthClaims;
    }
  }
}

export {};
