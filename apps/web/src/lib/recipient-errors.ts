import { getErrorMessage, getErrorReason } from "@/lib/api";

export function recipientErrorMessage(error: unknown): string {
  switch (getErrorReason(error)) {
    case "REPLACE_EMPTY":
      return "The file had no valid rows, so the old list was kept.";
    case "CAMPAIGN_NOT_DRAFT":
      return "This campaign has already been sent, so its list can't change.";
    default:
      return getErrorMessage(error);
  }
}
