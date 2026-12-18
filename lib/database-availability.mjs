export function isDatabaseQuotaError(error) {
  const message = String(error?.message || "");
  return /(?:HTTP status\s+402\b|^HTTP\s+402\b)/i.test(message) &&
    /(?:account|project) has exceeded the quota/i.test(message);
}

export const DATABASE_QUOTA_MESSAGE =
  "The database transfer limit was reached. Live results and saves are unavailable until access is restored.";
