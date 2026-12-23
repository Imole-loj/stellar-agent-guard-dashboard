/**
 * Which guard the operator is looking at, and where that list comes from.
 *
 * The defaults are addresses that already exist on testnet because Phases 1 and 2
 * put them there, and each carries its provenance in the label so an operator can
 * tell evidence apart from a deployment of their own. Nothing about an instance is
 * cached here: only the address, its label and the network it belongs to are
 * remembered, and every number the UI shows is read from the chain on each refresh.
 *
 * Since #22 an operator may hold several guards, so the saved list is namespaced
 * *per network*: a Testnet address and a Mainnet address are never offered in the
 * same list, and a draft or filter remembered for one can never leak into the
 * other. The version-1 key (a single un-namespaced list) is migrated once, on the
 * next load, into the current network's bucket; the legacy key is then removed.
 */

import { NETWORK, PHASE1_ARTIFACT } from "./network.ts";
import {
  decodeVersionedRecord,
  encodeVersionedRecord,
  writeStoredValue,
} from "./versionedStorage.ts";

/** Saved or build-seeded metadata identifying one Stellar Agent Guard contract. */
export interface GuardInstance {
  guard: string;
  label: string;
  /** The network this address belongs to, e.g. `"testnet"` (see `network.ts`). */
  network: string;
  /** ISO-8601 timestamp of when the operator saved this instance. */
  addedAt: string;
  /** Where this address came from, shown in the selector. */
  provenance: string;
}

/**
 * The `addedAt` a build-seeded instance carries. These are not operator-saved;
 * the timestamp is a fixed sentinel so the fixtures stay deterministic rather
 * than reading the clock at import time.
 */
export const KNOWN_INSTANCE_ADDED_AT = "1970-01-01T00:00:00.000Z";

const PHASE2_GUARD_ADDRESS = "CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44";
const DEFAULT_ADDED_PROVENANCE = "Added from this browser.";
const GUARD_LABEL_PREFIX_CHARS = 6;
const GUARD_LABEL_SUFFIX_CHARS = 4;
const UNKNOWN_ADDED_AT = "1970-01-01T00:00:00.000Z";

/**
 * Build a seed entry for a local standalone sandbox guard when configured via
 * `NEXT_PUBLIC_GUARD_CONTRACT_ID`.
 */
function sandboxInstance(): GuardInstance | null {
  const guard = process.env.NEXT_PUBLIC_GUARD_CONTRACT_ID?.trim();
  if (!guard || !looksLikeContractAddress(guard)) return null;
  return {
    guard,
    label: "Local sandbox guard",
    network: NETWORK.name,
    addedAt: KNOWN_INSTANCE_ADDED_AT,
    provenance: "Deployed by scripts/start-local-sandbox.sh on the local standalone network.",
  };
}

const SANDBOX_INSTANCE = sandboxInstance();

/** The build-seeded guard addresses offered as starting points on first load. */
export const KNOWN_INSTANCES: readonly GuardInstance[] = [
  ...(SANDBOX_INSTANCE ? [SANDBOX_INSTANCE] : []),
  {
    guard: PHASE1_ARTIFACT.guard,
    label: "Phase 1 guard",
    network: NETWORK.name,
    addedAt: KNOWN_INSTANCE_ADDED_AT,
    provenance:
      "Phase 1's live instance. Frozen by its own dead-man switch — kept as evidence and deliberately never touched.",
  },
  {
    guard: PHASE2_GUARD_ADDRESS,
    label: "Phase 2 guard",
    network: NETWORK.name,
    addedAt: KNOWN_INSTANCE_ADDED_AT,
    provenance: "Phase 2's enforcement instance: the same artifact, used by the SDK's live tests.",
  },
] as const;

/** Storage key prefix for per-network saved-guard lists (version 2). */
export const INSTANCE_STORAGE_PREFIX = "stellar-agent-guard-dashboard.instances.v2";

/** Schema identifier written inside versioned instance-registry storage envelopes. */
export const INSTANCE_REGISTRY_SCHEMA = "stellar-agent-guard/instance-registry";

/** Current envelope version for the saved-guard registry. */
export const INSTANCE_REGISTRY_VERSION = 2;

/**
 * Derive the per-network storage key for a saved-guard list.
 *
 * @param network - Public network name (e.g. `"testnet"` or `"mainnet"`).
 * @returns Namespaced `localStorage` key for that network.
 * @example
 * instanceStorageKey("testnet"); // "stellar-agent-guard-dashboard.instances.v2.testnet"
 */
export function instanceStorageKey(network: string): string {
  return `${INSTANCE_STORAGE_PREFIX}.${network}`;
}

/**
 * The pre-network-migration key: a single un-namespaced list.
 *
 * Read exactly once, the first time a load finds no v2 entry, and its contents
 * adopted into the current network's bucket. Kept as an exported constant so the
 * migration is unit-testable and the old key is never guessed at.
 */
export const LEGACY_INSTANCE_STORAGE_KEY = "stellar-agent-guard-dashboard.instances.v1";

/** Cap on saved instances, so a bad import cannot grow without bound. */
export const INSTANCE_LIMIT = 50;

/** The subset of `Storage` the store needs, so tests can inject a fake. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

/** Optional overrides specifying which network bucket and storage backend to read or write. */
export interface InstanceLoadOptions {
  /** Which network's bucket to read. Defaults to this build's network. */
  network?: string;
  /** Injected storage; defaults to `localStorage`, `null` on the server. */
  storage?: StorageLike | null;
}

const REGISTRY_MIGRATIONS: Readonly<Record<number, (value: unknown) => unknown>> = {
  0: (value) => value,
  1: (value) => value,
};

function defaultStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function resolve(options?: InstanceLoadOptions): { network: string; storage: StorageLike | null } {
  return {
    network: options?.network ?? NETWORK.name,
    storage: options?.storage === undefined ? defaultStorage() : options.storage,
  };
}

/**
 * Generate a stable, readable default label for a guard address without an operator label.
 *
 * @param guard - Soroban `C…` contract address.
 * @returns Abbreviated display label in the form `"Guard Cxxxxx…xxxx"`.
 * @example
 * defaultGuardLabel("CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44");
 * // "Guard CAPADG…PP44"
 */
export function defaultGuardLabel(guard: string): string {
  return `Guard ${guard.slice(0, GUARD_LABEL_PREFIX_CHARS)}…${guard.slice(-GUARD_LABEL_SUFFIX_CHARS)}`;
}

/**
 * Return the default guard instance selected on a first visit.
 *
 * @returns The first entry in `KNOWN_INSTANCES`.
 */
export function defaultInstance(): GuardInstance {
  return KNOWN_INSTANCES[0]!;
}

/**
 * Return the contract address of the default guard instance.
 *
 * @returns The `guard` address of `defaultInstance()`.
 */
export function defaultGuard(): string {
  return KNOWN_INSTANCES[0]!.guard;
}

/** Coerce an untrusted stored entry into a `GuardInstance`, or reject it. */
function asInstance(value: unknown, network: string): GuardInstance | null {
  if (typeof value !== "object" || value === null) return null;
  const entry = value as Partial<GuardInstance>;
  if (typeof entry.guard !== "string" || !looksLikeContractAddress(entry.guard)) return null;
  return {
    guard: entry.guard,
    label:
      typeof entry.label === "string" && entry.label.trim() !== ""
        ? entry.label
        : defaultGuardLabel(entry.guard),
    // A v1 entry has no network; it belongs to the network this build runs on.
    network: typeof entry.network === "string" && entry.network !== "" ? entry.network : network,
    addedAt:
      typeof entry.addedAt === "string" && entry.addedAt !== "" ? entry.addedAt : UNKNOWN_ADDED_AT,
    provenance:
      typeof entry.provenance === "string" && entry.provenance !== ""
        ? entry.provenance
        : DEFAULT_ADDED_PROVENANCE,
  };
}

function decodeRegistryEnvelope(raw: string) {
  return decodeVersionedRecord({
    raw,
    schema: INSTANCE_REGISTRY_SCHEMA,
    version: INSTANCE_REGISTRY_VERSION,
    migrations: REGISTRY_MIGRATIONS,
    validate: (value): value is unknown[] => Array.isArray(value),
  });
}

function parseList(raw: string, network: string) {
  const decoded = decodeRegistryEnvelope(raw);
  if (!decoded.ok) return decoded;
  const seen = new Set<string>();
  const out: GuardInstance[] = [];
  let migrationSafe = true;
  for (const entry of decoded.value) {
    const instance = asInstance(entry, network);
    if (!instance) {
      migrationSafe = false;
      continue;
    }
    if (seen.has(instance.guard)) continue;
    seen.add(instance.guard);
    out.push(instance);
  }
  return {
    ok: true,
    value: out.slice(0, INSTANCE_LIMIT),
    needsMigration: decoded.needsMigration,
    migrationSafe,
  };
}

type StoredList =
  | { kind: "missing" }
  | { kind: "invalid" }
  | { kind: "valid"; instances: GuardInstance[]; migrationSafe: boolean };

/** The namespaced stored list, preserving invalid and future-version values. */
function readNamespaced(network: string, storage: StorageLike | null): StoredList {
  if (!storage) return { kind: "missing" };
  try {
    const key = instanceStorageKey(network);
    const raw = storage.getItem(key);
    if (raw === null) return { kind: "missing" };
    const parsed = parseList(raw, network);
    if (!parsed.ok) return { kind: "invalid" };
    if (parsed.needsMigration && parsed.migrationSafe) {
      writeStoredValue(
        storage,
        key,
        encodeVersionedRecord(INSTANCE_REGISTRY_SCHEMA, INSTANCE_REGISTRY_VERSION, parsed.value),
      );
    }
    return { kind: "valid", instances: parsed.value, migrationSafe: parsed.migrationSafe };
  } catch {
    return { kind: "invalid" };
  }
}

function writeNamespaced(
  network: string,
  storage: StorageLike | null,
  instances: GuardInstance[],
): boolean {
  return writeStoredValue(
    storage,
    instanceStorageKey(network),
    encodeVersionedRecord(INSTANCE_REGISTRY_SCHEMA, INSTANCE_REGISTRY_VERSION, instances),
  ).ok;
}

function tryWriteNamespaced(
  network: string,
  storage: StorageLike | null,
  instances: GuardInstance[],
): boolean {
  try {
    return writeNamespaced(network, storage, instances);
  } catch {
    return false;
  }
}

/**
 * Adopt the version-1 list into this build's network bucket, once.
 *
 * The v1 list predates the network dimension, so its entries are assigned the
 * *build's* network (`NETWORK.name`) rather than whatever bucket happens to be
 * read first — a testnet-era list must never surface under Mainnet. Migration
 * runs only when the target v2 key is *absent*, so an empty (but present) v2
 * list is a real "the operator removed everything" state and is never re-seeded.
 * The legacy key is removed after the write, so migration cannot run twice.
 */
function migrateLegacy(storage: StorageLike | null): void {
  if (!storage) return;
  let raw: string | null;
  try {
    raw = storage.getItem(LEGACY_INSTANCE_STORAGE_KEY);
  } catch {
    return;
  }
  if (raw === null) return;
  const parsed = decodeRegistryEnvelope(raw);
  if (!parsed.ok) return;
  const legacy = parseList(JSON.stringify(parsed.value), NETWORK.name);
  if (!legacy.ok || !legacy.migrationSafe || legacy.value.length === 0) return;
  if (!writeNamespaced(NETWORK.name, storage, legacy.value)) return;
  try {
    storage.removeItem?.(LEGACY_INSTANCE_STORAGE_KEY);
  } catch {
    // Best-effort: the v2 key now exists, so migration will not run again.
  }
}

/** The stored list for a network, running the one-time v1 migration if needed. */
function readStored(network: string, storage: StorageLike | null): GuardInstance[] {
  const namespaced = readNamespaced(network, storage);
  if (namespaced.kind === "valid") return namespaced.instances;
  if (namespaced.kind === "invalid") return [];
  migrateLegacy(storage);
  const migrated = readNamespaced(network, storage);
  return migrated.kind === "valid" ? migrated.instances : [];
}

/**
 * Load all guard instances for the target network (operator-saved first, then
 * build-seeded `KNOWN_INSTANCES`), de-duplicated by contract address.
 *
 * @param options - Optional network and storage overrides.
 * @returns Combined, de-duplicated array of `GuardInstance` entries.
 * @example
 * const instances = loadInstances({ network: "testnet" });
 */
export function loadInstances(options?: InstanceLoadOptions): GuardInstance[] {
  const { network, storage } = resolve(options);
  const seen = new Set<string>();
  const combined: GuardInstance[] = [];
  // Stored entries come first so an operator's rename of a known instance wins.
  for (const instance of [...readStored(network, storage), ...KNOWN_INSTANCES]) {
    if (seen.has(instance.guard)) continue;
    seen.add(instance.guard);
    combined.push(instance);
  }
  return combined;
}

/** The operator-saved entries only (no known instances), for writes. */
function loadSaved(options?: InstanceLoadOptions): {
  network: string;
  storage: StorageLike | null;
  saved: GuardInstance[];
} {
  const { network, storage } = resolve(options);
  return { network, storage, saved: readStored(network, storage) };
}

function commitSavedAndReload(
  network: string,
  storage: StorageLike | null,
  saved: GuardInstance[],
): GuardInstance[] {
  writeNamespaced(network, storage, saved);
  return loadInstances({ network, storage });
}

/**
 * Load only the operator-saved entries (excluding `KNOWN_INSTANCES`) from storage.
 *
 * Used when taking backups before bulk cleanup. Build-seeded instances that were
 * renamed appear as saved shadow records.
 *
 * @param options - Optional network and storage overrides.
 * @returns Persisted `GuardInstance` entries stored for the selected network.
 * @example
 * const saved = loadSavedInstances({ network: "testnet" });
 */
export function loadSavedInstances(options?: InstanceLoadOptions): GuardInstance[] {
  return loadSaved(options).saved;
}

/**
 * Persist an operator-added guard instance (or update its label if already saved)
 * and return the resulting combined instance list.
 *
 * Build-seeded instances in `KNOWN_INSTANCES` are ignored here because adding
 * does not overwrite constants; use `renameInstance` to create a shadow label.
 *
 * @param guard - Soroban contract address to remember.
 * @param label - Operator display label (falls back to `defaultGuardLabel` when blank).
 * @param options - Optional network and storage overrides.
 * @returns Updated combined list of known and saved guard instances.
 * @example
 * const list = rememberInstance("CBLQLJAG72M4XQRJMQHSKYIFVHQD7LNTNOQH2GRMCMBWMSLBSLTGTJC7", "Treasury");
 */
export function rememberInstance(
  guard: string,
  label: string,
  options?: InstanceLoadOptions,
): GuardInstance[] {
  const trimmed = guard.trim();
  const { network, storage, saved } = loadSaved(options);
  if (isKnownInstance(trimmed)) {
    return loadInstances({ network, storage });
  }
  const labelText = label.trim() === "" ? defaultGuardLabel(trimmed) : label.trim();
  const existing = saved.findIndex((instance) => instance.guard === trimmed);
  if (existing >= 0) {
    saved[existing] = { ...saved[existing]!, label: labelText };
  } else {
    saved.push({
      guard: trimmed,
      label: labelText,
      network,
      addedAt: new Date().toISOString(),
      provenance: DEFAULT_ADDED_PROVENANCE,
    });
  }
  return commitSavedAndReload(network, storage, saved.slice(-INSTANCE_LIMIT));
}

/**
 * Rename a saved or build-seeded guard instance and persist the change.
 *
 * Renaming a build-seeded instance writes a saved shadow entry that takes
 * precedence on load; blank labels are ignored without modifying storage.
 *
 * @param guard - Soroban contract address of the instance to rename.
 * @param label - New display label (ignored when blank after trimming).
 * @param options - Optional network and storage overrides.
 * @returns Updated combined list of known and saved guard instances.
 * @example
 * renameInstance("CBLQLJAG72M4XQRJMQHSKYIFVHQD7LNTNOQH2GRMCMBWMSLBSLTGTJC7", "Vault");
 */
export function renameInstance(
  guard: string,
  label: string,
  options?: InstanceLoadOptions,
): GuardInstance[] {
  const trimmed = guard.trim();
  const nextLabel = label.trim();
  const { network, storage, saved } = loadSaved(options);
  if (nextLabel === "") return loadInstances({ network, storage });
  const index = saved.findIndex((instance) => instance.guard === trimmed);
  if (index >= 0) {
    saved[index] = { ...saved[index]!, label: nextLabel };
  } else {
    const known = KNOWN_INSTANCES.find((instance) => instance.guard === trimmed);
    if (!known) return loadInstances({ network, storage });
    saved.push({
      ...known,
      label: nextLabel,
      provenance: `Renamed from this browser. ${known.provenance}`,
    });
  }
  return commitSavedAndReload(network, storage, saved.slice(-INSTANCE_LIMIT));
}

/**
 * Remove one operator-saved guard instance from storage.
 *
 * Removing a build-seeded instance without a saved shadow is a no-op because
 * `KNOWN_INSTANCES` are build constants.
 *
 * @param guard - Soroban contract address to remove from saved storage.
 * @param options - Optional network and storage overrides.
 * @returns Updated combined list of known and saved guard instances.
 * @example
 * removeInstance("CBLQLJAG72M4XQRJMQHSKYIFVHQD7LNTNOQH2GRMCMBWMSLBSLTGTJC7");
 */
export function removeInstance(guard: string, options?: InstanceLoadOptions): GuardInstance[] {
  const trimmed = guard.trim();
  const { network, storage, saved } = loadSaved(options);
  return commitSavedAndReload(
    network,
    storage,
    saved.filter((instance) => instance.guard !== trimmed),
  );
}

/** What one bulk write did, or failed to do, to the saved list. */
export interface BulkRemovalResult {
  /** False when the stored list could not be written; nothing changed then. */
  ok: boolean;
  /** The saved addresses the write actually removed. */
  removed: string[];
  /** The combined list (known + saved) after the attempt. */
  instances: GuardInstance[];
}

function collectRemovalTargets(guards: readonly string[]): Set<string> {
  const targets = new Set<string>();
  for (const candidate of guards) {
    const trimmed = candidate.trim();
    if (trimmed === "" || isKnownInstance(trimmed)) continue;
    targets.add(trimmed);
  }
  return targets;
}

/**
 * Remove several operator-saved instances in one atomic storage write (issue #302).
 *
 * Trims and de-duplicates addresses, skips build-seeded constants, and reports
 * storage write failures as `{ ok: false }` without throwing.
 *
 * @param guards - Contract addresses selected for removal.
 * @param options - Optional network and storage overrides.
 * @returns Outcome object containing `ok`, the removed addresses, and current instances.
 * @example
 * const result = removeInstances([guardA, guardB]);
 */
export function removeInstances(
  guards: readonly string[],
  options?: InstanceLoadOptions,
): BulkRemovalResult {
  const { network, storage, saved } = loadSaved(options);
  const targets = collectRemovalTargets(guards);
  const removed = saved
    .filter((instance) => targets.has(instance.guard))
    .map((instance) => instance.guard);
  // Nothing selected is saved: report success without touching storage, so an
  // empty or already-applied selection cannot be mistaken for a failed write.
  if (removed.length === 0) {
    return { ok: true, removed: [], instances: loadInstances({ network, storage }) };
  }
  const remaining = saved.filter((instance) => !targets.has(instance.guard));
  if (!tryWriteNamespaced(network, storage, remaining)) {
    return { ok: false, removed: [], instances: loadInstances({ network, storage }) };
  }
  return { ok: true, removed, instances: loadInstances({ network, storage }) };
}

/** What one restore did, or failed to do, to the saved list. */
export interface RegistryRestoreResult {
  /** False when the stored list could not be written; nothing changed then. */
  ok: boolean;
  /** How many captured entries were merged back in. */
  restored: number;
  /** The combined list (known + saved) after the attempt. */
  instances: GuardInstance[];
}

function mergeRestoredInstances(
  entries: readonly GuardInstance[],
  saved: readonly GuardInstance[],
  network: string,
): GuardInstance[] {
  const merged: GuardInstance[] = [];
  const seen = new Set<string>();
  for (const instance of [...entries, ...saved]) {
    if (instance.network !== network) continue;
    if (!looksLikeContractAddress(instance.guard)) continue;
    if (seen.has(instance.guard)) continue;
    seen.add(instance.guard);
    merged.push({ ...instance, network });
  }
  return merged;
}

/**
 * Merge a previously captured list of saved instances back into storage (issue #302).
 *
 * Keeps entries added after the capture, drops foreign-network or malformed
 * addresses, caps the result at `INSTANCE_LIMIT`, and reports write failures
 * without throwing.
 *
 * @param entries - Captured `GuardInstance` records to restore.
 * @param options - Optional network and storage overrides.
 * @returns Outcome object containing `ok`, count of restored entries, and current instances.
 * @example
 * const result = restoreInstances(backup.entries, { network: backup.network });
 */
export function restoreInstances(
  entries: readonly GuardInstance[],
  options?: InstanceLoadOptions,
): RegistryRestoreResult {
  const { network, storage, saved } = loadSaved(options);
  const merged = mergeRestoredInstances(entries, saved, network);
  if (!tryWriteNamespaced(network, storage, merged.slice(0, INSTANCE_LIMIT))) {
    return { ok: false, restored: 0, instances: loadInstances({ network, storage }) };
  }
  const restored = merged.length - saved.length;
  return { ok: true, restored, instances: loadInstances({ network, storage }) };
}

/**
 * Check whether an address belongs to the build-seeded `KNOWN_INSTANCES` list.
 *
 * @param guard - Soroban contract address to check.
 * @returns `true` if `guard` matches a build-seeded instance.
 */
export function isKnownInstance(guard: string): boolean {
  return KNOWN_INSTANCES.some((instance) => instance.guard === guard);
}

/**
 * Look up a guard instance by address across saved and build-seeded entries.
 *
 * @param guard - Soroban contract address to find.
 * @param options - Optional network and storage overrides.
 * @returns Matching `GuardInstance`, or `null` if not present.
 */
export function findInstance(guard: string, options?: InstanceLoadOptions): GuardInstance | null {
  return loadInstances(options).find((instance) => instance.guard === guard) ?? null;
}

/**
 * Check whether a string matches the syntactic shape of a Soroban `C…` contract address.
 *
 * Performs a lightweight regex check without pulling in the full Stellar SDK.
 *
 * @param value - Candidate address text (surrounding whitespace is trimmed).
 * @returns `true` when the trimmed string is `C` followed by 55 base32 characters.
 * @example
 * looksLikeContractAddress("CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44"); // true
 */
export function looksLikeContractAddress(value: string): boolean {
  return /^C[A-Z2-7]{55}$/.test(value.trim());
}
