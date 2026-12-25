import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  calculateDeployCost,
  deployCostBreakdown,
  type DeployCostBreakdown,
  type DeployCostError,
  type DeployCostErrorCode,
  type DeployCostErrorField,
  type DeployCostInput,
} from "../../lib/guard/deployCostCalculator.ts";

const UPLOAD_INPUT: DeployCostInput = {
  uploadWasm: true,
  wasmBytes: 39_673,
  contractInstanceBytes: 64,
  accountBalanceXlm: "10",
};

function expectSuccess(input: DeployCostInput): DeployCostBreakdown {
  const result = calculateDeployCost(input);
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error(`expected success, got ${result.error.code}`);
  return result.breakdown;
}

function expectError(
  input: DeployCostInput,
  code: DeployCostErrorCode,
  field: DeployCostErrorField,
): DeployCostError {
  const result = calculateDeployCost(input);
  assert.equal(result.ok, false);
  if (result.ok) throw new Error(`expected ${code}, got success`);
  assert.equal(result.error.code, code);
  assert.equal(result.error.field, field);
  assert.equal(typeof result.error.message, "string");
  assert.ok(result.error.message.length > 0);
  return result.error;
}

describe("calculateDeployCost happy paths", () => {
  test("upload-and-create deploy matches the full breakdown", () => {
    const breakdown = expectSuccess(UPLOAD_INPUT);

    assert.deepEqual(breakdown, {
      baseFeeXlm: "0.0100000",
      wasmUploadFeeXlm: "0.6000000",
      contractInstanceFeeXlm: "0.2500000",
      initialRentDepositXlm: "1.0001624",
      totalRequiredXlm: "1.8601624",
      requiredXlm: "1.8601624",
      balanceXlm: "10",
      balanceAfterRequiredXlm: "8.1398376",
      balanceAfterRequired: "8.1398376",
      safetyBufferXlm: "2",
      warning: false,
      baseFeeXlmToStroops: 100000n,
      wasmUploadFeeXlmToStroops: 6000000n,
      contractInstanceFeeXlmToStroops: 2500000n,
      initialRentDepositXlmToStroops: 10001624n,
      totalRequiredXlmToStroops: 18601624n,
      sourceNote:
        "Fees are estimates based on current network conditions and may vary at signing time.",
    } satisfies DeployCostBreakdown);
  });

  test("no-upload deploy omits the WASM upload and initial rent", () => {
    const breakdown = expectSuccess({
      uploadWasm: false,
      wasmBytes: 39_673,
      contractInstanceBytes: 640,
      accountBalanceXlm: 10,
    });

    assert.equal(breakdown.baseFeeXlm, "0.0100000");
    assert.equal(breakdown.wasmUploadFeeXlm, "0.0000000");
    assert.equal(breakdown.contractInstanceFeeXlm, "0.2500000");
    assert.equal(breakdown.initialRentDepositXlm, "0.0000000");
    assert.equal(breakdown.totalRequiredXlm, "0.2600000");
    assert.equal(breakdown.requiredXlm, "0.2600000");
    assert.equal(breakdown.balanceXlm, "10");
    assert.equal(breakdown.balanceAfterRequiredXlm, "9.7400000");
    assert.equal(breakdown.balanceAfterRequired, "9.7400000");
    assert.equal(breakdown.warning, false);
    assert.equal(breakdown.wasmUploadFeeXlmToStroops, 0n);
    assert.equal(breakdown.initialRentDepositXlmToStroops, 0n);
    assert.equal(breakdown.totalRequiredXlmToStroops, 2_600_000n);
  });

  test("deployCostBreakdown is an alias for calculateDeployCost", () => {
    assert.deepEqual(deployCostBreakdown(UPLOAD_INPUT), calculateDeployCost(UPLOAD_INPUT));
  });

  test("repeated calls with the same input are deterministic and pure", () => {
    const input = { ...UPLOAD_INPUT };
    const first = calculateDeployCost(input);
    const second = calculateDeployCost(input);

    assert.deepEqual(first, second);
    assert.deepEqual(input, UPLOAD_INPUT);
  });
});

describe("rent deposit schedule", () => {
  test("zero instance bytes costs only the base rent when uploading", () => {
    const breakdown = expectSuccess({ ...UPLOAD_INPUT, contractInstanceBytes: 0 });

    assert.equal(breakdown.initialRentDepositXlm, "1.0000000");
    assert.equal(breakdown.initialRentDepositXlmToStroops, 10_000_000n);
    assert.equal(breakdown.totalRequiredXlm, "1.8600000");
    assert.equal(breakdown.totalRequiredXlmToStroops, 18_600_000n);
  });

  test("extra rent is floor(bytes * 25_375 / 1_000) stroops", () => {
    const oneByte = expectSuccess({ ...UPLOAD_INPUT, contractInstanceBytes: 1 });
    assert.equal(oneByte.initialRentDepositXlmToStroops, 10_000_025n);
    assert.equal(oneByte.initialRentDepositXlm, "1.0000025");

    const eightBytes = expectSuccess({ ...UPLOAD_INPUT, contractInstanceBytes: 8 });
    assert.equal(eightBytes.initialRentDepositXlmToStroops, 10_000_203n);
    assert.equal(eightBytes.initialRentDepositXlm, "1.0000203");

    const thousandBytes = expectSuccess({ ...UPLOAD_INPUT, contractInstanceBytes: 1_000 });
    assert.equal(thousandBytes.initialRentDepositXlmToStroops, 10_025_375n);
    assert.equal(thousandBytes.initialRentDepositXlm, "1.0025375");
  });

  test("large instance sizes stay exact with BigInt stroops", () => {
    const breakdown = expectSuccess({ ...UPLOAD_INPUT, contractInstanceBytes: 1_000_000 });

    assert.equal(breakdown.initialRentDepositXlmToStroops, 35_375_000n);
    assert.equal(breakdown.initialRentDepositXlm, "3.5375000");
    assert.equal(breakdown.totalRequiredXlmToStroops, 43_975_000n);
    assert.equal(breakdown.totalRequiredXlm, "4.3975000");
  });
});

describe("safety buffer and warning boundaries", () => {
  test("exactly required plus 2 XLM does not warn; one stroop less warns", () => {
    const exact = expectSuccess({ ...UPLOAD_INPUT, accountBalanceXlm: "3.8601624" });
    assert.equal(exact.warning, false);
    assert.equal(exact.balanceAfterRequiredXlm, "2.0000000");

    const short = expectSuccess({ ...UPLOAD_INPUT, accountBalanceXlm: "3.8601623" });
    assert.equal(short.warning, true);
    assert.equal(short.balanceAfterRequiredXlm, "1.9999999");
  });

  test("a balance below the required total reports a negative remainder and warns", () => {
    const breakdown = expectSuccess({ ...UPLOAD_INPUT, accountBalanceXlm: "1" });

    assert.equal(breakdown.totalRequiredXlm, "1.8601624");
    assert.equal(breakdown.balanceAfterRequiredXlm, "-0.8601624");
    assert.equal(breakdown.balanceAfterRequired, "-0.8601624");
    assert.equal(breakdown.warning, true);
  });

  test("the source note matches the warning state", () => {
    const safe = expectSuccess(UPLOAD_INPUT);
    assert.equal(
      safe.sourceNote,
      "Fees are estimates based on current network conditions and may vary at signing time.",
    );

    const warned = expectSuccess({ ...UPLOAD_INPUT, accountBalanceXlm: "1" });
    assert.equal(
      warned.sourceNote,
      "Balance is below the reserve safety threshold (2 XLM cushion): fund at least 3.8601624 XLM before signing. Fees are estimates based on current network conditions and may vary at signing time.",
    );
  });
});

describe("account balance parsing", () => {
  test("trims whitespace, drops trailing zeros and accepts numbers", () => {
    const padded = expectSuccess({ ...UPLOAD_INPUT, accountBalanceXlm: "  10.5000  " });
    assert.equal(padded.balanceXlm, "10.5");
    assert.equal(padded.balanceAfterRequiredXlm, "8.6398376");

    const numeric = expectSuccess({ ...UPLOAD_INPUT, accountBalanceXlm: 10 });
    assert.equal(numeric.balanceXlm, "10");
    assert.equal(numeric.balanceAfterRequiredXlm, "8.1398376");
  });

  test("empty, whitespace-only and missing balances read as zero", () => {
    const balances: unknown[] = ["", "   ", null, undefined];
    for (const accountBalanceXlm of balances) {
      const breakdown = expectSuccess({
        ...UPLOAD_INPUT,
        accountBalanceXlm: accountBalanceXlm as string | number,
      });
      assert.equal(breakdown.balanceXlm, "0");
      assert.equal(breakdown.balanceAfterRequiredXlm, "-1.8601624");
      assert.equal(breakdown.warning, true);
    }
  });

  test("large balances keep full precision beyond Number.MAX_SAFE_INTEGER", () => {
    const breakdown = expectSuccess({
      ...UPLOAD_INPUT,
      accountBalanceXlm: "9007199254740993",
    });

    assert.equal(breakdown.balanceXlm, "9007199254740993");
    assert.equal(breakdown.balanceAfterRequiredXlm, "9007199254740991.1398376");
    assert.equal(breakdown.warning, false);
  });
});

describe("empty and minimum inputs", () => {
  test("a zeroed no-upload input still computes a complete breakdown", () => {
    const breakdown = expectSuccess({
      uploadWasm: false,
      wasmBytes: 0,
      contractInstanceBytes: 0,
      accountBalanceXlm: "",
    });

    assert.deepEqual(breakdown, {
      baseFeeXlm: "0.0100000",
      wasmUploadFeeXlm: "0.0000000",
      contractInstanceFeeXlm: "0.2500000",
      initialRentDepositXlm: "0.0000000",
      totalRequiredXlm: "0.2600000",
      requiredXlm: "0.2600000",
      balanceXlm: "0",
      balanceAfterRequiredXlm: "-0.2600000",
      balanceAfterRequired: "-0.2600000",
      safetyBufferXlm: "2",
      warning: true,
      baseFeeXlmToStroops: 100_000n,
      wasmUploadFeeXlmToStroops: 0n,
      contractInstanceFeeXlmToStroops: 2_500_000n,
      initialRentDepositXlmToStroops: 0n,
      totalRequiredXlmToStroops: 2_600_000n,
      sourceNote:
        "Balance is below the reserve safety threshold (2 XLM cushion): fund at least 2.2600000 XLM before signing. Fees are estimates based on current network conditions and may vary at signing time.",
    } satisfies DeployCostBreakdown);
  });
});

describe("invalid inputs return typed errors", () => {
  test("a missing or non-object input returns invalid-input", () => {
    for (const raw of [null, undefined, "text", 7] as unknown[]) {
      const error = expectError(raw as DeployCostInput, "invalid-input", "input");
      assert.match(error.message, /object/i);
    }
  });

  test("a non-boolean uploadWasm flag returns invalid-upload-wasm", () => {
    for (const uploadWasm of ["yes", 1, null] as unknown[]) {
      const input = { ...UPLOAD_INPUT, uploadWasm } as unknown as DeployCostInput;
      const error = expectError(input, "invalid-upload-wasm", "uploadWasm");
      assert.match(error.message, /boolean/i);
    }
  });

  test("invalid WASM sizes return invalid-wasm-bytes", () => {
    const sizes = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1];
    for (const wasmBytes of sizes) {
      const error = expectError({ ...UPLOAD_INPUT, wasmBytes }, "invalid-wasm-bytes", "wasmBytes");
      assert.match(error.message, /WASM size/i);
    }
  });

  test("invalid contract instance sizes return invalid-contract-instance-bytes", () => {
    const sizes = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1];
    for (const contractInstanceBytes of sizes) {
      const error = expectError(
        { ...UPLOAD_INPUT, contractInstanceBytes },
        "invalid-contract-instance-bytes",
        "contractInstanceBytes",
      );
      assert.match(error.message, /Contract instance size/i);
    }
  });

  test("malformed balances return invalid-account-balance", () => {
    const balances: unknown[] = [
      "abc",
      "1.2.3",
      "1e3",
      "1 XLM",
      "0x10",
      "-1",
      "1,000",
      -0.01,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ];
    for (const accountBalanceXlm of balances) {
      const error = expectError(
        { ...UPLOAD_INPUT, accountBalanceXlm: accountBalanceXlm as string | number },
        "invalid-account-balance",
        "accountBalanceXlm",
      );
      assert.match(error.message, /Account balance/i);
    }
  });

  test("both exports return the same typed error and never throw", () => {
    const invalid: DeployCostInput = { ...UPLOAD_INPUT, accountBalanceXlm: "abc" };
    let first: ReturnType<typeof calculateDeployCost> | undefined;
    let second: ReturnType<typeof deployCostBreakdown> | undefined;

    assert.doesNotThrow(() => {
      first = calculateDeployCost(invalid);
      second = deployCostBreakdown(invalid);
    });
    assert.equal(first?.ok, false);
    assert.deepEqual(second, first);
  });
});
