import path from "node:path";
import { defineWorkersConfig, readD1Migrations } from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig(async () => {
  const migrations = await readD1Migrations(path.join(__dirname, "migrations"));
  return {
    test: {
      include: ["test/**/*.test.ts"],
      setupFiles: ["./test/apply-migrations.ts"],
      poolOptions: {
        workers: {
          singleWorker: true,
          wrangler: { configPath: "./wrangler.toml" },
          miniflare: {
            bindings: {
              TEST_MIGRATIONS: migrations,
              JWT_SECRET: "test-secret-test-secret-test-secret-0123",
              // 32 zero-ish bytes, base64 — test only.
              SYNC_KEK: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
              STRIPE_WEBHOOK_SECRET: "whsec_test_secret",
              STRIPE_PRICE_MONTHLY: "price_month",
              STRIPE_PRICE_YEARLY: "price_year",
            },
          },
        },
      },
    },
  };
});
