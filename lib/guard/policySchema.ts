/**
 * Versioned JSON export/import for a complete guard policy configuration,
 * so operators can reproduce a deployment across staging, testnet, and
 * production instead of re-typing every field by hand.
 *
 * Amounts are encoded as decimal strings, never a JS `number` -- narrowing
 * an `i128` cap to a `number` would lose precision on exactly the values a
 * spend cap exists to compare. This matches the convention already used by
 * `per_asset_caps` / `max_cap_stroops` in assetCapsCsv.ts.
 *
 * NAMING NOTE (flagged for maintainer review): the on-disk field is named
 * `denied_recipients` to match this feature's issue text verbatim, but it
 * actually holds the *allowlist* of recipients enforced by the contract
 * (`PolicyConfig.recipients`, paired with `allow_any_recipient`) -- there is
 * no denylist concept anywhere in the policy model. The field name is kept
 * literal to the issue on purpose; renaming it to something accurate (e.g.
 * `allowed_recipients`) is a one-line follow-up once a maintainer confirms
 * it, since changing an on-disk schema key is a breaking change for anyone
 * who already exported a policy under the current name.
 */

import { z } from "zod";
import { Address } from "@stellar/stellar-sdk";
import type { PolicyConfig } from "stellar-agent-guard-sdk";
import {
  buildPolicyConfig,
  draftFromConfig,
  type FieldIssue,
  type PolicyDraft,
} from "./policyForm.ts";
import { validateAssetCapOverrides, type AssetCapOverride } from "./assetCapsCsv.ts";
import { NETWORK } from "./network.ts";

/** The only on-disk schema version this build reads and writes. */
export const POLICY_SCHEMA_VERSION = 2 as const;

// ---------------------------------------------------------------------------
// On-disk shape (version 2)
// ---------------------------------------------------------------------------

/** The portable, operator-editable representation of a complete guard policy. */
export interface PolicyExportV2 {
  version: 2;
  /** Public network name; prevents applying a portable file to the wrong network. */
  network: string;
  max_amount_per_tx: string;
  window_cap: string;
  window_seconds: string;
  dead_man_switch_seconds: string;
  allowed_protocols: Array<{ contract: string; functions: string[] | null }>;
  /** See NAMING NOTE above: this is the recipient allowlist, not a denylist. */
  denied_recipients: string[];
  per_asset_caps: Array<{
    asset_contract_address: string;
    max_cap_stroops: string;
    symbol: string;
  }>;
  assets: string[];
  allow_any_recipient: boolean;
  active_from: string;
  active_until: string;
  paused: boolean;
}

// ---------------------------------------------------------------------------
// Zod schema
// ---------------------------------------------------------------------------

function isValidAddress(value: string): boolean {
  try {
    Address.fromString(value);
    return true;
  } catch {
    return false;
  }
}

function addressField(label: string) {
  return z.string().refine(isValidAddress, { message: `${label} is not a valid Stellar address` });
}

function contractAddressField(label: string) {
  return addressField(label).refine((value) => value.startsWith("C"), {
    message: `${label} must be a Stellar contract address (C…)`,
  });
}

function accountAddressField(label: string) {
  return addressField(label).refine((value) => value.startsWith("G"), {
    message: `${label} must be a Stellar account address (G…)`,
  });
}

function isNonNegativeIntegerString(value: string): boolean {
  return /^\d*$/.test(value);
}

function isPositiveAssetCapStroops(value: string): boolean {
  return (
    /^\d+$/.test(value) && BigInt(value) > 0n && BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER)
  );
}

const protocolRuleSchema = z.object({
  contract: contractAddressField("allowed_protocols contract"),
  functions: z
    .array(z.string().min(1, "allowed_protocols function name cannot be blank"))
    .nullable(),
});

const assetCapEntrySchema = z.object({
  asset_contract_address: contractAddressField("per_asset_caps asset_contract_address"),
  max_cap_stroops: z.string().refine(isPositiveAssetCapStroops, {
    message:
      "per_asset_caps max_cap_stroops must be a positive whole number not exceeding i128 max",
  }),
  symbol: z.string().min(1, "per_asset_caps symbol is required"),
});

const amountFieldSchema = z.string().refine(isNonNegativeIntegerString, {
  message:
    "amount must be a non-negative whole number of units (digits only), blank to disable; maximum i128 value",
});

/** Zod validator for the complete version 2 on-disk export shape. */
export const policyExportSchemaV2 = z.object({
  version: z.number().refine((value) => value === POLICY_SCHEMA_VERSION, {
    message: `Unknown schema version; this build only supports version ${POLICY_SCHEMA_VERSION}`,
  }),
  network: z.string().min(1, "network is required"),
  max_amount_per_tx: amountFieldSchema,
  window_cap: amountFieldSchema,
  window_seconds: amountFieldSchema,
  dead_man_switch_seconds: amountFieldSchema,
  allowed_protocols: z.array(protocolRuleSchema),
  denied_recipients: z.array(accountAddressField("denied_recipients")),
  per_asset_caps: z.array(assetCapEntrySchema),
  assets: z.array(contractAddressField("assets")),
  allow_any_recipient: z.boolean(),
  active_from: amountFieldSchema,
  active_until: amountFieldSchema,
  paused: z.boolean(),
});

type ValidatedPolicyExport = z.infer<typeof policyExportSchemaV2>;

// ---------------------------------------------------------------------------
// Path formatting -- turns zod's issue.path into "per_asset_caps[0].symbol"
// rather than a bare array, so an operator can find the exact broken field.
// ---------------------------------------------------------------------------

/** One validation error located by its dotted/indexed path in the exported JSON. */
export interface PolicyImportIssue {
  path: string;
  message: string;
}

function renderPathSegment(segment: PropertyKey): string {
  // JSON has no symbol keys, so this branch is unreachable in practice;
  // handled defensively since zod's issue.path type is PropertyKey[].
  return typeof segment === "symbol" ? segment.toString() : String(segment);
}

function formatPath(path: ReadonlyArray<PropertyKey>): string {
  return path.reduce<string>((acc, segment) => {
    if (typeof segment === "number") return `${acc}[${segment}]`;
    const rendered = renderPathSegment(segment);
    return acc === "" ? rendered : `${acc}.${rendered}`;
  }, "");
}

/** Maps a draft validation field name to its on-disk JSON field name. */
const IMPORT_PATHS: Readonly<Record<keyof PolicyDraft, string>> = {
  perTxCap: "max_amount_per_tx",
  windowCap: "window_cap",
  windowSecs: "window_seconds",
  assets: "assets",
  assetCaps: "per_asset_caps",
  recipients: "denied_recipients",
  allowAnyRecipient: "allow_any_recipient",
  protocols: "allowed_protocols",
  activeFrom: "active_from",
  activeUntil: "active_until",
  paused: "paused",
  dmsGraceSecs: "dead_man_switch_seconds",
};

function formatDraftIssues(issues: readonly FieldIssue[]): PolicyImportIssue[] {
  return issues.map((issue) => ({
    path: IMPORT_PATHS[issue.field],
    message: issue.message,
  }));
}

// ---------------------------------------------------------------------------
// Export: PolicyConfig + asset caps + network -> PolicyExportV2 -> JSON text
// ---------------------------------------------------------------------------

function renderAmount(value: bigint): string {
  return value === 0n ? "" : value.toString();
}

/**
 * Build the version 2 on-disk policy object from a contract-ready config.
 *
 * Zero `bigint` caps become blank strings, matching the draft convention where
 * blank means "disabled" rather than an explicit zero.
 *
 * @param config - Validated policy configuration to serialize.
 * @param assetCaps - Client-side per-asset cap overrides to include in the file.
 * @param network - Public network name recorded in the file (defaults to the active network).
 * @returns The plain, JSON-serializable version 2 policy object.
 */
export function policyToExport(
  config: PolicyConfig,
  assetCaps: AssetCapOverride[],
  network: string = NETWORK.name,
): PolicyExportV2 {
  return {
    version: POLICY_SCHEMA_VERSION,
    network,
    max_amount_per_tx: renderAmount(config.per_tx_cap),
    window_cap: renderAmount(config.window_cap),
    window_seconds: renderAmount(config.window_secs),
    dead_man_switch_seconds: renderAmount(config.dms_grace_secs),
    allowed_protocols: config.protocols.map((rule) => ({
      contract: rule.contract,
      functions: rule.fns,
    })),
    denied_recipients: config.recipients,
    per_asset_caps: assetCaps.map((row) => ({
      asset_contract_address: row.assetContractAddress,
      max_cap_stroops: row.maxCapStroops,
      symbol: row.symbol,
    })),
    assets: config.assets,
    allow_any_recipient: config.allow_any_recipient,
    active_from: renderAmount(config.active_from),
    active_until: renderAmount(config.active_until),
    paused: config.paused,
  };
}

/**
 * Serialize a policy configuration as pretty-printed JSON with a trailing newline,
 * matching the convention used by `exportAssetCapsJson`.
 *
 * @param config - Validated policy configuration to serialize.
 * @param assetCaps - Client-side per-asset cap overrides to include in the file.
 * @param network - Public network name recorded in the file (defaults to the active network).
 * @returns The complete export file text.
 */
export function exportPolicyToJson(
  config: PolicyConfig,
  assetCaps: AssetCapOverride[],
  network: string = NETWORK.name,
): string {
  return `${JSON.stringify(policyToExport(config, assetCaps, network), null, 2)}\n`;
}

/**
 * Build a filesystem-safe timestamped filename for a policy export.
 *
 * @param now - Timestamp to render (defaults to the current time).
 * @returns A name of the form `YYYY-MM-DDTHH-mm-ss-sssZ.guard-policy.json`.
 */
export function policyExportFilename(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  return `${stamp}.guard-policy.json`;
}

/** Either the export file text plus filename, or the field-level reasons it was refused. */
export type PolicyExportOutcome =
  { ok: true; json: string; filename: string } | { ok: false; issues: FieldIssue[] };

function validateDraftForExport(
  draft: PolicyDraft,
): { ok: true; config: PolicyConfig } | { ok: false; issues: FieldIssue[] } {
  const assetCapIssues: FieldIssue[] = validateAssetCapOverrides(draft.assetCaps).map(
    (message) => ({
      field: "assetCaps",
      message,
    }),
  );
  const built = buildPolicyConfig(draft);
  if (!built.ok || assetCapIssues.length > 0) {
    const baseIssues = built.ok ? [] : built.issues;
    return { ok: false, issues: [...baseIssues, ...assetCapIssues] };
  }
  return { ok: true, config: built.config };
}

/**
 * Validate an operator's draft and, if valid, produce the export file text and
 * filename in one call. Asset-cap overrides are checked here in addition to
 * `buildPolicyConfig`, which does not validate them on its own.
 *
 * @param draft - The form draft to validate and export.
 * @param network - Public network name recorded in the file (defaults to the active network).
 * @returns The serialized export and filename, or every field-level validation issue.
 * @example
 * const outcome = exportPolicyDraft(draft);
 * if (outcome.ok) download(outcome.json, outcome.filename);
 */
export function exportPolicyDraft(
  draft: PolicyDraft,
  network: string = NETWORK.name,
): PolicyExportOutcome {
  const validated = validateDraftForExport(draft);
  if (!validated.ok) return validated;

  return {
    ok: true,
    json: exportPolicyToJson(validated.config, draft.assetCaps, network),
    filename: policyExportFilename(),
  };
}

// ---------------------------------------------------------------------------
// Import: JSON text -> PolicyExportV2 (validated for the active network) -> PolicyDraft
// ---------------------------------------------------------------------------

function parseAmount(value: string): bigint {
  return value === "" ? 0n : BigInt(value);
}

/** Either a validated editor draft or the JSON-path-level reasons the file was refused. */
export type PolicyImportResult =
  { ok: true; draft: PolicyDraft } | { ok: false; issues: PolicyImportIssue[] };

function parsePolicyJson(
  source: string,
): { ok: true; data: ValidatedPolicyExport } | { ok: false; issues: PolicyImportIssue[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return { ok: false, issues: [{ path: "", message: "The JSON file is not valid JSON" }] };
  }

  const result = policyExportSchemaV2.safeParse(parsed);
  if (!result.success) {
    return {
      ok: false,
      issues: result.error.issues.map((issue) => ({
        path: formatPath(issue.path),
        message: issue.message,
      })),
    };
  }

  return { ok: true, data: result.data };
}

function networkMismatchIssue(
  fileNetwork: string,
  expectedNetwork: string,
): PolicyImportIssue | null {
  if (fileNetwork === expectedNetwork) return null;
  return {
    path: "network",
    message:
      `This file targets "${fileNetwork}", but the dashboard is configured for "${expectedNetwork}". ` +
      "Switch networks or import a matching export.",
  };
}

function configFromExport(data: ValidatedPolicyExport): PolicyConfig {
  return {
    per_tx_cap: parseAmount(data.max_amount_per_tx),
    window_cap: parseAmount(data.window_cap),
    window_secs: parseAmount(data.window_seconds),
    dms_grace_secs: parseAmount(data.dead_man_switch_seconds),
    assets: data.assets,
    protocols: data.allowed_protocols.map((rule) => ({
      contract: rule.contract,
      fns: rule.functions,
    })),
    recipients: data.denied_recipients,
    allow_any_recipient: data.allow_any_recipient,
    active_from: parseAmount(data.active_from),
    active_until: parseAmount(data.active_until),
    paused: data.paused,
  };
}

function draftFromExport(config: PolicyConfig, data: ValidatedPolicyExport): PolicyDraft {
  const draft = draftFromConfig(config);
  draft.assetCaps = data.per_asset_caps.map((row) => ({
    assetContractAddress: row.asset_contract_address,
    maxCapStroops: row.max_cap_stroops,
    symbol: row.symbol,
  }));
  return draft;
}

/**
 * Parse a policy export file back into an editor draft, checking the schema
 * version, field shapes, active network, and cross-field policy rules before
 * returning anything the UI could stage.
 *
 * @param source - Raw text of the `.guard-policy.json` file.
 * @param expectedNetwork - Active public network the file must target (defaults to `NETWORK.name`).
 * @returns The validated draft, or every validation issue with its JSON path.
 * @example
 * const result = importPolicyFromJson(fileText);
 * if (result.ok) setDraft(result.draft);
 */
export function importPolicyFromJson(
  source: string,
  expectedNetwork: string = NETWORK.name,
): PolicyImportResult {
  const parsed = parsePolicyJson(source);
  if (!parsed.ok) return parsed;

  const mismatch = networkMismatchIssue(parsed.data.network, expectedNetwork);
  if (mismatch) return { ok: false, issues: [mismatch] };

  const draft = draftFromExport(configFromExport(parsed.data), parsed.data);
  const built = buildPolicyConfig(draft);
  if (!built.ok) return { ok: false, issues: formatDraftIssues(built.issues) };

  return { ok: true, draft };
}
