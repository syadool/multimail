import { z } from "zod";

/** Exchange of the one-time code from the browser sign-in page for tokens. */
export const TokenRequest = z.object({
  code: z.string().min(16).max(256),
  codeVerifier: z.string().min(43).max(128),
  deviceName: z.string().min(1).max(100),
});
export type TokenRequest = z.infer<typeof TokenRequest>;

export const RefreshRequest = z.object({
  refreshToken: z.string().min(16).max(256),
});
export type RefreshRequest = z.infer<typeof RefreshRequest>;

export const TokenResponse = z.object({
  accessToken: z.string(),
  /** Seconds until the access token expires. */
  expiresIn: z.number().int(),
  refreshToken: z.string(),
  deviceId: z.string(),
});
export type TokenResponse = z.infer<typeof TokenResponse>;

export const Me = z.object({
  id: z.string(),
  displayName: z.string(),
  locale: z.string(),
  createdAt: z.number().int(),
});
export type Me = z.infer<typeof Me>;

export const UpdateMeRequest = z.object({
  displayName: z.string().trim().min(1).max(100).optional(),
  locale: z.enum(["ja", "en"]).optional(),
});
export type UpdateMeRequest = z.infer<typeof UpdateMeRequest>;

export const Device = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.number().int(),
  lastSeenAt: z.number().int(),
  current: z.boolean(),
});
export type Device = z.infer<typeof Device>;

export const Passkey = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.number().int(),
  lastUsedAt: z.number().int().nullable(),
});
export type Passkey = z.infer<typeof Passkey>;

export const LinkResponse = z.object({
  /** Opens the browser page that adds a passkey to the signed-in user. */
  url: z.string(),
});
export type LinkResponse = z.infer<typeof LinkResponse>;
