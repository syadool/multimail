import { z } from "zod";

export const HealthResponse = z.object({
  status: z.literal("ok"),
  version: z.string(),
});
export type HealthResponse = z.infer<typeof HealthResponse>;

/** Error envelope returned by every server endpoint. */
export const ApiError = z.object({
  error: z.object({
    code: z.enum([
      "bad_request",
      "not_found",
      "conflict",
      "payload_too_large",
      "unauthorized",
      "quota_exceeded",
      "ai_refused",
      "billing_unavailable",
      "not_implemented",
      "upstream_error",
      "internal",
    ]),
    message: z.string(),
  }),
});
export type ApiError = z.infer<typeof ApiError>;
