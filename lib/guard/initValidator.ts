/**
 * Pre-flight validation of the parameters an operator is about to initialize a
 * guard with.
 *
 * A guard deployed with a flawed configuration is worse than one not deployed
 * at all: an admin and agent sharing one key defeats the separation the whole
 * product is built on, a zero dead-man grace means the switch can never trip,
 * and a rolling-window cap below the per-transaction cap silently disables the
 * window. None of those are caught by the contract at `initialize` time — they
 * only surface as a guard that behaves wrongly in production. This module turns
 * each into an explicit check the operator sees *before* the wallet is prompted.
 *
 * It is deliberately framework-free and DOM-free: the rules are the thing worth
 * testing, and the panel is a thin view over them.
 */

import { Address } from "@stellar/stellar-sdk";

/** The operator-facing inputs, as raw strings so a half-filled box is representable. */
export interface InitParameters {
  /** The connected admin account (`G…`). */
  adminAddress: string;
  /** The agent's account address (`G…`), checked for separation of duties. */
  agentAddress: string;
  /** Dead-man-switch grace, in seconds. */
  dmsDurationSecs: string;
  /** Per-transaction spend cap, in whole units (a decimal string, never a float). */
  perTxCap: string;
  /** Rolling-window spend cap, in whole units. */
  windowCap: string;
}

/** A dead-man grace shorter than this can be out-raced by the very delay it guards against. */
export const MIN_DMS_SECONDS = 300n;
const MAX_I128 = (1n << 127n) - 1n;
const MAX_U64 = (1n << 64n) - 1n;

export type CheckId =
  "separation-of-duties" | "dms-duration" | "window-covers-per-tx" | "spend-caps-positive";

export interface InitCheck {
  id: CheckId;
  /** Short, human label shown in the checklist. */
  label: string;
  /** True when the configuration passes this rule. */
  passed: boolean;
  /** A failing check blocks deployment; there are no non-fatal init checks. */
  fatal: boolean;
  /** Why it passed or failed, in the operator's terms. */
  detail: string;
}

export interface InitValidation {
  checks: InitCheck[];
  /** The fatal failures — the ones that must be resolved before deploying. */
  blockers: InitCheck[];
  /** False while any fatal check is failing, so the deploy button stays disabled. */
  canDeploy: boolean;
}

/** True when `value` parses as a Stellar account address. */
function isStellarAddress(value: string): boolean {
  try {
    Address.fromString(value.trim());
    return true;
  } catch {
    return false;
  }
}

/**
 * Parse a whole non-negative number, or `null` when blank / not an integer.
 *
 * @param value - The raw input string.
 * @param maximum - The largest value accepted for the target type.
 * @returns The parsed bigint, or null when invalid or above `maximum`.
 */
function parseAmount(value: string, maximum: bigint): bigint | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (!/^\d+$/.test(trimmed)) return null;
  try {
    const parsed = BigInt(trimmed);
    return parsed <= maximum ? parsed : null;
  } catch {
    return null;
  }
}

/** Detail text for the separation-of-duties check. */
function separationDetail(
  admin: string,
  agent: string,
  adminValid: boolean,
  agentValid: boolean,
): string {
  if (!adminValid) {
    return "The admin wallet address is missing or not a valid Stellar account address.";
  }
  if (agent === "") {
    return "Enter the agent's account address (G…) to verify separation of duties.";
  }
  if (!agentValid) {
    return `The agent address "${agent}" is not a valid Stellar account address.`;
  }
  if (admin === agent) {
    return "The admin and the agent are the same account — anyone who can administer the policy can also spend under it. Use a distinct agent key.";
  }
  return "The admin and the agent are distinct accounts.";
}

/** Build the separation-of-duties checklist entry. */
function buildSeparationCheck(params: InitParameters): InitCheck {
  const admin = params.adminAddress.trim();
  const agent = params.agentAddress.trim();
  const adminValid = isStellarAddress(admin);
  const agentValid = isStellarAddress(agent);
  return {
    id: "separation-of-duties",
    label: "Admin and agent are different accounts",
    passed: adminValid && agentValid && admin !== agent,
    fatal: true,
    detail: separationDetail(admin, agent, adminValid, agentValid),
  };
}

/** Detail text for the dead-man grace check. */
function dmsDetail(dms: bigint | null): string {
  if (dms === null) {
    return "Enter the dead-man grace in whole seconds (0 disables it).";
  }
  if (dms < MIN_DMS_SECONDS) {
    return `A ${dms}s grace is shorter than the 300s minimum; the switch could trip during ordinary ledger or RPC delay. Set at least ${MIN_DMS_SECONDS}s.`;
  }
  return `Grace of ${dms}s meets the minimum.`;
}

/** Build the dead-man grace checklist entry. */
function buildDmsCheck(dmsDurationSecs: string): InitCheck {
  const dms = parseAmount(dmsDurationSecs, MAX_U64);
  return {
    id: "dms-duration",
    label: "Dead-man grace is at least 300 seconds",
    passed: dms !== null && dms >= MIN_DMS_SECONDS,
    fatal: true,
    detail: dmsDetail(dms),
  };
}

/** Detail text for the rolling-window check. */
function windowDetail(perTxCap: bigint | null, windowCap: bigint | null): string {
  if (perTxCap === null || windowCap === null) {
    return "Both a per-transaction cap and a rolling-window cap are required.";
  }
  if (windowCap < perTxCap) {
    return `A window cap of ${windowCap} is below the per-transaction cap of ${perTxCap}: one allowed payment would exhaust the window. Raise the window cap to at least the per-transaction cap.`;
  }
  return `The window cap (${windowCap}) covers at least one full per-transaction allowance (${perTxCap}).`;
}

/** Build the rolling-window checklist entry. */
function buildWindowCheck(perTxCap: bigint | null, windowCap: bigint | null): InitCheck {
  return {
    id: "window-covers-per-tx",
    label: "Rolling-window cap is at least the per-transaction cap",
    passed: perTxCap !== null && windowCap !== null && windowCap >= perTxCap,
    fatal: true,
    detail: windowDetail(perTxCap, windowCap),
  };
}

/** Build the positive-caps checklist entry. */
function buildCapsCheck(perTxCap: bigint | null, windowCap: bigint | null): InitCheck {
  const capsPositive = perTxCap !== null && perTxCap > 0n && windowCap !== null && windowCap > 0n;
  return {
    id: "spend-caps-positive",
    label: "Initial spend caps are greater than zero",
    passed: capsPositive,
    fatal: true,
    detail: capsPositive
      ? "Both spend caps are positive."
      : "A spend cap of zero leaves the account default-deny — the guard would refuse every payment. Set a positive per-transaction and window cap.",
  };
}

/**
 * Audit a set of init parameters against every guardrail rule.
 *
 * Every rule is evaluated independently and reported, even once one has failed,
 * so the operator fixes the whole checklist in one pass rather than discovering
 * the next blocker after resolving the current one.
 *
 * @param params - The raw initialization inputs to validate.
 * @returns Every check, the fatal blockers, and whether deployment is allowed.
 */
export function validateInitParameters(params: InitParameters): InitValidation {
  const perTxCap = parseAmount(params.perTxCap, MAX_I128);
  const windowCap = parseAmount(params.windowCap, MAX_I128);

  const checks: InitCheck[] = [
    buildSeparationCheck(params),
    buildDmsCheck(params.dmsDurationSecs),
    // The window cap must be at least the per-transaction cap: a smaller window
    // than a single allowed transaction means the window can never be filled by a
    // permitted payment, so it does nothing (or blocks everything once the first
    // legitimate spend lands).
    buildWindowCheck(perTxCap, windowCap),
    buildCapsCheck(perTxCap, windowCap),
  ];

  const blockers = checks.filter((check) => !check.passed && check.fatal);
  return { checks, blockers, canDeploy: blockers.length === 0 };
}

/** Field error for the agent address, or undefined when valid. */
function agentAddressError(agentAddress: string, adminAddress: string): string | undefined {
  const agent = agentAddress.trim();
  if (!isStellarAddress(agent)) {
    return "Enter a valid Stellar account address.";
  }
  if (agent === adminAddress.trim()) {
    return "The agent address must differ from the admin wallet.";
  }
  return undefined;
}

/** Field error for the dead-man grace, or undefined when valid. */
function dmsDurationError(dmsDurationSecs: string): string | undefined {
  const dms = parseAmount(dmsDurationSecs, MAX_U64);
  if (dms === null) {
    return `Enter whole seconds from 300 to ${MAX_U64}.`;
  }
  if (dms < MIN_DMS_SECONDS) {
    return `Set the dead-man grace to at least ${MIN_DMS_SECONDS} seconds.`;
  }
  return undefined;
}

/** Field error for the per-transaction cap, or undefined when valid. */
function perTxCapError(perTxCap: bigint | null): string | undefined {
  if (perTxCap === null || perTxCap <= 0n) {
    return `Enter a positive whole-number cap no greater than ${MAX_I128}.`;
  }
  return undefined;
}

/** Field error for the rolling-window cap, or undefined when valid. */
function windowCapError(windowCap: bigint | null, perTxCap: bigint | null): string | undefined {
  if (windowCap === null || windowCap <= 0n) {
    return `Enter a positive whole-number cap no greater than ${MAX_I128}.`;
  }
  if (perTxCap !== null && windowCap < perTxCap) {
    return `The rolling-window cap must be at least the per-transaction cap (${perTxCap}).`;
  }
  return undefined;
}

/** Field error for the agent public key, or undefined when valid. */
function agentPubkeyError(agentPubkey: string): string | undefined {
  if (!/^[0-9a-fA-F]{64}$/.test(agentPubkey.trim())) {
    return "Enter exactly 64 hexadecimal characters (32 bytes).";
  }
  return undefined;
}

/**
 * Field-level messages for the initialization inputs, including range errors.
 *
 * @param params - The initialization inputs plus the agent public key.
 * @returns A map of field name to error message for each invalid field.
 */
export function validateInitFormFields(
  params: InitParameters & { agentPubkey: string },
): Record<string, string> {
  const errors: Record<string, string> = {};

  const agentError = agentAddressError(params.agentAddress, params.adminAddress);
  if (agentError) errors.agentAddress = agentError;

  const dmsError = dmsDurationError(params.dmsDurationSecs);
  if (dmsError) errors.dmsDurationSecs = dmsError;

  const perTx = parseAmount(params.perTxCap, MAX_I128);
  const window = parseAmount(params.windowCap, MAX_I128);
  const perTxError = perTxCapError(perTx);
  if (perTxError) errors.perTxCap = perTxError;
  const windowError = windowCapError(window, perTx);
  if (windowError) errors.windowCap = windowError;

  const pubkeyError = agentPubkeyError(params.agentPubkey);
  if (pubkeyError) errors.agentPubkey = pubkeyError;
  return errors;
}
