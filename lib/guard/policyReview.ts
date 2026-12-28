import type { PolicyDraft } from "./policyForm.ts";
import { buildPolicyConfig, describeDraft } from "./policyForm.ts";

/** One labeled row displayed in the read-only policy review document. */
export interface PolicyReviewItem {
  label: string;
  value: string;
  status?: "valid" | "warning" | "disabled" | "neutral";
}

/** Complete, strictly read-only data model projected by the printable policy review view. */
export interface PolicyReviewModel {
  isDraft: true;
  draftLabel: "DRAFT - NOT SUBMITTED";
  guardAddress: string;
  network: string;
  validation: {
    ok: boolean;
    statusText: string;
    issues: Array<{ field: string; message: string }>;
  };
  summary: string;
  spendingCaps: PolicyReviewItem[];
  inactivity: PolicyReviewItem[];
  activeWindow: PolicyReviewItem[];
  allowlists: {
    allowAnyRecipient: boolean;
    recipients: string[];
    assets: string[];
    assetCaps: Array<{
      contract: string;
      maxCapStroops: string;
      symbol?: string;
    }>;
    protocols: string[];
  };
  operationalState: {
    pausedOnInstall: boolean;
  };
  generatedAt: string;
}

/** Split a newline-delimited draft textarea into trimmed, non-empty entries. */
function parseLineList(value: string): string[] {
  return value
    .split("\n")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** Build a review row for an optional numeric limit field. */
function buildOptionalLimitItem(
  label: string,
  raw: string,
  unit: string,
  disabledLabel: string,
): PolicyReviewItem {
  const isSet = raw.trim().length > 0;
  return {
    label,
    value: isSet ? `${raw} ${unit}` : disabledLabel,
    status: isSet ? "valid" : "disabled",
  };
}

/** Build the validation status block from a `buildPolicyConfig` result. */
function buildValidationSection(
  validation: ReturnType<typeof buildPolicyConfig>,
): PolicyReviewModel["validation"] {
  return {
    ok: validation.ok,
    statusText: validation.ok ? "Valid (Ready for Review)" : "Invalid (Issues Detected)",
    issues: validation.ok ? [] : validation.issues,
  };
}

/** Format the draft's per-transaction and rolling-window spending cap rows. */
function buildSpendingCaps(draft: PolicyDraft): PolicyReviewItem[] {
  return [
    buildOptionalLimitItem(
      "Per-Transaction Cap",
      draft.perTxCap,
      "SAC stroops",
      "Disabled (unrestricted)",
    ),
    buildOptionalLimitItem(
      "Rolling-Window Cap",
      draft.windowCap,
      "SAC stroops",
      "Disabled (unrestricted)",
    ),
    {
      label: "Rolling-Window Duration",
      value: draft.windowSecs.trim()
        ? `${draft.windowSecs} seconds`
        : "86400 seconds (1 day default)",
      status: "valid",
    },
  ];
}

/** Format the draft's dead-man switch inactivity rows. */
function buildInactivityItems(draft: PolicyDraft): PolicyReviewItem[] {
  return [
    buildOptionalLimitItem(
      "Dead-Man Switch Grace",
      draft.dmsGraceSecs,
      "seconds",
      "Disabled (no inactivity enforcement)",
    ),
  ];
}

/** Format the draft's active time-window boundary rows. */
function buildActiveWindowItems(draft: PolicyDraft): PolicyReviewItem[] {
  return [
    {
      label: "Active From (Unix epoch seconds)",
      value: draft.activeFrom.trim() ? draft.activeFrom : "Unrestricted (Genesis)",
    },
    {
      label: "Active Until (Unix epoch seconds)",
      value: draft.activeUntil.trim() ? draft.activeUntil : "Unrestricted (No expiry)",
    },
  ];
}

/** Normalize the draft's recipient, asset, per-asset cap, and protocol allowlists. */
function buildAllowlists(draft: PolicyDraft): PolicyReviewModel["allowlists"] {
  return {
    allowAnyRecipient: draft.allowAnyRecipient,
    recipients: draft.allowAnyRecipient
      ? ["* Any recipient permitted (caps still apply)"]
      : parseLineList(draft.recipients),
    assets: parseLineList(draft.assets),
    assetCaps: (draft.assetCaps || []).map((cap) => ({
      contract: cap.assetContractAddress,
      maxCapStroops: cap.maxCapStroops,
      symbol: cap.symbol,
    })),
    protocols: parseLineList(draft.protocols),
  };
}

/**
 * Builds a strict read-only policy review data model from a form draft.
 *
 * Guarantees:
 * 1. Labeled prominently as `DRAFT - NOT SUBMITTED`.
 * 2. Renders draft parameters, guard ID, network name, and validation status.
 * 3. Contains strictly NO wallet, session, signer, or custodial data.
 * 4. Client-only and read-only: does not execute RPC writes or sign transactions.
 *
 * @param draft - The operator's current policy editor draft.
 * @param guard - Selected guard contract address (falls back to `"Not selected"` when empty).
 * @param network - Active network name (falls back to `"Unknown network"` when empty).
 * @param validationOverride - Optional precomputed `buildPolicyConfig(draft)` result to reuse.
 * @returns The read-only {@link PolicyReviewModel} ready for printable rendering.
 * @example
 * const model = buildPolicyReviewModel(draft, guardAddress, "Testnet");
 * console.log(model.draftLabel, model.validation.statusText);
 */
export function buildPolicyReviewModel(
  draft: PolicyDraft,
  guard: string,
  network: string,
  validationOverride?: ReturnType<typeof buildPolicyConfig>,
): PolicyReviewModel {
  const validation = validationOverride ?? buildPolicyConfig(draft);

  return {
    isDraft: true,
    draftLabel: "DRAFT - NOT SUBMITTED",
    guardAddress: guard || "Not selected",
    network: network || "Unknown network",
    validation: buildValidationSection(validation),
    summary: describeDraft(draft),
    spendingCaps: buildSpendingCaps(draft),
    inactivity: buildInactivityItems(draft),
    activeWindow: buildActiveWindowItems(draft),
    allowlists: buildAllowlists(draft),
    operationalState: {
      pausedOnInstall: draft.paused,
    },
    generatedAt: new Date().toISOString(),
  };
}
