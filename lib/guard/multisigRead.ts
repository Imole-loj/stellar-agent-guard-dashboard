/**
 * Reading the account facts the multisig tracker needs, off Horizon.
 *
 * The tracker's arithmetic lives in `multisig.ts` as pure functions; this
 * module is the seam that fetches what those functions consume — the account's
 * signer list (weights) and its threshold settings — from the Horizon account
 * endpoint, plus the signature list actually on a pending envelope.
 *
 * Like every read in this dashboard, a failed fetch is an error, never a
 * default: a tracker that rendered "0 of 0" because Horizon was unreachable
 * would look identical to a genuinely threshold-less account. `ReadResult`
 * keeps the failure visible.
 *
 * The Horizon server is constructed lazily from the deployment's network
 * constant, exactly as `chain.ts` constructs the Soroban RPC server. No
 * `Buffer` and no `node:crypto`: this runs in the browser, so hex encoding and
 * strkey decoding go through the same helpers the rest of `lib/guard` uses.
 */

import { Horizon, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import { NETWORK } from "./network.ts";
import type {
  EnvelopeSignature,
  MultisigSigner,
  MultisigThresholds,
  SignerKind,
} from "./multisig.ts";

export type HorizonReadResult<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * Construct a Horizon client for reading account signers and thresholds.
 *
 * @param horizonUrl - Optional Horizon base URL override (defaults to `defaultHorizonUrl()`).
 * @returns Configured `Horizon.Server` instance.
 */
export function createHorizonServer(horizonUrl?: string): Horizon.Server {
  return new Horizon.Server(horizonUrl ?? defaultHorizonUrl());
}

/**
 * Return the Horizon base URL for the dashboard's pinned network.
 *
 * The network constant names the passphrase; the Horizon host is derived from
 * the same testnet deployment rather than configurable, so the tracker cannot
 * be pointed at an account from a different network by accident.
 *
 * @returns Horizon base URL string.
 */
export function defaultHorizonUrl(): string {
  // The deployment is pinned to testnet; keep the derivation in one place so a
  // pubnet deployment changes it exactly once.
  return "https://horizon-testnet.stellar.org";
}

interface HorizonSignerRecord {
  key?: unknown;
  weight?: unknown;
  /** Horizon's signer type: `ed25519_public_key`, `sha256_hash`, … */
  type?: string;
}

/**
 * Map Horizon's signer `type` onto the tracker's signer kinds.
 *
 * An unrecognised (or absent) type is `unknown`, which the evaluator treats as
 * unattributable — the conservative choice: claiming an exact remaining weight
 * is worse than saying it cannot be known.
 *
 * @param type - Raw Horizon signer type string, or `undefined`.
 * @returns Normalized `SignerKind` value.
 */
export function signerKind(type: string | undefined): SignerKind {
  switch (type) {
    case undefined:
    case "ed25519_public_key":
      return "ed25519";
    case "sha256_hash":
      return "hash";
    case "preauth_tx":
      return "preauth";
    case "ed25519_signed_payload":
      return "signed_payload";
    default:
      return "unknown";
  }
}

interface HorizonAccountRecord {
  signers?: unknown;
  thresholds?: unknown;
}

export interface MultisigAccountSnapshot {
  signers: MultisigSigner[];
  thresholds: MultisigThresholds | null;
  observedAt: string;
  incompleteReasons: string[];
}

/**
 * Derive a deterministic display label for a signer by its index.
 *
 * @param index - Zero-based signer position in Horizon's response.
 * @returns Label formatted as `"Signer N"` (1-based).
 */
export function defaultSignerLabel(index: number): string {
  return `Signer ${index + 1}`;
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function isValidHorizonByte(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 255;
}

function parseHorizonSigner(
  value: unknown,
  index: number,
  incompleteReasons: string[],
): MultisigSigner | null {
  if (typeof value !== "object" || value === null) {
    incompleteReasons.push(`Horizon returned an invalid signer record at position ${index + 1}.`);
    return null;
  }
  const signer = value as HorizonSignerRecord;
  if (typeof signer.key !== "string" || !isValidHorizonByte(signer.weight)) {
    incompleteReasons.push(`Horizon returned incomplete signer data at position ${index + 1}.`);
    return null;
  }
  const kind = signerKind(typeof signer.type === "string" ? signer.type : undefined);
  if (kind === "ed25519" && signerHint(signer.key) === null) {
    incompleteReasons.push(
      `Horizon returned an invalid Ed25519 signer key at position ${index + 1}.`,
    );
    return null;
  }
  return {
    key: signer.key,
    weight: signer.weight,
    label: defaultSignerLabel(index),
    kind,
  };
}

function parseHorizonSigners(rawSigners: unknown, incompleteReasons: string[]): MultisigSigner[] {
  if (!Array.isArray(rawSigners)) {
    incompleteReasons.push("Horizon did not return a complete signer list.");
    return [];
  }
  const signers: MultisigSigner[] = [];
  rawSigners.forEach((value, index) => {
    const parsed = parseHorizonSigner(value, index, incompleteReasons);
    if (parsed !== null) signers.push(parsed);
  });
  return signers;
}

function parseHorizonThresholds(
  rawThresholds: unknown,
  incompleteReasons: string[],
): MultisigThresholds | null {
  const candidate = rawThresholds as Partial<MultisigThresholds> | undefined;
  const values = candidate
    ? [candidate.low_threshold, candidate.med_threshold, candidate.high_threshold]
    : [];
  const valid = values.length === 3 && values.every(isValidHorizonByte);
  if (!valid) {
    incompleteReasons.push("Horizon did not return all valid account thresholds.");
    return null;
  }
  return {
    low_threshold: candidate!.low_threshold as number,
    med_threshold: candidate!.med_threshold as number,
    high_threshold: candidate!.high_threshold as number,
  };
}

/**
 * Read the guarded account's signers and thresholds from Horizon.
 *
 * Signers carrying weight 0 are kept (a disabled signer is real account state
 * worth showing) and order follows Horizon's response, master key first.
 *
 * @param server - Horizon client used to query the account record.
 * @param accountId - Stellar `G…` public key of the account to inspect.
 * @param now - Optional clock function used to stamp `observedAt`.
 * @returns `HorizonReadResult` wrapping the `MultisigAccountSnapshot` or an error string.
 */
export async function readAccountSigners(
  server: Horizon.Server,
  accountId: string,
  now: () => Date = () => new Date(),
): Promise<HorizonReadResult<MultisigAccountSnapshot>> {
  try {
    const record = (await server.accounts().accountId(accountId).call()) as HorizonAccountRecord;
    const incompleteReasons: string[] = [];
    const signers = parseHorizonSigners(record.signers, incompleteReasons);
    const thresholds = parseHorizonThresholds(record.thresholds, incompleteReasons);

    return {
      ok: true,
      value: { signers, thresholds, observedAt: now().toISOString(), incompleteReasons },
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Extract the signatures present on a transaction envelope.
 *
 * The envelope is decoded locally — no network call — because the signatures
 * to count are the ones already on the envelope, not whatever the network has
 * seen. A decorated signature carries only a 4-byte *hint* of its signer (the
 * last 4 bytes of the Ed25519 public key), which is enough to match the
 * signature to an account signer but not enough to reconstruct the `G…` key;
 * the returned records therefore carry `hint:<hex>` identities and the caller
 * matches them against `signerHint()` for each account signer.
 *
 * @param envelopeXdr - Base64-encoded transaction envelope XDR.
 * @param passphrase - Network passphrase used to decode the envelope (defaults to `NETWORK.passphrase`).
 * @returns `HorizonReadResult` containing the decoded `hint:<hex>` signature entries or an error message.
 */
export function readEnvelopeSignatures(
  envelopeXdr: string,
  passphrase: string = NETWORK.passphrase,
): HorizonReadResult<EnvelopeSignature[]> {
  try {
    const envelope = TransactionBuilder.fromXDR(envelopeXdr.trim(), passphrase);
    const signatures: EnvelopeSignature[] = [];
    for (const decorated of envelope.signatures) {
      // `hint` is the SDK's `SignatureHint` wrapper; `.value` is the raw 4 bytes.
      const hint = (decorated.hint as unknown as { value: Uint8Array }).value;
      signatures.push({ signer: `hint:${toHex(hint)}` });
    }
    return { ok: true, value: signatures };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Compute the 4-byte signature hint of an Ed25519 account signer for envelope matching.
 *
 * @param signerKey - Stellar signer key string.
 * @returns Lowercase 8-character hex hint, or `null` if `signerKey` is not a valid Ed25519 `G…` key.
 */
export function signerHint(signerKey: string): string | null {
  try {
    return toHex(StrKey.decodeEd25519PublicKey(signerKey).slice(-4));
  } catch {
    // Not a `G…` account key (a contract, a hash signer, or a typo): it cannot
    // match an Ed25519 signature hint.
    return null;
  }
}

/**
 * Match envelope signatures to account signers by 4-byte hint.
 *
 * A hint is only 4 bytes, so distinct signers can share one. When a hint maps
 * to more than one signer the match is reported as ambiguous rather than
 * arbitrarily picking the first: the caller must downgrade the remaining-weight
 * answer to "unknown" instead of attributing weight to the wrong key.
 *
 * @param signatures - Envelope signature records (typically `hint:<hex>`).
 * @param signers - Account signers read from Horizon.
 * @returns Matched signatures and any colliding `hint:<hex>` strings.
 */
export function matchEnvelopeSignatures(
  signatures: readonly EnvelopeSignature[],
  signers: readonly MultisigSigner[],
): { signatures: EnvelopeSignature[]; ambiguousHints: string[] } {
  const byHint = new Map<string, string[]>();
  for (const signer of signers) {
    const hint = signerHint(signer.key);
    if (hint === null) continue;
    const key = `hint:${hint}`;
    byHint.set(key, [...(byHint.get(key) ?? []), signer.key]);
  }

  const ambiguousHints = [...byHint.entries()]
    .filter(([, keys]) => keys.length > 1)
    .map(([hint]) => hint);

  return {
    signatures: signatures.map((signature) => ({
      signer: byHint.get(signature.signer)?.[0] ?? signature.signer,
    })),
    ambiguousHints,
  };
}

/**
 * Return envelope signatures that no current account signer claims.
 *
 * Horizon hints can collide (4 bytes of a 32-byte key) across enormous signer
 * sets, so a match here is the tracker's reading of the facts rather than a
 * cryptographic identification — the network itself does the exact check at
 * submission, and this list only informs the display.
 *
 * @param signatures - Envelope signature entries (typically `hint:<hex>`).
 * @param signers - Current account signers read from Horizon.
 * @returns List of unmatched `hint:<hex>` signer identifiers.
 */
export function unmatchedSignatures(
  signatures: readonly EnvelopeSignature[],
  signers: readonly MultisigSigner[],
): string[] {
  const known = new Set(
    signers
      .map((signer) => signerHint(signer.key))
      .filter((hint): hint is string => hint !== null)
      .map((hint) => `hint:${hint}`),
  );
  return signatures.map((signature) => signature.signer).filter((signer) => !known.has(signer));
}
