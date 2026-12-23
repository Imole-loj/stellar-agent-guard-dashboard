import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { calculateFeeHeadroom } from "../../lib/guard/feeEstimator.ts";

describe("calculateFeeHeadroom", () => {
  it("applies 15% CPU headroom with Standard preset by default", () => {
    const res = calculateFeeHeadroom(1000, 1000n);
    assert.equal(res.cpu, 1150);
    assert.equal(res.fee, 1150n);
  });

  it("applies 5% CPU headroom with Economic preset", () => {
    const res = calculateFeeHeadroom(1000, 1000n, "Economic");
    assert.equal(res.cpu, 1050);
    assert.equal(res.fee, 1050n);
  });

  it("applies 30% CPU headroom with Fast preset", () => {
    const res = calculateFeeHeadroom(1000, 1000n, "Fast");
    assert.equal(res.cpu, 1300);
    assert.equal(res.fee, 1300n);
  });

  it("clamps padded fee to maxFeeCap when exceeded", () => {
    const res = calculateFeeHeadroom(1000, 1000n, "Fast", 1200n);
    assert.equal(res.cpu, 1300);
    assert.equal(res.fee, 1200n);
  });

  it("does not overflow on large BigInt stroop amounts", () => {
    const bigFee = BigInt("9007199254740993"); // > Number.MAX_SAFE_INTEGER
    const res = calculateFeeHeadroom(100, bigFee, "Standard");
    assert.equal(typeof res.fee, "bigint");
    assert.ok(res.fee > bigFee, "padded fee should exceed base fee");
  });

  it("handles zero and boundary inputs deterministically", () => {
    const zero = calculateFeeHeadroom(0, 0n, "Standard");
    assert.deepEqual(zero, { cpu: 0, fee: 0n });

    const cappedAtBase = calculateFeeHeadroom(100, 100n, "Fast", 100n);
    assert.equal(cappedAtBase.cpu, 130);
    assert.equal(cappedAtBase.fee, 100n);

    const capAbove = calculateFeeHeadroom(100, 100n, "Fast", 10_000n);
    assert.equal(capAbove.fee, 130n);
  });

  it("rounds CPU up and keeps fee as bigint for fractional CPU", () => {
    const res = calculateFeeHeadroom(1, 1n, "Standard");
    assert.equal(res.cpu, 2);
    assert.equal(res.fee, 1n);
  });

  it("does not throw on negative or unusual numeric inputs", () => {
    assert.doesNotThrow(() => calculateFeeHeadroom(-10, -100n, "Economic"));
    const res = calculateFeeHeadroom(-10, -100n, "Economic");
    assert.equal(res.cpu, Math.ceil(-10 * 1.05));
    assert.equal(res.fee, (-100n * 105n) / 100n);
  });
});
