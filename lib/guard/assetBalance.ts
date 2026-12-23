/** How long a balance read can be used for a cap comparison. */
export const ASSET_BALANCE_FRESHNESS_MS = 60_000;

const MAX_ASSET_CAP_STROOPS = (1n << 127n) - 1n;

export interface AssetBalanceReading {
  balanceStroops: bigint;
  fetchedAt: number;
}

export type AssetCapBalanceAssessment = "exceeds" | "within" | "unavailable";

/** A balance from the future or older than the freshness window is not comparable. */
export function isAssetBalanceFresh(
  reading: AssetBalanceReading,
  now: number = Date.now(),
): boolean {
  const age = now - reading.fetchedAt;
  return Number.isFinite(reading.fetchedAt) && age >= 0 && age < ASSET_BALANCE_FRESHNESS_MS;
}

/**
 * Compare only validated integer caps against a fresh live read.
 *
 * `unavailable` is intentionally distinct from `within`: invalid input, stale
 * data, and missing reads must never look like a successful balance check.
 */
export function assessAssetCapBalance(
  capStroops: string,
  reading: AssetBalanceReading | null,
  now: number = Date.now(),
): AssetCapBalanceAssessment {
  if (
    !reading ||
    !isAssetBalanceFresh(reading, now) ||
    reading.balanceStroops < 0n ||
    !/^\d+$/.test(capStroops)
  ) {
    return "unavailable";
  }
  const cap = BigInt(capStroops);
  if (cap <= 0n || cap > MAX_ASSET_CAP_STROOPS) return "unavailable";
  return cap > reading.balanceStroops ? "exceeds" : "within";
}
