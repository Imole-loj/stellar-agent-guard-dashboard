"use client";

/**
 * Detecting and fixing a wallet/dashboard network mismatch (issue #97).
 *
 * A Testnet guard address does not exist on Mainnet, and a signature made for
 * one network cannot authorize a transaction on the other — the passphrase is
 * part of the transaction id. So when the console is pointed at Testnet and
 * Freighter is showing Mainnet, the operator has two ways to find out: either
 * every write fails with an unhelpful `tx failed` deep inside Soroban, or the
 * dashboard says what it saw and offers the one action that fixes it.
 *
 * `wallet.ts` has always detected the mismatch on connect and refused to
 * proceed, which is the correct *signing* answer and a poor *operator* answer:
 * it names the problem and stops. This module keeps the refusal — the wallet is
 * still never used for signing while it disagrees — and adds the fix: ask
 * Freighter to switch networks through its API, and fall back to telling the
 * operator exactly which setting to change when the wallet declines, is
 * older than the request API, or was never a Freighter to begin with.
 *
 * The switch request is injectable for the same reason as the rest of the
 * guard library: the branch that matters for safety ("the operator said no, so
 * nothing is signed") has to be testable without a browser extension.
 */

import { NETWORK } from "./network.ts";
import { normalizeWalletNetwork, type FreighterApiModule } from "./walletConnector.ts";

export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
export const PUBLIC_PASSPHRASE = "Public Global Stellar Network ; September 2015";
export const FUTURENET_PASSPHRASE = "Test SDF Future Network ; October 2022";

/** Names Freighter's own API accepts for `requestNetworkAccess`. */
const FREIGHTER_NETWORK_NAMES: Readonly<Record<string, string>> = {
  testnet: "testnet",
  public: "public",
  mainnet: "public",
  futurenet: "futurenet",
};

export interface NetworkMismatch {
  walletNetwork: string;
  walletPassphrase: string;
  targetNetwork: string;
  targetPassphrase: string;
}

const NETWORK_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  public: "Mainnet",
  testnet: "Testnet",
  futurenet: "Futurenet",
  standalone: "Standalone",
};

/**
 * Detect whether the connected wallet's network disagrees with the dashboard target.
 *
 * An empty or unknown wallet passphrase counts as a mismatch: the alternative
 * is treating "we could not tell" as "we agree", which is precisely the
 * assumption that produces a signature over the wrong network id.
 *
 * @param walletPassphrase - Network passphrase reported by the wallet, if any.
 * @param targetPassphrase - Expected dashboard network passphrase (defaults to `NETWORK.passphrase`).
 * @param options - Optional explicit network names for display metadata.
 * @returns Mismatch descriptor when networks differ, or `null` when they match.
 */
export function detectNetworkMismatch(
  walletPassphrase: string | null | undefined,
  targetPassphrase: string = NETWORK.passphrase,
  options: { targetNetwork?: string; walletNetwork?: string | null } = {},
): NetworkMismatch | null {
  const observed = (walletPassphrase ?? "").trim();
  if (observed && observed === targetPassphrase) return null;
  return {
    walletNetwork:
      options.walletNetwork || normalizeWalletNetwork({ passphrase: observed, name: null }).name,
    walletPassphrase: observed,
    targetNetwork: options.targetNetwork ?? NETWORK.name,
    targetPassphrase,
  };
}

/**
 * Resolve a passphrase or bare network name into an operator-facing label.
 *
 * @param value - Network passphrase and optional name hint.
 * @returns Human-readable network label (e.g. `"Testnet"`, `"Mainnet"`, or `"an unknown network"`).
 */
export function networkDisplayName(value: {
  passphrase: string | null | undefined;
  name?: string | null;
}): string {
  const normalized = normalizeWalletNetwork({
    passphrase: value.passphrase ?? null,
    name: value.name ?? null,
  });
  if (normalized.name === "unknown" || normalized.name === "") {
    return "an unknown network";
  }
  return NETWORK_DISPLAY_LABELS[normalized.name] ?? capitalize(normalized.name);
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/**
 * Build the warning bar's headline describing the observed wallet/dashboard mismatch.
 *
 * Built from the observed network rather than a fixed "Mainnet" string: the
 * mismatch also happens in the other direction, and an operator who is on
 * Futurenet does not want to be told they are on Mainnet.
 *
 * @param mismatch - Detected network mismatch metadata.
 * @returns Single-sentence headline for the mismatch banner.
 */
export function describeMismatch(mismatch: NetworkMismatch): string {
  return `Wallet on ${describeWalletNetwork(mismatch)}, dashboard on ${describeDashboardNetwork(mismatch)}.`;
}

/**
 * Explain why signing is blocked while the wallet and dashboard networks disagree.
 *
 * @param mismatch - Detected network mismatch metadata.
 * @returns Operator-facing explanation of the signing refusal and remediation options.
 */
export function mismatchExplanation(mismatch: NetworkMismatch): string {
  return (
    `A signature produced for ${describeWalletNetwork(mismatch)} cannot authorize a call on ` +
    `${describeDashboardNetwork(mismatch)}, so nothing has been sent and no write can be signed ` +
    `until the wallet agrees. Switch the wallet's network, or change this console's target.`
  );
}

function describeWalletNetwork(mismatch: NetworkMismatch): string {
  return networkDisplayName({
    passphrase: mismatch.walletPassphrase,
    name: mismatch.walletNetwork,
  });
}

function describeDashboardNetwork(mismatch: NetworkMismatch): string {
  return networkDisplayName({
    passphrase: mismatch.targetPassphrase,
    name: mismatch.targetNetwork,
  });
}

/**
 * Build the action button label for switching the wallet network.
 *
 * @param mismatch - Detected network mismatch metadata.
 * @returns Action label naming the target dashboard network.
 */
export function switchButtonLabel(mismatch: NetworkMismatch): string {
  return `Switch wallet to ${describeDashboardNetwork(mismatch)}`;
}

/**
 * Return step-by-step manual network-switch instructions when the wallet API cannot switch automatically.
 *
 * @param mismatch - Detected network mismatch metadata.
 * @returns Ordered list of operator instructions.
 */
export function manualSwitchInstructions(mismatch: NetworkMismatch): string[] {
  const target = describeDashboardNetwork(mismatch);
  return [
    `Open your wallet and switch it to ${target}.`,
    `In Freighter: click the network chip at the top of the popup and choose ${target}.`,
    `Reconnect once the wallet shows ${target} — the console re-checks it on connect.`,
  ];
}

// ── The switch request ─────────────────────────────────────────────────────

export type NetworkSwitchOutcome =
  | { kind: "switched"; network: string; passphrase: string }
  | { kind: "already"; network: string; passphrase: string }
  | { kind: "declined"; message: string }
  | { kind: "unsupported"; message: string }
  | { kind: "failed"; message: string };

export interface NetworkSwitchRequest {
  network: string;
}

export interface FreighterNetworkApi {
  requestNetworkAccess?(
    request: NetworkSwitchRequest,
  ): Promise<NetworkSwitchReply | undefined | void>;
  getNetworkDetails(): Promise<{ network?: string; networkPassphrase?: string; error?: unknown }>;
}

export type NetworkSwitchReply =
  | { isChanged?: boolean; isError?: boolean; error?: string | null; message?: string | null }
  | undefined
  | null
  | void;

function resolveFreighterNetworkName(targetNetwork: string): string {
  const normalized = targetNetwork.toLowerCase();
  return FREIGHTER_NETWORK_NAMES[normalized] ?? normalized;
}

async function performNetworkAccessRequest(
  requestNetworkAccess: NonNullable<FreighterNetworkApi["requestNetworkAccess"]>,
  requestedNetwork: string,
): Promise<NetworkSwitchOutcome | null> {
  let reply: NetworkSwitchReply;
  try {
    reply = await requestNetworkAccess({ network: requestedNetwork });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { kind: classifySwitchFailure(message), message };
  }

  const denied = readReplyError(reply);
  return denied ? { kind: classifySwitchFailure(denied), message: denied } : null;
}

async function confirmSwitchedNetwork(
  api: FreighterNetworkApi,
  targetNetwork: string,
  targetPassphrase: string,
): Promise<NetworkSwitchOutcome> {
  try {
    const details = await api.getNetworkDetails();
    const passphrase = (details.networkPassphrase ?? "").trim();
    if (passphrase === targetPassphrase) {
      return { kind: "switched", network: details.network ?? targetNetwork, passphrase };
    }
    // No error, and still the wrong network: the operator dismissed the prompt.
    return {
      kind: "declined",
      message: `Freighter is still on ${networkDisplayName({
        passphrase,
        ...(details.network !== undefined ? { name: details.network } : {}),
      })}. The switch request was not approved.`,
    };
  } catch (error) {
    return {
      kind: "failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Ask Freighter to move to the target network.
 *
 * The reply is not trusted on its own. Freighter's `isError` predates the
 * `isChanged` field and some builds return neither, so the confirmation is the
 * network the wallet reports *after* the request — the only reading that
 * matches what the operator actually sees in the popup.
 *
 * @param options - Wallet API handle and target network parameters.
 * @param options.api - Injected Freighter network API instance, or `null` if unavailable.
 * @param options.targetPassphrase - Expected passphrase after switching (defaults to `NETWORK.passphrase`).
 * @param options.targetNetwork - Target network name (defaults to `NETWORK.name`).
 * @returns Structured outcome indicating whether the switch succeeded, was declined, unsupported, or failed.
 */
export async function requestFreighterNetworkSwitch(options: {
  api: FreighterNetworkApi | null;
  targetPassphrase?: string;
  targetNetwork?: string;
}): Promise<NetworkSwitchOutcome> {
  const targetPassphrase = options.targetPassphrase ?? NETWORK.passphrase;
  const targetNetwork = options.targetNetwork ?? NETWORK.name;
  const api = options.api;
  if (!api) {
    return {
      kind: "unsupported",
      message: "Freighter's network API is not reachable from this page.",
    };
  }
  if (typeof api.requestNetworkAccess !== "function") {
    return {
      kind: "unsupported",
      message:
        "This Freighter build does not expose a network-switch request, so the change has to be made in the wallet itself.",
    };
  }

  const failureOutcome = await performNetworkAccessRequest(
    api.requestNetworkAccess,
    resolveFreighterNetworkName(targetNetwork),
  );
  if (failureOutcome) return failureOutcome;

  return confirmSwitchedNetwork(api, targetNetwork, targetPassphrase);
}

function readReplyError(reply: NetworkSwitchReply): string | null {
  if (!reply || typeof reply !== "object") return null;
  const record = reply as { isError?: boolean; error?: string | null; message?: string | null };
  if (record.isError)
    return record.error || record.message || "Freighter refused the network change.";
  if (typeof record.error === "string" && record.error) return record.error;
  return null;
}

/**
 * Separate "the operator said no" from "something broke".
 *
 * It matters because the two need different follow-ups: one is "click Allow and
 * try again", the other is "check your wallet install", and reporting a
 * declined request as a failure teaches the operator to distrust the button.
 *
 * @param message - Error message returned or thrown by the wallet API.
 * @returns `"declined"` when the message indicates user cancellation, otherwise `"failed"`.
 */
export function classifySwitchFailure(message: string): "declined" | "failed" {
  return /reject|denied|declin|cancel|abort|dismiss/i.test(message) ? "declined" : "failed";
}

/**
 * Format a network-switch outcome into a status tone and operator message.
 *
 * @param outcome - Result from `requestFreighterNetworkSwitch`.
 * @returns UI banner tone and human-readable status text.
 */
export function describeSwitchOutcome(outcome: NetworkSwitchOutcome): {
  tone: "ok" | "warn" | "danger";
  text: string;
} {
  switch (outcome.kind) {
    case "switched":
      return {
        tone: "ok",
        text: `The wallet is now on ${networkDisplayName({
          passphrase: outcome.passphrase,
          name: outcome.network,
        })}. Reconnect to resume signing.`,
      };
    case "already":
      return { tone: "ok", text: "The wallet was already on the right network." };
    case "declined":
      return { tone: "warn", text: `${outcome.message} Nothing was signed.` };
    case "unsupported":
      return { tone: "warn", text: outcome.message };
    case "failed":
      return { tone: "danger", text: `The wallet could not switch networks: ${outcome.message}` };
  }
}

/**
 * Load Freighter's API through the injected loader, returning `null` if unavailable.
 *
 * @param loader - Async factory returning the Freighter API module, or `null`.
 * @returns Loaded `FreighterNetworkApi` instance or `null` when missing/failed.
 */
export async function loadFreighterNetworkApi(
  loader: (() => Promise<FreighterApiModule>) | null,
): Promise<FreighterNetworkApi | null> {
  if (!loader) return null;
  try {
    return (await loader()) as unknown as FreighterNetworkApi;
  } catch {
    return null;
  }
}
