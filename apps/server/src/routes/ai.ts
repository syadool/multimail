import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { ClassifyRequest, DraftRequest, SummarizeRequest } from "@multimail/shared";
import type { AppBindings } from "../env";
import { apiError } from "../errors";

/**
 * AI endpoints. Request validation is in place; the Claude calls land in milestone 4.
 * Auth + quota middleware will be mounted in front of this router in milestone 3/5.
 */
export const ai = new Hono<AppBindings>();

const onInvalid = (result: { success: boolean }, c: Parameters<typeof apiError>[0]) => {
  if (!result.success) return apiError(c, 400, "bad_request", "Invalid request body");
};

ai.post("/summarize", zValidator("json", SummarizeRequest, onInvalid), (c) =>
  apiError(c, 501, "not_implemented", "Summarize is not implemented yet"),
);

ai.post("/draft", zValidator("json", DraftRequest, onInvalid), (c) =>
  apiError(c, 501, "not_implemented", "Draft is not implemented yet"),
);

ai.post("/classify", zValidator("json", ClassifyRequest, onInvalid), (c) =>
  apiError(c, 501, "not_implemented", "Classify is not implemented yet"),
);
