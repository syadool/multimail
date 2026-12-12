import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { ApiError } from "@multimail/shared";

type Code = ApiError["error"]["code"];

export function apiError(c: Context, status: ContentfulStatusCode, code: Code, message: string) {
  const body: ApiError = { error: { code, message } };
  return c.json(body, status);
}
