import type { TFunction } from "i18next";
import { isAppError } from "./types";

export function errorMessage(e: unknown, t: TFunction): string {
  if (isAppError(e)) {
    switch (e.kind) {
      case "auth_required":
        return t("errors.auth_required");
      case "network":
        return t("errors.network", { message: e.message });
      case "not_signed_in":
        return t("errors.not_signed_in");
      case "cloud":
        return t("errors.cloud", { message: e.message });
      case "quota_exceeded":
        return t("errors.quota_exceeded");
      case "ai_refused":
        return t("errors.ai_refused");
      case "billing_unavailable":
        return t("errors.billing_unavailable");
      case "oauth_not_configured":
        return t("errors.oauth_not_configured", { message: e.message });
      default:
        return t("errors.generic", { message: e.message });
    }
  }
  return t("errors.generic", { message: e instanceof Error ? e.message : String(e) });
}
