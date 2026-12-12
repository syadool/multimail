import { z } from "zod";
import { LooseAddress, MessageForAi } from "./mail";

export const Locale = z.enum(["ja", "en"]);
export type Locale = z.infer<typeof Locale>;

// ---- Summarize ---------------------------------------------------------
export const SummarizeRequest = z.object({
  locale: Locale,
  thread: z.array(MessageForAi).min(1).max(100),
});
export type SummarizeRequest = z.infer<typeof SummarizeRequest>;

export const SummarizeResponse = z.object({
  summary: z.string(),
  actionItems: z.array(z.string()),
  deadline: z.string().nullable(),
});
export type SummarizeResponse = z.infer<typeof SummarizeResponse>;

// ---- Draft reply -------------------------------------------------------
export const DraftIntent = z.enum(["accept", "decline", "schedule", "thank", "ask", "custom"]);
export type DraftIntent = z.infer<typeof DraftIntent>;

export const Formality = z.enum(["casual", "neutral", "formal"]);
export type Formality = z.infer<typeof Formality>;

export const DraftRequest = z.object({
  locale: Locale,
  thread: z.array(MessageForAi).min(1).max(100),
  intent: DraftIntent,
  instructions: z.string().max(2000).optional(),
  formality: Formality.default("neutral"),
  /** The account the reply is sent from, so the draft is written as that person. */
  me: LooseAddress.optional(),
});
export type DraftRequest = z.infer<typeof DraftRequest>;

export const DraftResponse = z.object({ body: z.string() });
export type DraftResponse = z.infer<typeof DraftResponse>;

// ---- Classify ----------------------------------------------------------
export const Category = z.enum([
  "important",
  "action",
  "newsletter",
  "notification",
  "social",
  "other",
]);
export type Category = z.infer<typeof Category>;

export const ClassifyRequest = z.object({
  /** Language of the `reason` strings. */
  locale: Locale.default("en"),
  messages: z
    .array(z.object({ id: z.string().min(1).max(256), message: MessageForAi }))
    .min(1)
    .max(50),
});
export type ClassifyRequest = z.infer<typeof ClassifyRequest>;

export const Classification = z.object({
  id: z.string(),
  category: Category,
  priority: z.number().int().min(1).max(5),
  reason: z.string(),
});
export type Classification = z.infer<typeof Classification>;

export const ClassifyResponse = z.object({ results: z.array(Classification) });
export type ClassifyResponse = z.infer<typeof ClassifyResponse>;

// ---- Usage -------------------------------------------------------------
export const Plan = z.enum(["free", "pro"]);
export type Plan = z.infer<typeof Plan>;

/** Today's AI usage. Every summarize, draft or classify call counts as one. */
export const AiUsage = z.object({
  plan: Plan,
  used: z.number().int(),
  limit: z.number().int(),
  /** When the count resets (next 00:00 UTC), ms since epoch. */
  resetAt: z.number().int(),
});
export type AiUsage = z.infer<typeof AiUsage>;
