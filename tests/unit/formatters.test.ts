import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatRawStroops,
  formatStroops,
  formatStroopsWithUnit,
} from "../../lib/guard/formatters.ts";

describe("formatStroops", () => {
  it("groups a standard 10,000 XLM value without floats", () => {
    assert.equal(formatStroops(100_000_000_000n), "10,000.0000000");
  });

  it("renders a single stroop and zero exactly", () => {
    assert.equal(formatStroops(1n), "0.0000001");
    assert.equal(formatStroops(0n), "0.0000000");
  });

  it("handles multi-billion XLM magnitudes exactly", () => {
    // 2.5B XLM = 25_000_000_000_000_000 stroops — beyond float precision.
    assert.equal(formatStroops(25_000_000_000_000_000n), "2,500,000,000.0000000");
  });

  it("accepts number and string inputs", () => {
    assert.equal(formatStroops(10_000_000), "1.0000000");
    assert.equal(formatStroops("10000000"), "1.0000000");
  });

  it("supports custom symbols and decimals", () => {
    assert.equal(formatStroops(1_500_000n, { symbol: "USDC", decimals: 6 }), "1.500000");
    assert.equal(formatStroops(1500n, { decimals: 0 }), "1,500");
  });

  it("rejects negative and non-integer input", () => {
    assert.throws(() => formatStroops(-1n), RangeError);
    assert.throws(() => formatStroops(1.5), RangeError);
    assert.throws(() => formatStroops("abc"), RangeError);
  });
});

describe("formatStroopsWithUnit / formatRawStroops", () => {
  it("pairs human and raw forms for the toggle", () => {
    assert.equal(formatStroopsWithUnit(100_000_000_000n), "10,000.0000000 XLM");
    assert.equal(formatRawStroops(100_000_000_000n), "100,000,000,000 stroops");
  });

  it("honours a custom symbol", () => {
    assert.equal(
      formatStroopsWithUnit(2_000_000n, { symbol: "USDC", decimals: 6 }),
      "2.000000 USDC",
    );
  });
});

describe("formatStroops edge and error paths", () => {
  it("trims surrounding whitespace and accepts leading zeros in strings", () => {
    assert.equal(formatStroops("  10000000  "), "1.0000000");
    assert.equal(formatStroops("00010000000"), "1.0000000");
    assert.equal(formatStroops("0"), "0.0000000");
  });

  it("pads the fraction and groups at thousand boundaries", () => {
    assert.equal(formatStroops(1_000_000_001n), "100.0000001");
    assert.equal(formatStroops(999n, { decimals: 0 }), "999");
    assert.equal(formatStroops(1000n, { decimals: 0 }), "1,000");
    assert.equal(formatStroops(1_000_000n, { decimals: 0 }), "1,000,000");
    assert.equal(formatStroops(5n, { decimals: 2 }), "0.05");
  });

  it("rejects empty, signed, decimal and exponent strings", () => {
    // Actual behaviour is a thrown RangeError (typed error), not a returned
    // error value — pinned here as implemented.
    for (const bad of ["", "   ", "+100", "1.5", "1e7", "1,000", "--1", "0x10"]) {
      assert.throws(() => formatStroops(bad), RangeError, JSON.stringify(bad));
    }
  });

  it("rejects negative values in every input form", () => {
    assert.throws(() => formatStroops(-1), RangeError);
    assert.throws(() => formatStroops("-1"), RangeError);
    assert.throws(() => formatStroops(" -10000000 "), RangeError);
  });

  it("rejects non-finite and non-integer numbers", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.5]) {
      assert.throws(() => formatStroops(bad), RangeError, String(bad));
    }
  });

  it("rejects invalid decimals options", () => {
    for (const decimals of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => formatStroops(1n, { decimals }), RangeError, String(decimals));
    }
  });

  it("error messages name the offending input", () => {
    assert.throws(() => formatStroops("abc"), /stroops must be an integer string, got abc/);
    assert.throws(() => formatStroops(-1n), /stroops must be non-negative/);
    assert.throws(() => formatStroops(1n, { decimals: -1 }), /decimals must be/);
  });
});

describe("formatStroopsWithUnit / formatRawStroops edge paths", () => {
  it("renders zero and one stroop in both forms", () => {
    assert.equal(formatStroopsWithUnit(0n), "0.0000000 XLM");
    assert.equal(formatRawStroops(0n), "0 stroops");
    assert.equal(formatRawStroops(1n), "1 stroops");
    assert.equal(formatRawStroops(" 1000 "), "1,000 stroops");
  });

  it("propagates RangeError for invalid input instead of rendering", () => {
    assert.throws(() => formatStroopsWithUnit(-1n), RangeError);
    assert.throws(() => formatStroopsWithUnit("nope"), RangeError);
    assert.throws(() => formatRawStroops(-1n), RangeError);
    assert.throws(() => formatRawStroops(1.5), RangeError);
    assert.throws(() => formatRawStroops(""), RangeError);
  });
});
