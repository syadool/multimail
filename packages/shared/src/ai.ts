import { z } from "zod";
import { MessageForAi } from "./mail";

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
});
export type DraftRequest = z.infer<typeof DraftRequest>;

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
