/**
 * Which of the three policy states a guard is in, derived from one live read.
 *
 * There are three states, not two, and the third one is the point of this module:
 * `unknown` is what an unreadable `status()` looks like, and it is not the same
 * as `default-deny`. Reading `no policy` off a failed read is how a dashboard
 * ends up claiming a safe state it never read, which SPEC §4's "no
 * default-on-failure" rule forbids.
 *
 * Nothing here caches: the answer is a pure function of the `ReadResult` the
 * snapshot carries, so it changes the moment a re-read returns a different
 * value. A revoke performed in another tab, or by the operator's own agent, is
 * therefore reflected by the next poll with no local flag to keep in step — the
 * same derived-from-truth discipline the configurator's "Load installed" draft
 * follows.
 */

import type { GuardStatus } from "stellar-agent-guard-sdk";
import type { ReadResult } from "./chain.ts";

/**
 * `unknown` — `status()` has not been read, or the read failed.
 * `installed` — a policy is in force.
 * `default-deny` — no policy is stored, so every call is refused (`no_policy`).
 */
export type PolicyState = "unknown" | "installed" | "default-deny";

/**
 * The consequence, in the operator's terms, with no euphemism.
 *
 * "Blocked" is the accurate word: with nothing installed the account refuses
 * every call, which is safe but not functional, and an operator who reads a
 * quiet status line will not know that.
 */
export const NO_POLICY_CONSEQUENCE =
  "Guard active, but no policy installed — ALL transactions are blocked until you configure one " +
  "(default-deny). The contract answers `check()` with `no_policy` and refuses every call.";

/**
 * Type guard checking whether a `status()` read succeeded and produced a value.
 *
 * Keeps the "no default-on-failure" check explicit so absent or failed reads
 * always resolve to `"unknown"` rather than being misread as `"default-deny"`.
 *
 * @param status - The live `status()` read result, or `null`/`undefined` when unread.
 * @returns `true` when `status` is present and succeeded (`status.ok === true`).
 */
function isReadableStatus(
  status: ReadResult<GuardStatus> | null | undefined,
): status is Extract<ReadResult<GuardStatus>, { ok: true }> {
  return status != null && status.ok;
}

/**
 * Derive the current {@link PolicyState} from a live `status()` read, or from its absence.
 *
 * Returns `"unknown"` when the read has not completed or failed, `"installed"`
 * when a policy is active on chain, and `"default-deny"` only when the contract
 * explicitly confirms no policy is stored (`has_policy === false`).
 *
 * @param status - The live `ReadResult<GuardStatus>` from the snapshot, or `null`/`undefined` when unread.
 * @returns The derived {@link PolicyState}: `"unknown"`, `"installed"`, or `"default-deny"`.
 * @example
 * const state = policyStateFrom(snapshot?.status);
 * if (state === "default-deny") {
 *   // Surface NO_POLICY_CONSEQUENCE to the operator.
 * }
 */
export function policyStateFrom(status: ReadResult<GuardStatus> | null | undefined): PolicyState {
  if (!isReadableStatus(status)) {
    return "unknown";
  }
  return status.value.has_policy ? "installed" : "default-deny";
}
