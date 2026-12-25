export interface DeployCostInput {
  uploadWasm: boolean;
  wasmBytes: number;
  contractInstanceBytes: number;
  accountBalanceXlm: string | number;
}

export interface DeployCostBreakdown {
  baseFeeXlm: string;
  wasmUploadFeeXlm: string;
  contractInstanceFeeXlm: string;
  initialRentDepositXlm: string;
  totalRequiredXlm: string;
  requiredXlm: string;
  balanceXlm: string;
  balanceAfterRequiredXlm: string;
  balanceAfterRequired: string;
  safetyBufferXlm: string;
  warning: boolean;
  baseFeeXlmToStroops: bigint;
  wasmUploadFeeXlmToStroops: bigint;
  contractInstanceFeeXlmToStroops: bigint;
  initialRentDepositXlmToStroops: bigint;
  totalRequiredXlmToStroops: bigint;
  sourceNote?: string;
}

/** Why a deploy cost calculation could not be performed. */
export type DeployCostErrorCode =
  | "invalid-input"
  | "invalid-upload-wasm"
  | "invalid-wasm-bytes"
  | "invalid-contract-instance-bytes"
  | "invalid-account-balance";

/** The input field that made a deploy cost calculation invalid. */
export type DeployCostErrorField =
  | "input"
  | "uploadWasm"
  | "wasmBytes"
  | "contractInstanceBytes"
  | "accountBalanceXlm";

export interface DeployCostError {
  code: DeployCostErrorCode;
  field: DeployCostErrorField;
  message: string;
}

/** The calculator reports invalid inputs as values instead of throwing. */
export type DeployCostResult =
  | { ok: true; breakdown: DeployCostBreakdown }
  | { ok: false; error: DeployCostError };

const STROOPS_PER_XLM = 10_000_000n;

const BASE_TRANSACTION_FEE_STROOPS = 100_000n;
const WASM_UPLOAD_FEE_STROOPS = 6_000_000n;
const CONTRACT_INSTANCE_FEE_STROOPS = 2_500_000n;
const INITIAL_RENT_DEPOSIT_STROOPS = 10_000_000n;

const DECIMAL_AMOUNT = /^(?:\d+(?:\.\d+)?|\.\d+)$/;

function normalizeNumericString(value: string | number): string {
  const raw = typeof value === "number" ? value.toString() : String(value).trim();
  if (raw === "") return "0";
  return raw.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}

function isByteCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isValidAccountBalance(value: unknown): boolean {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) return false;
  } else if (typeof value !== "string") {
    return false;
  }
  return DECIMAL_AMOUNT.test(normalizeNumericString(value));
}

function validateDeployCostInput(input: DeployCostInput): DeployCostError | null {
  if (input === null || typeof input !== "object") {
    return {
      code: "invalid-input",
      field: "input",
      message: "Deploy cost input must be an object.",
    };
  }
  if (typeof input.uploadWasm !== "boolean") {
    return {
      code: "invalid-upload-wasm",
      field: "uploadWasm",
      message: "uploadWasm must be a boolean.",
    };
  }
  if (!isByteCount(input.wasmBytes)) {
    return {
      code: "invalid-wasm-bytes",
      field: "wasmBytes",
      message: "WASM size must be a non-negative whole number of bytes.",
    };
  }
  if (!isByteCount(input.contractInstanceBytes)) {
    return {
      code: "invalid-contract-instance-bytes",
      field: "contractInstanceBytes",
      message: "Contract instance size must be a non-negative whole number of bytes.",
    };
  }
  const rawBalance = input.accountBalanceXlm ?? "0";
  if (!isValidAccountBalance(rawBalance)) {
    return {
      code: "invalid-account-balance",
      field: "accountBalanceXlm",
      message: "Account balance must be a non-negative decimal XLM amount.",
    };
  }
  return null;
}

function decimalToStroops(value: string | number): bigint {
  const raw = normalizeNumericString(value);
  if (raw === "") return 0n;
  const [whole, fraction = ""] = raw.split(".");
  const sign = raw.startsWith("-") ? -1n : 1n;
  const normalizedWhole = (whole ?? "").replace("-", "") || "0";
  const fracPart = (fraction + "0000000").slice(0, 7);
  const unsigned = BigInt(normalizedWhole) * STROOPS_PER_XLM + BigInt(fracPart || "0");
  return sign * unsigned;
}

function stroopsToDecimal(stroops: bigint): string {
  const sign = stroops < 0n ? "-" : "";
  const absolute = stroops < 0n ? -stroops : stroops;
  const whole = absolute / STROOPS_PER_XLM;
  const fraction = absolute % STROOPS_PER_XLM;
  return `${sign}${whole.toString()}.${fraction.toString().padStart(7, "0")}`;
}

function addDecimalStrings(left: string, right: string): string {
  return stroopsToDecimal(decimalToStroops(left) + decimalToStroops(right));
}

function subtractDecimalStrings(left: string, right: string): string {
  return stroopsToDecimal(decimalToStroops(left) - decimalToStroops(right));
}

function compareDecimalStrings(left: string, right: string): number {
  const diff = decimalToStroops(left) - decimalToStroops(right);
  if (diff < 0n) return -1;
  if (diff > 0n) return 1;
  return 0;
}

function computeInitialRentDeposit(input: DeployCostInput): string {
  if (!input.uploadWasm) return "0.0000000";
  const perByteRent = 25_375n;
  const bytes = BigInt(Math.max(0, input.contractInstanceBytes));
  const extraStroops = (bytes * perByteRent) / 1_000n;
  return stroopsToDecimal(INITIAL_RENT_DEPOSIT_STROOPS + extraStroops);
}

function computeInitialRentDepositStroops(input: DeployCostInput): bigint {
  if (!input.uploadWasm) return 0n;
  const perByteRent = 25_375n;
  const bytes = BigInt(Math.max(0, input.contractInstanceBytes));
  return INITIAL_RENT_DEPOSIT_STROOPS + (bytes * perByteRent) / 1_000n;
}

function computeStroopsBreakdown(input: DeployCostInput): {
  baseFeeXlmToStroops: bigint;
  wasmUploadFeeXlmToStroops: bigint;
  contractInstanceFeeXlmToStroops: bigint;
  initialRentDepositXlmToStroops: bigint;
  totalRequiredXlmToStroops: bigint;
} {
  const baseFeeXlmToStroops = BASE_TRANSACTION_FEE_STROOPS;
  const wasmUploadFeeXlmToStroops = input.uploadWasm ? WASM_UPLOAD_FEE_STROOPS : 0n;
  const contractInstanceFeeXlmToStroops = CONTRACT_INSTANCE_FEE_STROOPS;
  const initialRentDepositXlmToStroops = computeInitialRentDepositStroops(input);
  const totalRequiredXlmToStroops = BigInt(
    baseFeeXlmToStroops +
      wasmUploadFeeXlmToStroops +
      contractInstanceFeeXlmToStroops +
      initialRentDepositXlmToStroops,
  );

  return {
    baseFeeXlmToStroops,
    wasmUploadFeeXlmToStroops,
    contractInstanceFeeXlmToStroops,
    initialRentDepositXlmToStroops,
    totalRequiredXlmToStroops,
  };
}

/**
 * Calculate the XLM reserve a deploy needs and compare it with the account balance.
 *
 * Returns a typed error result for malformed inputs instead of throwing.
 */
export function calculateDeployCost(input: DeployCostInput): DeployCostResult {
  const inputError = validateDeployCostInput(input);
  if (inputError !== null) return { ok: false, error: inputError };

  const stroopsBreakdown = computeStroopsBreakdown(input);
  const baseFeeXlm = stroopsToDecimal(BASE_TRANSACTION_FEE_STROOPS);
  const wasmUploadFeeXlm = input.uploadWasm
    ? stroopsToDecimal(WASM_UPLOAD_FEE_STROOPS)
    : "0.0000000";
  const contractInstanceFeeXlm = stroopsToDecimal(CONTRACT_INSTANCE_FEE_STROOPS);
  const initialRentDepositXlm = computeInitialRentDeposit(input);

  const totalRequiredXlm = addDecimalStrings(
    addDecimalStrings(addDecimalStrings(baseFeeXlm, wasmUploadFeeXlm), contractInstanceFeeXlm),
    initialRentDepositXlm,
  );
  const balanceXlm = normalizeNumericString(input.accountBalanceXlm ?? "0");
  const balanceAfterRequiredXlm = subtractDecimalStrings(balanceXlm, totalRequiredXlm);
  const safetyBufferXlm = "2";
  const warning =
    compareDecimalStrings(balanceXlm, addDecimalStrings(totalRequiredXlm, safetyBufferXlm)) < 0;

  // Determine source note based on warning state
  let sourceNote: string | undefined;
  if (warning) {
    sourceNote = `Balance is below the reserve safety threshold (${safetyBufferXlm} XLM cushion): fund at least ${(Number(totalRequiredXlm) + Number(safetyBufferXlm)).toFixed(7)} XLM before signing. Fees are estimates based on current network conditions and may vary at signing time.`;
  } else {
    sourceNote = `Fees are estimates based on current network conditions and may vary at signing time.`;
  }

  return {
    ok: true,
    breakdown: {
      baseFeeXlm,
      wasmUploadFeeXlm,
      contractInstanceFeeXlm,
      initialRentDepositXlm,
      totalRequiredXlm,
      requiredXlm: totalRequiredXlm,
      balanceXlm,
      balanceAfterRequiredXlm,
      balanceAfterRequired: balanceAfterRequiredXlm,
      safetyBufferXlm,
      warning,
      baseFeeXlmToStroops: stroopsBreakdown.baseFeeXlmToStroops,
      wasmUploadFeeXlmToStroops: stroopsBreakdown.wasmUploadFeeXlmToStroops,
      contractInstanceFeeXlmToStroops: stroopsBreakdown.contractInstanceFeeXlmToStroops,
      initialRentDepositXlmToStroops: stroopsBreakdown.initialRentDepositXlmToStroops,
      totalRequiredXlmToStroops: stroopsBreakdown.totalRequiredXlmToStroops,
      sourceNote,
    },
  };
}

/** Alias for {@link calculateDeployCost}. */
export function deployCostBreakdown(input: DeployCostInput): DeployCostResult {
  return calculateDeployCost(input);
}
