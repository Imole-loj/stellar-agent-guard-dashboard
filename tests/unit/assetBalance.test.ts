import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ASSET_BALANCE_FRESHNESS_MS,
  assessAssetCapBalance,
  isAssetBalanceFresh,
} from "../../lib/guard/assetBalance.ts";

const NOW = 1_000_000;

describe("asset balance advisories", () => {
  it("compares integer caps with a fresh balance without converting through Number", () => {
    const reading = {
      balanceStroops: 9_007_199_254_741_009n,
      fetchedAt: NOW,
    };

    assert.equal(assessAssetCapBalance("9007199254741010", reading, NOW), "exceeds");
    assert.equal(assessAssetCapBalance("9007199254741009", reading, NOW), "within");
    assert.equal(assessAssetCapBalance("0", reading, NOW), "unavailable");
  });

  it("does not compare missing, invalid, stale, future-dated, or negative balance data", () => {
    const fresh = { balanceStroops: 1n, fetchedAt: NOW };
    assert.equal(assessAssetCapBalance("2", null, NOW), "unavailable");
    assert.equal(assessAssetCapBalance("not-an-integer", fresh, NOW), "unavailable");
    assert.equal(assessAssetCapBalance("0", fresh, NOW), "unavailable");
    assert.equal(
      assessAssetCapBalance("170141183460469231731687303715884105728", fresh, NOW),
      "unavailable",
    );
    assert.equal(
      assessAssetCapBalance("2", { ...fresh, fetchedAt: NOW - ASSET_BALANCE_FRESHNESS_MS }, NOW),
      "unavailable",
    );
    assert.equal(assessAssetCapBalance("2", { ...fresh, fetchedAt: NOW + 1 }, NOW), "unavailable");
    assert.equal(
      assessAssetCapBalance("2", { balanceStroops: -1n, fetchedAt: NOW }, NOW),
      "unavailable",
    );
  });

  it("marks the exact freshness boundary as stale", () => {
    const reading = { balanceStroops: 10n, fetchedAt: NOW };
    assert.equal(isAssetBalanceFresh(reading, NOW + ASSET_BALANCE_FRESHNESS_MS - 1), true);
    assert.equal(isAssetBalanceFresh(reading, NOW + ASSET_BALANCE_FRESHNESS_MS), false);
  });
});
