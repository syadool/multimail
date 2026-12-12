export interface Env {
  DB: D1Database;
  APP_VERSION: string;
  ANTHROPIC_API_KEY?: string;
  JWT_SECRET?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
}

export type AppBindings = { Bindings: Env };
