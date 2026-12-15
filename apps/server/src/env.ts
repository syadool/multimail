import type { AiModel } from "./claude";
import type { Passkeys } from "./webauthn";
import type { Billing } from "./stripe";

export interface Env {
  DB: D1Database;
  APP_VERSION: string;
  /** WebAuthn relying party id (the sign-in page's host), e.g. `localhost` in dev. */
  RP_ID: string;
  /** Origin of the sign-in page, e.g. `http://localhost:8787` in dev. */
  RP_ORIGIN: string;
  ANTHROPIC_API_KEY?: string;
  /** AI calls per UTC day. */
  AI_DAILY_LIMIT_FREE?: string;
  AI_DAILY_LIMIT_PRO?: string;
  /** HS256 key for access tokens. */
  JWT_SECRET?: string;
  /** 32-byte base64 key that wraps per-user sync data keys. */
  SYNC_KEK?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  /** Stripe price ids for Pro, billed monthly and yearly. */
  STRIPE_PRICE_MONTHLY?: string;
  STRIPE_PRICE_YEARLY?: string;
  /** Free days for a user's first subscription; 0 turns the trial off. */
  BILLING_TRIAL_DAYS?: string;
}

export interface AuthContext {
  userId: string;
  deviceId: string;
}

export type AppBindings = {
  Bindings: Env;
  Variables: {
    auth: AuthContext;
    passkeys: Passkeys;
    ai: AiModel | null;
    billing: Billing | null;
  };
};
