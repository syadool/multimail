import { z } from "zod";

/** Supported mail backends. Credentials never leave the device. */
export const ProviderKind = z.enum(["gmail", "outlook", "imap"]);
export type ProviderKind = z.infer<typeof ProviderKind>;

export const Address = z.object({
  name: z.string().optional(),
  email: z.string().email(),
});
export type Address = z.infer<typeof Address>;

/** A single message as sent to the AI endpoints (plain text only, no attachments). */
export const MessageForAi = z.object({
  from: Address,
  to: z.array(Address).default([]),
  date: z.string().datetime({ offset: true }),
  subject: z.string().max(1000),
  bodyText: z.string().max(100_000),
});
export type MessageForAi = z.infer<typeof MessageForAi>;
