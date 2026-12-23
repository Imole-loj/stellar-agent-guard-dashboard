/**
 * Runtime RPC endpoint selection: presets from `network.ts`, a validated custom
 * endpoint, and per-network scoped persistence (#21).
 *
 * This builds on the existing working configuration in `network.ts` instead of
 * rewriting it: the build-time default is still `NETWORK` (from NEXT_PUBLIC_*),
 * `networkConfigProblem` still refuses mixed networks, and the pinned artifact
 * and passphrase rules are unchanged. What was absent is a runtime choice: the
 * operator can pick testnet, futurenet or the local sandbox preset, or a custom
 * endpoint that passed a 2-second getNetwork ping.
 *
 * Persistence follows the same namespace rule as `guardScoped.ts` drafts: saved
 * custom endpoints live under `...network.v1.endpoint.<network>`, so a custom
 * endpoint probed on futurenet is not visible when testnet config is active.
 * Storage is injectable, best-effort on writes and corruption-tolerant on reads.
 */

import {
  NETWORK,
  NETWORK_PRESETS,
  networkConfigProblem,
  networkPresetById,
  type NetworkConfig,
  type NetworkPresetId,
} from "./network.ts";
import type { StorageLike } from "./instance.ts";

/** Prefix for every network settings key; versioned so a shape change is explicit. */
export const NETWORK_SETTINGS_PREFIX = "stellar-agent-guard-dashboard.network.v1";

/** Key for the active preset/custom selection (not per network; it names the network). */
export const NETWORK_ACTIVE_SELECTION_KEY = `${NETWORK_SETTINGS_PREFIX}.active`;

export type NetworkSelectionId = NetworkPresetId | "custom";

export interface ActiveNetworkSelection {
  presetId: NetworkSelectionId;
  /** Canonical network scope the selection belongs to. */
  network: string;
}

export interface ActiveNetworkState {
  presetId: NetworkSelectionId;
  config: NetworkConfig;
  /** The saved custom endpoint currently selected, or null for a preset. */
  custom: NetworkConfig | null;
}

export interface NetworkSettingsOptions {
  /** Injectable storage; omitted means window.localStorage, null means memory only. */
  storage?: StorageLike | null;
}

/**
 * Canonical network scope key, matching the namespace idea in guardScoped.ts:
 * a futurenet draft and a testnet draft never share a bucket.
 */
export function networkScopeKey(network: string): string {
  const n = String(network ?? "")
    .trim()
    .toLowerCase();
  if (n === "test" || n === "testnet") return "testnet";
  if (n === "futurenet") return "futurenet";
  if (n === "standalone" || n === "local" || n === "localnet") return "local";
  if (n === "mainnet" || n === "public" || n === "pubnet") return "mainnet";
  return n.replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "custom";
}

/** Storage key for one network's saved custom endpoint. */
export function networkEndpointStorageKey(network: string): string {
  return `${NETWORK_SETTINGS_PREFIX}.endpoint.${networkScopeKey(network)}`;
}

function defaultStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function resolveStorage(options?: NetworkSettingsOptions): StorageLike | null {
  return options?.storage === undefined ? defaultStorage() : options.storage;
}

function validConfig(value: unknown): NetworkConfig | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Partial<NetworkConfig>;
  if (
    typeof v.name !== "string" ||
    typeof v.rpcUrl !== "string" ||
    typeof v.passphrase !== "string"
  ) {
    return null;
  }
  const config: NetworkConfig = {
    name: v.name.trim(),
    rpcUrl: v.rpcUrl.trim(),
    passphrase: v.passphrase.trim(),
  };
  return networkConfigProblem(config) ? null : config;
}

/** Read a network's saved custom endpoint, or null when absent/corrupt/invalid. */
export function loadNetworkSettings(
  network: string,
  options?: NetworkSettingsOptions,
): NetworkConfig | null {
  const storage = resolveStorage(options);
  if (!storage) return null;
  try {
    const raw = storage.getItem(networkEndpointStorageKey(network));
    if (raw === null || raw === "") return null;
    const parsed: unknown = JSON.parse(raw);
    return validConfig(parsed);
  } catch {
    return null;
  }
}

/** Save a custom endpoint scoped to its network. Invalid configs are refused. */
export function saveNetworkSettings(
  network: string,
  config: NetworkConfig,
  options?: NetworkSettingsOptions,
): boolean {
  const checked = validConfig(config);
  if (!checked) return false;
  const storage = resolveStorage(options);
  if (!storage) return false;
  try {
    storage.setItem(networkEndpointStorageKey(network), JSON.stringify({ version: 1, ...checked }));
    return true;
  } catch {
    return false;
  }
}

export function saveActiveNetworkSelection(
  selection: ActiveNetworkSelection,
  options?: NetworkSettingsOptions,
): boolean {
  if (selection.presetId !== "custom" && !networkPresetById(selection.presetId)) return false;
  const storage = resolveStorage(options);
  if (!storage) return false;
  try {
    storage.setItem(
      NETWORK_ACTIVE_SELECTION_KEY,
      JSON.stringify({
        version: 1,
        presetId: selection.presetId,
        network: networkScopeKey(selection.network),
      }),
    );
    return true;
  } catch {
    return false;
  }
}

export function loadActiveNetworkSelection(
  options?: NetworkSettingsOptions,
): ActiveNetworkSelection | null {
  const storage = resolveStorage(options);
  if (!storage) return null;
  try {
    const raw = storage.getItem(NETWORK_ACTIVE_SELECTION_KEY);
    if (raw === null || raw === "") return null;
    const parsed = JSON.parse(raw) as Partial<ActiveNetworkSelection>;
    if (parsed.presetId !== "custom" && !networkPresetById(String(parsed.presetId))) return null;
    if (typeof parsed.network !== "string" || parsed.network.trim() === "") return null;
    return {
      presetId: parsed.presetId as NetworkSelectionId,
      network: networkScopeKey(parsed.network),
    };
  } catch {
    return null;
  }
}

function statesEqual(a: ActiveNetworkState, b: ActiveNetworkState): boolean {
  return (
    a.presetId === b.presetId &&
    a.config.name === b.config.name &&
    a.config.rpcUrl === b.config.rpcUrl &&
    a.config.passphrase === b.config.passphrase &&
    (a.custom?.name ?? null) === (b.custom?.name ?? null) &&
    (a.custom?.rpcUrl ?? null) === (b.custom?.rpcUrl ?? null) &&
    (a.custom?.passphrase ?? null) === (b.custom?.passphrase ?? null)
  );
}

function initialNetworkState(): ActiveNetworkState {
  const config: NetworkConfig = {
    name: NETWORK.name,
    rpcUrl: NETWORK.rpcUrl,
    passphrase: NETWORK.passphrase,
  };
  const preset = NETWORK_PRESETS.find(
    (p) => p.rpcUrl === config.rpcUrl && p.passphrase === config.passphrase,
  );
  if (preset) return { presetId: preset.id, config, custom: null };
  return { presetId: "custom", config, custom: { ...config } };
}

const SERVER_NETWORK_STATE: ActiveNetworkState = initialNetworkState();
let activeNetworkState: ActiveNetworkState = SERVER_NETWORK_STATE;
const listeners = new Set<() => void>();

function commitNetworkState(next: ActiveNetworkState): void {
  if (statesEqual(activeNetworkState, next)) return;
  activeNetworkState = next;
  for (const listener of listeners) listener();
}

/** Subscribe to active network changes (for useSyncExternalStore). */
export function subscribeNetworkConfig(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Current active network state on the client. */
export function getActiveNetworkState(): ActiveNetworkState {
  return activeNetworkState;
}

/** Stable server snapshot: the build-time default, used during SSR/hydration. */
export function getServerNetworkState(): ActiveNetworkState {
  return SERVER_NETWORK_STATE;
}

/** Current active endpoint config (rpcUrl, passphrase, name). */
export function getActiveNetworkConfig(): NetworkConfig {
  return activeNetworkState.config;
}

/**
 * Options passed to RPC/SDK client initialization. `expectedNetwork` carries the
 * selected network name into the client init boundary (SDK interlock for #21;
 * the vendored SDK 0.1.1 has no endpoint-switcher parameter of its own yet, so
 * this is the single place the option is produced and handed to our client
 * wrapper, where mixed configs are refused before a client is created).
 */
export interface NetworkClientInitOptions {
  rpcUrl: string;
  networkPassphrase: string;
  expectedNetwork: string;
  allowHttp: boolean;
}

export function networkClientInitOptions(
  config: NetworkConfig = getActiveNetworkConfig(),
): NetworkClientInitOptions {
  const problem = networkConfigProblem(config);
  if (problem) throw new Error(`Invalid network configuration: ${problem}`);
  return {
    rpcUrl: config.rpcUrl,
    networkPassphrase: config.passphrase,
    expectedNetwork: config.name,
    allowHttp: config.rpcUrl.startsWith("http://"),
  };
}

/** Restore the saved selection and custom endpoint from storage (best effort). */
export function hydrateNetworkConfig(options?: NetworkSettingsOptions): ActiveNetworkState {
  const selection = loadActiveNetworkSelection(options);
  if (!selection) return activeNetworkState;
  if (selection.presetId !== "custom") {
    const preset = networkPresetById(selection.presetId);
    if (!preset) return activeNetworkState;
    commitNetworkState({
      presetId: preset.id,
      config: { name: preset.name, rpcUrl: preset.rpcUrl, passphrase: preset.passphrase },
      custom: null,
    });
    return activeNetworkState;
  }
  const endpoint = loadNetworkSettings(selection.network, options);
  if (!endpoint) return activeNetworkState;
  commitNetworkState({ presetId: "custom", config: endpoint, custom: endpoint });
  return activeNetworkState;
}

/** Select a preset atomically: one state swap, one notification, one saved selection. */
export function selectNetworkPreset(
  presetId: NetworkPresetId,
  options?: NetworkSettingsOptions,
): NetworkConfig | null {
  const preset = networkPresetById(presetId);
  if (!preset) return null;
  const config: NetworkConfig = {
    name: preset.name,
    rpcUrl: preset.rpcUrl,
    passphrase: preset.passphrase,
  };
  commitNetworkState({ presetId: preset.id, config, custom: null });
  saveActiveNetworkSelection({ presetId: preset.id, network: preset.name }, options);
  return config;
}

/**
 * Select a validated custom endpoint. It is saved under the network the endpoint
 * reported, then the active selection is saved, then state swaps once.
 */
export function selectCustomEndpoint(
  config: NetworkConfig,
  options?: NetworkSettingsOptions,
): boolean {
  const checked = validConfig(config);
  if (!checked) return false;
  saveNetworkSettings(checked.name, checked, options);
  saveActiveNetworkSelection({ presetId: "custom", network: checked.name }, options);
  commitNetworkState({ presetId: "custom", config: checked, custom: checked });
  return true;
}
