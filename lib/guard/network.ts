import { GUARD_WASM_HASH } from "stellar-agent-guard-sdk";

/**
 * Network + artifact constants, and the one canonical wording for the
 * enforcement boundary.
 *
 * The dashboard holds no secrets and no configuration that changes *what* it
 * deploys: the artifact's hash and byte length, and the boundary statement it
 * displays, are fixed constants, so nothing the UI says about the guard can
 * silently diverge from what the guard actually does. The only values a build can
 * move are *where* it looks — which RPC endpoint, which passphrase, and which
 * instance to read the pinned bytes from — and those default to public testnet.
 */

import type { RpcHealthFailure, RpcHealthResult, RpcProbeOptions } from "../rpc/timeouts.ts";
import {
  DIAGNOSTIC_REDACTED,
  RPC_PROBE_TIMEOUT_MS,
  buildReadDiagnostic,
  probeRpcHealth,
  redactDiagnosticText,
  sanitizeEndpointOrigin,
} from "../rpc/timeouts.ts";

export { DIAGNOSTIC_REDACTED, sanitizeEndpointOrigin, redactDiagnosticText, buildReadDiagnostic };
export type { ReadDiagnostic } from "../rpc/timeouts.ts";

/** Named RPC endpoint constants: one source for the presets, the build default and the UI. */
export const TESTNET_RPC_URL = "https://soroban-testnet.stellar.org";
export const FUTURENET_RPC_URL = "https://rpc-futurenet.stellar.org";
export const LOCAL_RPC_URL = "http://localhost:8000/soroban/rpc";

export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
export const FUTURENET_PASSPHRASE = "Test SDF Future Network ; October 2022";
export const LOCAL_PASSPHRASE = "Standalone Network ; February 2017";

/**
 * The canonical public Stellar testnet: the defaults, and the network the pinned
 * artifact is published on.
 */
export const TESTNET = {
  name: "testnet",
  rpcUrl: TESTNET_RPC_URL,
  passphrase: TESTNET_PASSPHRASE,
} as const;

export type NetworkPresetId = "testnet" | "futurenet" | "local";

export interface NetworkPreset {
  id: NetworkPresetId;
  label: string;
  name: string;
  rpcUrl: string;
  passphrase: string;
}

/**
 * RPC endpoint presets. This is the single constants export the configure UI and
 * WalletBar both read (#21, coordinated with #6): the endpoint URLs are the named
 * constants above, never repeated literals in components.
 */
export const NETWORK_PRESETS: readonly NetworkPreset[] = [
  {
    id: "testnet",
    label: "Stellar Testnet",
    name: "testnet",
    rpcUrl: TESTNET_RPC_URL,
    passphrase: TESTNET_PASSPHRASE,
  },
  {
    id: "futurenet",
    label: "Stellar Futurenet",
    name: "futurenet",
    rpcUrl: FUTURENET_RPC_URL,
    passphrase: FUTURENET_PASSPHRASE,
  },
  {
    id: "local",
    label: "Local Sandbox",
    name: "local",
    rpcUrl: LOCAL_RPC_URL,
    passphrase: LOCAL_PASSPHRASE,
  },
] as const;

export function networkPresetById(id: string): NetworkPreset | undefined {
  return NETWORK_PRESETS.find((preset) => preset.id === id);
}

export function networkPresetForPassphrase(passphrase: string): NetworkPreset | undefined {
  const kind = passphraseKind(passphrase);
  return NETWORK_PRESETS.find((preset) =>
    preset.id === "local" ? kind === "standalone" : kind === preset.id,
  );
}

/** Canonical storage/display name for a passphrase (preset name when known). */
export function canonicalNetworkNameForPassphrase(passphrase: string): string {
  const preset = networkPresetForPassphrase(passphrase);
  if (preset) return preset.name;
  return (
    resolveNetworkNameFromPassphrase(passphrase)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "custom"
  );
}

/**
 * The network this build talks to.
 *
 * Defaults to public testnet. `scripts/start-local-sandbox.sh` points a
 * development build at a local standalone node instead, through the three
 * `NEXT_PUBLIC_*` values it writes into `.env.local`. The passphrase has to move
 * together with the RPC URL — a signature produced for one network cannot
 * authorize on another — which is exactly what the wallet check in
 * `components/GuardProvider.tsx` reports when they disagree.
 *
 * These are public endpoints, never secrets, which is why they are the only thing
 * in this file that a build may override.
 */
export interface NetworkConfig {
  name: string;
  rpcUrl: string;
  passphrase: string;
}

type KnownNetworkKind = "testnet" | "mainnet" | "futurenet" | "standalone";

const MAINNET_PASSPHRASE = "Public Global Stellar Network ; September 2015";
const SECRET_ENDPOINT_QUERY_RE =
  /(?:^|[_-])(token|secret|key|apikey|api_key|auth|password|passwd|pwd|sig|signature|bearer|credential|private_key|jwt|session|hmac|access_token|refresh_token|client_secret)(?:$|[_-])/i;

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1"
  );
}

function passphraseKind(passphrase: string): KnownNetworkKind | null {
  if (passphrase === TESTNET.passphrase) return "testnet";
  if (passphrase === MAINNET_PASSPHRASE) return "mainnet";
  if (passphrase === FUTURENET_PASSPHRASE) return "futurenet";
  if (/standalone|local/i.test(passphrase)) return "standalone";
  return null;
}

function networkNameKind(name: string): KnownNetworkKind | null {
  const normalized = name.trim().toLowerCase();
  if (normalized === "testnet" || normalized === "test") return "testnet";
  if (normalized === "mainnet" || normalized === "public" || normalized === "pubnet") {
    return "mainnet";
  }
  if (normalized === "futurenet") return "futurenet";
  if (normalized === "standalone" || normalized === "local" || normalized === "localnet") {
    return "standalone";
  }
  return null;
}

function endpointHostKind(hostname: string): KnownNetworkKind | null {
  const host = hostname.toLowerCase();
  if (isLoopbackHostname(host)) return "standalone";
  if (host.includes("testnet")) return "testnet";
  if (host.includes("futurenet")) return "futurenet";
  if (
    host === "soroban.stellar.org" ||
    host === "horizon.stellar.org" ||
    host.includes("mainnet") ||
    host.includes("pubnet")
  ) {
    return "mainnet";
  }
  return null;
}

/**
/**
 * Validate one RPC endpoint URL without choosing a network: https (or plain http
 * on loopback for the local sandbox), no userinfo, no secret-bearing query
 * parameters. Returns `null` when valid or a short, secret-free reason.
 */
export function rpcEndpointProblem(rawUrlInput: string): string | null {
  const rawUrl = typeof rawUrlInput === "string" ? rawUrlInput.trim() : "";
  if (rawUrl === "") return "The RPC endpoint is empty.";
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "The RPC endpoint is not a valid URL.";
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    /^[^:/?#]+:\/\/([^/?#]*)/.exec(rawUrl)?.[1]?.includes("@")
  ) {
    return "The RPC endpoint must not contain a username, password or `@` in the host.";
  }
  if (parsed.protocol !== "https:") {
    if (!(parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname))) {
      return "The RPC endpoint must use https:// (plain http is only allowed on localhost).";
    }
  }
  for (const [paramName, paramValue] of parsed.searchParams.entries()) {
    if (SECRET_ENDPOINT_QUERY_RE.test(paramName) || /^S[A-Z0-9]{55}$/.test(paramValue.trim())) {
      return "The RPC endpoint must not carry secret-bearing query parameters.";
    }
  }
  return null;
}

/**
 * Validate a network configuration and refuse mixed networks (#790).
 *
 * Returns `null` when valid or a short, secret-free reason when not. The
 * dashboard talks to one network at a time: an RPC endpoint, network name and
 * network passphrase must agree, because a transaction or signature built for
 * one network cannot be authorized on another. Endpoint URLs must be https (or
 * plain http on loopback for the local sandbox), carry no userinfo, and carry
 * no secret-bearing query parameters.
 */
export function networkConfigProblem(config: NetworkConfig): string | null {
  const name = typeof config.name === "string" ? config.name.trim() : "";
  if (name === "") return "The network name is empty.";
  if (name.length > 64 || /[\u0000-\u001f\u007f]/.test(name)) {
    return "The network name contains control characters or is too long.";
  }

  const passphrase = typeof config.passphrase === "string" ? config.passphrase.trim() : "";
  if (passphrase === "") return "The network passphrase is empty.";
  if (passphrase.length > 256 || /[\u0000-\u001f\u007f]/.test(passphrase)) {
    return "The network passphrase contains control characters or is too long.";
  }

  const urlProblem = rpcEndpointProblem(config.rpcUrl);
  if (urlProblem) return urlProblem;
  const parsed = new URL(config.rpcUrl.trim());

  const nameKind = networkNameKind(name);
  const passKind = passphraseKind(passphrase);
  const hostKind = endpointHostKind(parsed.hostname);
  const kinds = [nameKind, passKind, hostKind].filter(
    (kind): kind is KnownNetworkKind => kind !== null,
  );
  if (new Set(kinds).size > 1) {
    return "Network configuration mixes networks: the name, passphrase and RPC endpoint must all belong to the same network.";
  }
  return null;
}

/** Alias for callers that expect a `validate*` helper returning `null` when valid. */
export function validateNetworkConfig(config: NetworkConfig): string | null {
  return networkConfigProblem(config);
}

/** Throwing form of `networkConfigProblem` for startup and write-boundary checks. */
export function assertNetworkConfig(config: NetworkConfig): NetworkConfig {
  const problem = networkConfigProblem(config);
  if (problem) throw new Error(`Invalid network configuration: ${problem}`);
  return {
    name: config.name.trim(),
    rpcUrl: config.rpcUrl.trim(),
    passphrase: config.passphrase.trim(),
  };
}

/** Resolve optional overrides against testnet defaults and validate the result. */
export function resolveNetworkConfig(
  overrides: { [K in keyof NetworkConfig]?: string | undefined } = {},
): NetworkConfig {
  const config: NetworkConfig = {
    name: overrides.name ?? TESTNET.name,
    rpcUrl: overrides.rpcUrl ?? TESTNET.rpcUrl,
    passphrase: overrides.passphrase ?? TESTNET.passphrase,
  };
  return assertNetworkConfig(config);
}

function envOverride(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== "" ? value : undefined;
}

/**
 * The network this build talks to, validated at module load.
 *
 * Defaults to public testnet. `scripts/start-local-sandbox.sh` points a
 * development build at a local standalone node instead, through the three
 * `NEXT_PUBLIC_*` values it writes into `.env.local`. The passphrase has to move
 * together with the RPC URL — a signature produced for one network cannot
 * authorize on another, so a mixed configuration is rejected here (#790)
 * instead of being used silently.
 */
export const NETWORK: Readonly<NetworkConfig> = resolveNetworkConfig({
  name: envOverride(process.env.NEXT_PUBLIC_NETWORK_NAME),
  rpcUrl: envOverride(process.env.NEXT_PUBLIC_RPC_URL),
  passphrase: envOverride(process.env.NEXT_PUBLIC_NETWORK_PASSPHRASE),
});

/**
 * Phase 1's instance on public testnet: where the pinned artifact is published,
 * and therefore where those bytes are read from when nothing overrides it.
 */
export const TESTNET_ARTIFACT_SOURCE = "CAYJZT4XH5SWDXNR7MZJCCUBIDAT2KZDDUTZ7OZQEMKCPJGD4P3X4CU7";

/**
 * The Phase 1 artifact — the only WASM this dashboard will ever deploy.
 *
 * `wasmHash` is the SHA-256 the ledger reports for Phase 1's instance, and
 * `wasmBytes` is its byte length. The deploy flow fetches those exact bytes off
 * the chain and refuses to proceed unless the hash matches, so a "real deploy"
 * from this UI can only ever produce an instance of the artifact Phase 1 proved.
 *
 * The hash itself is deliberately *not* written here: it comes from the SDK's
 * `GUARD_WASM_HASH`, which is the shared home for this constant across repos.
 * Verification goes through the SDK's `verifyGuardWasm()` too, so there is one
 * source rather than a copy that can rot. A contract release changes the value
 * in an SDK release, and this dashboard picks it up by bumping the dependency.
 *
 * `guard` is the instance those bytes are *read from* — Phase 1's address on
 * public testnet. The local sandbox moves it to the instance it deploys locally,
 * because a standalone network has no Phase 1 instance to read. The pin itself is
 * not overridable: whatever the source is, its bytes must hash to `wasmHash` and
 * measure `wasmBytes`, or the deploy is refused.
 */
export const PHASE1_ARTIFACT = {
  guard: process.env.NEXT_PUBLIC_ARTIFACT_SOURCE_CONTRACT_ID ?? TESTNET_ARTIFACT_SOURCE,
  token: "CBLQLJAG72M4XQRJMQHSKYIFVHQD7LNTNOQH2GRMCMBWMSLBSLTGTJC7",
  wasmHash: GUARD_WASM_HASH,
  wasmBytes: 39673,
} as const;

/**
 * A known-existing testnet account used only as the *source* of read-only
 * simulations. Reads need some account to supply a sequence number; the value
 * chosen cannot affect the result, because a read-only simulation mutates
 * nothing and the source is never charged.
 */
export const READ_SOURCE_FALLBACK = "GD5S5O2MZ6FSMFH6QILG37KSQNRVR3RPSWBTTV4JOUJ7J6TWLLL5LAVS";

/**
 * The enforcement boundary, in the one wording the whole project shares.
 *
 * This is the exact framing required for this project, reproduced verbatim here
 * so the UI, the README and SPEC.md cannot drift apart on it. It is deliberately
 * stated in the same paragraph as the capability claim rather than appended as a
 * caveat somewhere else: the limitation is a property of the platform, not an
 * apology.
 */
export const ENFORCEMENT_SCOPE_STATEMENT =
  "Full recipient/amount enforcement — spend caps, allowlists, per-transaction limits — is " +
  "native and automatic for SAC token transfers (`transfer`/`transfer_from`), since these are " +
  "the calls whose arguments the Soroban auth context exposes for inspection. For other " +
  "Soroban contract calls made by the guarded account (arbitrary DEX/lending/protocol calls), " +
  "the policy engine still enforces window and pause state, but per-call amount/recipient " +
  "limits are not yet enforced — extending fine-grained enforcement to arbitrary calls is " +
  "tracked as a v2 item, not implied as already covered.";

/** Hard ceiling on the deploy salt input, mirrored from the contract's expectations. */
export const SALT_BYTES = 32;

/** Documented maximum concurrent fleet probe requests during refresh. */
export const DEFAULT_FLEET_PROBE_CONCURRENCY = 5;

/**
 * Return candidate Soroban RPC endpoints in their configured priority order.
 *
 * @param urls - Candidate Soroban RPC endpoint URLs.
 * @returns Ordered list of RPC endpoint URLs.
 */
export async function getHealthyRpcEndpoints(urls: string[]): Promise<string[]> {
  return urls;
}

// ── Endpoint health panel copy (issue #346) ─────────────────────────────

/**
 * The sentence the health panel repeats beside every state.
 *
 * It exists to stop a reachability read being read as a guard read: "the
 * provider answered" and "the contract is healthy" are different claims, and
 * only the second one is any use in an incident — which is exactly when this
 * panel is looked at.
 */
export const RPC_HEALTH_CAVEAT =
  "Endpoint reachability only: this says nothing about a guard's on-chain state.";

export interface RpcHealthCopy {
  /** Which pill treatment the panel uses for this state. */
  tone: "ok" | "warn";
  /** The short line beside the endpoint origin. */
  label: string;
  /** One sentence explaining the state in the operator's terms. */
  headline: string;
}

/**
 * Format an endpoint probe result into consistent operator-facing health copy.
 *
 * Latency is reported for both successes and timeouts so operators know how long
 * a probe waited before deciding whether to retry or switch endpoints.
 *
 * @param result - Outcome of probing the RPC endpoint.
 * @returns UI tone, latency label, and single-sentence headline.
 */
export function describeRpcHealth(result: RpcHealthResult): RpcHealthCopy {
  if (result.ok) {
    return {
      tone: "ok",
      label: `reachable · ${result.latencyMs} ms`,
      headline: `The endpoint answered “${result.status}”.`,
    };
  }
  const headline: Record<RpcHealthFailure, string> = {
    timeout: "The endpoint did not answer in time.",
    malformed: "The endpoint answered, but not in the shape this console reads.",
    unavailable: "The endpoint answered with an error status.",
    network: "The endpoint could not be reached from this browser.",
  };
  return {
    tone: "warn",
    label: `unreachable · ${result.latencyMs} ms`,
    headline: headline[result.failure],
  };
}

// ── Centralized endpoint redaction (#507) ────────────────────────────────

/**
 * Redact userinfo credentials (passwords/tokens) and query-string parameter values from an endpoint URL.
 *
 * Covers embedded credentials in `http(s)://user:pass@host` and query tokens `?token=...&apiKey=...`.
 * Malformed or non-URL strings are safely sanitized with regex token redaction without throwing.
 *
 * @param endpoint - Raw endpoint URL string.
 * @returns Sanitized URL string with credentials and query values replaced by `DIAGNOSTIC_REDACTED`.
 */
export function redactEndpointUrl(endpoint: string): string {
  if (!endpoint || typeof endpoint !== "string") return "";
  return String(endpoint)
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, `$1${DIAGNOSTIC_REDACTED}@`)
    .replace(/([?&][^=\s&#]+)=[^\s&#]*/g, `$1=${DIAGNOSTIC_REDACTED}`);
}

/**
 * Return an endpoint string suitable for clipboard copy actions, guaranteed to have all credentials redacted.
 *
 * @param endpoint - Raw endpoint URL string.
 * @returns Redacted endpoint URL safe for clipboard sharing.
 */
export function safeCopyEndpoint(endpoint: string): string {
  return redactEndpointUrl(endpoint);
}

// ── Read-only endpoint probing (#506) ────────────────────────────────────

export interface ReadOnlyProbeSuccess {
  ok: true;
  endpointOrigin: string;
  latencyMs: number;
  passphrase: string;
  protocolVersion: number;
  networkName: string;
}

export interface ReadOnlyProbeFailure {
  ok: false;
  endpointOrigin: string;
  latencyMs: number;
  failure: "timeout" | "malformed" | "unavailable" | "network";
  detail: string;
}

export type ReadOnlyProbeResult = ReadOnlyProbeSuccess | ReadOnlyProbeFailure;

/**
 * Map a Stellar network passphrase to a human-readable network label.
 *
 * @param passphrase - Stellar network passphrase string.
 * @returns Display label (`"Testnet"`, `"Mainnet"`, `"Futurenet"`, `"Standalone"`, `"Custom Network"`, or `"Unknown Network"`).
 */
export function resolveNetworkNameFromPassphrase(passphrase: string): string {
  const p = (passphrase ?? "").trim();
  if (p === TESTNET.passphrase) return "Testnet";
  if (p === "Public Global Stellar Network ; September 2015") return "Mainnet";
  if (p === "Test SDF Future Network ; October 2022") return "Futurenet";
  if (p.toLowerCase().includes("standalone") || p.toLowerCase().includes("local"))
    return "Standalone";
  return p ? "Custom Network" : "Unknown Network";
}

function buildProbeFailure(
  endpointOrigin: string,
  latencyMs: number,
  failure: ReadOnlyProbeFailure["failure"],
  detail: string,
): ReadOnlyProbeFailure {
  return { ok: false, endpointOrigin, latencyMs, failure, detail };
}

async function parseGetNetworkResponse(
  response: Response,
  endpointOrigin: string,
  latencyMs: number,
): Promise<ReadOnlyProbeResult> {
  if (!response.ok) {
    return buildProbeFailure(
      endpointOrigin,
      latencyMs,
      "unavailable",
      `the endpoint answered HTTP ${response.status}`,
    );
  }
  const payload = (await response.json().catch(() => null)) as {
    error?: { message?: unknown };
    result?: { passphrase?: unknown; protocolVersion?: unknown };
  } | null;
  if (!payload || typeof payload !== "object") {
    return buildProbeFailure(
      endpointOrigin,
      latencyMs,
      "malformed",
      "the endpoint answered, but not with valid JSON",
    );
  }
  if (payload.error) {
    return buildProbeFailure(
      endpointOrigin,
      latencyMs,
      "malformed",
      redactDiagnosticText(String(payload.error.message ?? "RPC error")),
    );
  }
  const result = payload.result;
  if (!result || typeof result !== "object" || typeof result.passphrase !== "string") {
    return buildProbeFailure(
      endpointOrigin,
      latencyMs,
      "malformed",
      "the endpoint answered, but not with a valid getNetwork result",
    );
  }

  return {
    ok: true,
    endpointOrigin,
    latencyMs,
    passphrase: result.passphrase,
    protocolVersion: Number(result.protocolVersion ?? 0),
    networkName: resolveNetworkNameFromPassphrase(result.passphrase),
  };
}

function classifyProbeError(
  error: unknown,
  endpointOrigin: string,
  latencyMs: number,
  timeoutMs: number,
  aborted: boolean,
): ReadOnlyProbeFailure {
  if (aborted) {
    return buildProbeFailure(
      endpointOrigin,
      latencyMs,
      "timeout",
      `no answer within ${timeoutMs}ms`,
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return buildProbeFailure(endpointOrigin, latencyMs, "network", redactDiagnosticText(message));
}

/**
 * Probe a documented read endpoint (`getNetwork`) to verify reachability, latency, and network identity.
 *
 * This operation is strictly read-only and non-custodial:
 * - It queries Soroban RPC JSON-RPC `getNetwork`.
 * - It never signs, submits, or persists anything as chain state.
 * - Round-trip latency is timed and network identity (passphrase and protocol version) is extracted.
 * - Credentials in the endpoint URL or error message are strictly redacted.
 *
 * @param endpoint - Soroban RPC URL to probe.
 * @param options - Optional timeout, clock, and `fetch` implementation overrides.
 * @returns Structured probe outcome with latency and either network identity or failure details.
 */
export async function probeReadOnlyEndpoint(
  endpoint: string,
  options: RpcProbeOptions = {},
): Promise<ReadOnlyProbeResult> {
  const endpointOrigin = sanitizeEndpointOrigin(endpoint);
  const timeoutMs = options.timeoutMs ?? RPC_PROBE_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const doFetch: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = now();
  const elapsed = (): number => Math.max(0, now() - started);

  try {
    const response = await doFetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getNetwork" }),
      signal: controller.signal,
    });
    return await parseGetNetworkResponse(response, endpointOrigin, elapsed());
  } catch (error) {
    return classifyProbeError(
      error,
      endpointOrigin,
      elapsed(),
      timeoutMs,
      controller.signal.aborted,
    );
  } finally {
    clearTimeout(timer);
  }
}

// ── Endpoint setting roles explanation (#508) ───────────────────────────

export const ENDPOINT_ROLES = {
  readOnly: {
    role: "Read-Only RPC Endpoint",
    description:
      "Used exclusively for non-custodial queries: telemetry feeds, guard status inspection, " +
      "simulation, and ledger event verification. It holds no keys, cannot authorize transactions, " +
      "and consumes no network fees.",
  },
  writeNetwork: {
    role: "Write Network (Wallet Network)",
    description:
      "The network domain where your connected wallet (e.g., Freighter) signs and broadcasts transactions " +
      "(deployments, policy updates, emergency freeze). Changing the read endpoint does not alter the " +
      "wallet's write network or signature destination.",
  },
} as const;

/**
 * Return plain-language descriptions contrasting the read-only RPC endpoint and the wallet write network.
 *
 * @returns Descriptions for `readOnlyRole` and `writeRole`.
 */
export function explainEndpointRoles(): {
  readOnlyRole: string;
  writeRole: string;
} {
  return {
    readOnlyRole: ENDPOINT_ROLES.readOnly.description,
    writeRole: ENDPOINT_ROLES.writeNetwork.description,
  };
}

// ── Read-only endpoint failover rehearsal (#503) ────────────────────────

export type RehearsalCheckName = "network_identity" | "bounded_health_read" | "bounded_ledger_read";

export interface RehearsalCheckResult {
  check: RehearsalCheckName;
  label: string;
  ok: boolean;
  latencyMs: number;
  detail: string;
}

export interface FailoverRehearsalOptions extends RpcProbeOptions {
  /** Expected network passphrase; defaults to `NETWORK.passphrase`. */
  expectedPassphrase?: string;
}

export interface FailoverRehearsalResult {
  /** Safe origin of the candidate alternate endpoint (credentials stripped). */
  candidateOrigin: string;
  /** Expected network name for the active console. */
  expectedNetwork: string;
  /** True only when all read-only checks passed and network identity matched. */
  ready: boolean;
  /** Always false: rehearsal never promotes the candidate endpoint automatically. */
  promoted: false;
  /** Always false: rehearsal never issues writes or wallet transactions. */
  issuedWrites: false;
  /** Per-check results in deterministic order. */
  checks: RehearsalCheckResult[];
  /** Operator-facing summary of the rehearsal outcome. */
  summary: string;
}

async function probeBoundedLatestLedger(
  endpoint: string,
  options: RpcProbeOptions = {},
): Promise<RehearsalCheckResult> {
  const timeoutMs = options.timeoutMs ?? RPC_PROBE_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const doFetch: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = now();
  const elapsed = (): number => Math.max(0, now() - started);

  try {
    const response = await doFetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestLedger" }),
      signal: controller.signal,
    });
    const latencyMs = elapsed();
    if (!response.ok) {
      return {
        check: "bounded_ledger_read",
        label: "Bounded ledger read (getLatestLedger)",
        ok: false,
        latencyMs,
        detail: `HTTP ${response.status}`,
      };
    }
    const payload: unknown = await response.json().catch(() => null);
    if (!payload || typeof payload !== "object") {
      return {
        check: "bounded_ledger_read",
        label: "Bounded ledger read (getLatestLedger)",
        ok: false,
        latencyMs,
        detail: "Invalid JSON response",
      };
    }
    const rpcErr = (payload as { error?: { message?: unknown } }).error;
    if (rpcErr) {
      return {
        check: "bounded_ledger_read",
        label: "Bounded ledger read (getLatestLedger)",
        ok: false,
        latencyMs,
        detail: redactDiagnosticText(String(rpcErr.message ?? "RPC error")),
      };
    }
    const result = (payload as { result?: { sequence?: unknown } }).result;
    const sequence = result?.sequence;
    if (typeof sequence !== "number" || !Number.isFinite(sequence) || sequence <= 0) {
      return {
        check: "bounded_ledger_read",
        label: "Bounded ledger read (getLatestLedger)",
        ok: false,
        latencyMs,
        detail: "Missing valid ledger sequence in response",
      };
    }
    return {
      check: "bounded_ledger_read",
      label: "Bounded ledger read (getLatestLedger)",
      ok: true,
      latencyMs,
      detail: `Latest ledger #${sequence} (${latencyMs} ms)`,
    };
  } catch (error) {
    const latencyMs = elapsed();
    if (controller.signal.aborted) {
      return {
        check: "bounded_ledger_read",
        label: "Bounded ledger read (getLatestLedger)",
        ok: false,
        latencyMs,
        detail: `Timed out after ${timeoutMs}ms`,
      };
    }
    const msg = error instanceof Error ? error.message : String(error);
    return {
      check: "bounded_ledger_read",
      label: "Bounded ledger read (getLatestLedger)",
      ok: false,
      latencyMs,
      detail: redactDiagnosticText(msg),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Rehearse failing over to an alternate RPC endpoint using strictly read-only,
 * bounded JSON-RPC probes (`getNetwork`, `getHealth`, `getLatestLedger`).
 *
 * Never promotes the candidate endpoint automatically, never alters wallet
 * network settings, and never signs or submits transactions.
 */
export async function rehearseEndpointFailover(
  candidateEndpoint: string,
  options: FailoverRehearsalOptions = {},
): Promise<FailoverRehearsalResult> {
  const candidateOrigin = sanitizeEndpointOrigin(candidateEndpoint);
  const expectedPassphrase = options.expectedPassphrase ?? NETWORK.passphrase;
  const expectedNetwork = resolveNetworkNameFromPassphrase(expectedPassphrase);

  const probeOpts: RpcProbeOptions = {
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  };

  if (candidateOrigin === "unrecognised-endpoint") {
    const invalidCheck = (check: RehearsalCheckName, label: string): RehearsalCheckResult => ({
      check,
      label,
      ok: false,
      latencyMs: 0,
      detail: "Invalid or unrecognised endpoint URL",
    });
    return {
      candidateOrigin,
      expectedNetwork,
      ready: false,
      promoted: false,
      issuedWrites: false,
      checks: [
        invalidCheck("network_identity", "Network identity (getNetwork)"),
        invalidCheck("bounded_health_read", "Bounded health read (getHealth)"),
        invalidCheck("bounded_ledger_read", "Bounded ledger read (getLatestLedger)"),
      ],
      summary: "Rehearsal failed: invalid candidate endpoint URL. Active endpoint unchanged.",
    };
  }

  const [networkProbe, healthProbe, ledgerCheck] = await Promise.all([
    probeReadOnlyEndpoint(candidateEndpoint, probeOpts),
    probeRpcHealth(candidateEndpoint, probeOpts),
    probeBoundedLatestLedger(candidateEndpoint, probeOpts),
  ]);

  let identityCheck: RehearsalCheckResult;
  if (!networkProbe.ok) {
    identityCheck = {
      check: "network_identity",
      label: "Network identity (getNetwork)",
      ok: false,
      latencyMs: networkProbe.latencyMs,
      detail: networkProbe.detail,
    };
  } else if (networkProbe.passphrase !== expectedPassphrase) {
    identityCheck = {
      check: "network_identity",
      label: "Network identity (getNetwork)",
      ok: false,
      latencyMs: networkProbe.latencyMs,
      detail: `Network mismatch: endpoint is ${networkProbe.networkName}, expected ${expectedNetwork}`,
    };
  } else {
    identityCheck = {
      check: "network_identity",
      label: "Network identity (getNetwork)",
      ok: true,
      latencyMs: networkProbe.latencyMs,
      detail: `Verified ${networkProbe.networkName} (protocol v${networkProbe.protocolVersion})`,
    };
  }

  const healthCheck: RehearsalCheckResult = healthProbe.ok
    ? {
        check: "bounded_health_read",
        label: "Bounded health read (getHealth)",
        ok: true,
        latencyMs: healthProbe.latencyMs,
        detail: `Status “${healthProbe.status}” (${healthProbe.latencyMs} ms)`,
      }
    : {
        check: "bounded_health_read",
        label: "Bounded health read (getHealth)",
        ok: false,
        latencyMs: healthProbe.latencyMs,
        detail: healthProbe.detail,
      };

  const checks = [identityCheck, healthCheck, ledgerCheck];
  const ready = checks.every((c) => c.ok);
  const summary = ready
    ? `Candidate ${candidateOrigin} passed all ${checks.length} read-only checks for ${expectedNetwork}. Active endpoint was not promoted.`
    : `Candidate ${candidateOrigin} failed ${checks.filter((c) => !c.ok).length} of ${checks.length} read-only checks. Active endpoint was not promoted.`;

  return {
    candidateOrigin,
    expectedNetwork,
    ready,
    promoted: false,
    issuedWrites: false,
    checks,
    summary,
  };
}

// ── Custom RPC endpoint probe (#21) ─────────────────────────────────────

/** How long a custom endpoint gets to answer the getNetwork ping. */
export const ENDPOINT_PING_TIMEOUT_MS = 2_000;

export interface CustomEndpointProbeOptions {
  /** Injected for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Injected clock for latency in tests. */
  now?: () => number;
  /** Defaults to ENDPOINT_PING_TIMEOUT_MS (2 seconds). */
  timeoutMs?: number;
}

export type CustomEndpointProbeResult =
  | { ok: true; config: NetworkConfig; latencyMs: number }
  | {
      ok: false;
      error: string;
      failure:
        "invalid-url" | "timeout" | "unavailable" | "malformed" | "network" | "mixed-network";
    };

/**
 * Validate a custom RPC endpoint and ping it with the read-only getNetwork
 * method before it can be saved (#21). A malformed or unsafe URL fails before
 * any fetch, and the ping is bounded to ENDPOINT_PING_TIMEOUT_MS (2 seconds).
 * The passphrase the endpoint reports must agree with its host and the derived
 * network name; a mixed answer is refused here, not silently saved.
 */
export async function probeCustomEndpoint(
  rawUrl: string,
  options: CustomEndpointProbeOptions = {},
): Promise<CustomEndpointProbeResult> {
  const urlProblem = rpcEndpointProblem(rawUrl);
  if (urlProblem) return { ok: false, error: urlProblem, failure: "invalid-url" };
  const rpcUrl = rawUrl.trim();
  const timeoutMs = options.timeoutMs ?? ENDPOINT_PING_TIMEOUT_MS;
  const result = await probeReadOnlyEndpoint(rpcUrl, {
    timeoutMs,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  if (!result.ok) {
    const error =
      result.failure === "timeout"
        ? `The endpoint did not answer within ${timeoutMs / 1000} seconds.`
        : result.failure === "unavailable"
          ? `The endpoint is unreachable: ${result.detail}`
          : `The endpoint is not a usable Soroban RPC: ${result.detail}`;
    return { ok: false, error, failure: result.failure };
  }
  const config: NetworkConfig = {
    name: canonicalNetworkNameForPassphrase(result.passphrase),
    rpcUrl,
    passphrase: result.passphrase,
  };
  const mixed = networkConfigProblem(config);
  if (mixed) return { ok: false, error: mixed, failure: "mixed-network" };
  return { ok: true, config, latencyMs: result.latencyMs };
}
