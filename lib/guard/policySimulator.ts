/**
 * Client-side replay of telemetry against a candidate policy (issue #76).
 *
 * Before an operator installs a new `PolicyConfig`, they want to know how it
 * would have treated the activity the guard actually saw. This module replays
 * the last N telemetry events against that candidate policy — no chain calls,
 * no writes — and classifies each `auth_checked` event:
 *
 *   - `approved` — the policy would have allowed the call as-is.
 *   - `throttled` — the call fits the per-transaction cap but lands on a
 *     rolling-window spend that is already at or above the window cap, so the
 *     contract would refuse it until the window drains.
 *   - `rejected` — the policy refuses the call outright: it is paused, outside
 *     its active window, or the amount alone exceeds the per-transaction cap.
 *
 * This mirrors the order the contract checks in (`validate_config` /
 * `event_auth_checked` semantics: pause and lifetime first, then per-transfer
 * cap, then the rolling window), so a simulated verdict is a good predictor of
 * the on-chain one for the inputs telemetry can express. What telemetry cannot
 * express — which protocol function was called, which asset was moved — is not
 * judged at all rather than guessed, and shows up as unjudged events.
 *
 * Amounts stay `bigint` end to end: caps are i128 on chain and narrowing them
 * to `number` would lose precision on exactly the values a spend cap compares.
 */

import type { PolicyConfig } from "stellar-agent-guard-sdk";
import type { TelemetryEvent } from "./telemetry.ts";

/** How the candidate policy would have treated one historical call. */
export type SimulationOutcome = "approved" | "throttled" | "rejected";

/** Reasons a call was rejected outright. */
export type SimulationRejectionReason = "policy_paused" | "policy_not_active" | "per_tx_cap";

/** Reasons a call was throttled (retryable, time-dependent). */
export type SimulationThrottleReason = "window_cap_exceeded";

/** One judged (or explicitly unjudged) historical call. */
export interface SimulatedEvent {
  /** Millisecond epoch the call happened at (diagnostics may only carry an observed-at time). */
  time: number | null;
  /** Transfer amount in stroops; `null` when telemetry did not record one. */
  amountStroops: bigint | null;
  outcome: SimulationOutcome | "unjudged";
  /** Machine-readable reason for a non-approved outcome, if there is one. */
  reason: SimulationRejectionReason | SimulationThrottleReason | null;
  /** The reason string the chain itself reported, when replaying a blocked diagnostic. */
  chainReason: string | null;
  /** Ledger sequence, when the event was committed. */
  ledger: number | null;
}

/** A point on the rolling spend curve the chart draws. */
export interface SpendCurvePoint {
  /** Millisecond epoch. */
  time: number;
  /** Cumulative spend inside the rolling window, in stroops. */
  spendStroops: bigint;
}

/** Aggregate counts, per-event verdicts, spend curve, and summary produced by {@link simulatePolicy}. */
export interface SimulationResult {
  /** Events considered (all inputs, including unjudgeable ones). */
  total: number;
  /** Events that carried a decision telemetry could judge. */
  judged: number;
  approved: number;
  throttled: number;
  rejected: number;
  /** Per-event verdicts, aligned with the input order. */
  events: SimulatedEvent[];
  /** Spend curve across judged calls, in time order. */
  curve: SpendCurvePoint[];
  /** Total spend inside the most recent window length, in stroops. */
  windowSpendStroops: bigint;
  /** `approved / judged` as a percentage, `null` when nothing was judged. */
  approvalRate: number | null;
  /** Human summary, e.g. "Would have approved 94% of historical calls (6 blocked due to per-tx cap)". */
  summary: string;
}

/** Optional controls for {@link simulatePolicy}. */
export interface SimulationOptions {
  /**
   * "Now" for active-window and rolling-window math, in ms. Defaults to the
   * wall clock; tests pass a fixed time to be deterministic.
   */
  now?: number;
}

const MS_PER_SEC = 1_000n;

interface WindowEntry {
  time: number;
  amount: bigint;
}

interface PolicyBounds {
  windowMs: bigint;
  activeFromMs: bigint | null;
  activeUntilMs: bigint | null;
  perTxCap: bigint;
  windowCap: bigint;
  paused: boolean;
}

interface PolicyVerdict {
  outcome: SimulationOutcome;
  reason: SimulationRejectionReason | SimulationThrottleReason | null;
}

interface SimulationCounts {
  judged: number;
  approved: number;
  throttled: number;
  rejected: number;
  perTxCapBlocks: number;
}

/** Coerce a decoded `amount` field (bigint, non-negative number, or digit string) to stroops. */
function parseAmountValue(raw: unknown): bigint | null {
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return BigInt(Math.trunc(raw));
  // String form arrives from decoders that preserve i128 textually.
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return BigInt(raw.trim());
  return null;
}

/** Pull the transfer amount (stroops) out of an auth event's data, if present. */
function eventAmount(event: TelemetryEvent): bigint | null {
  const data = event.data;
  if (typeof data !== "object" || data === null) return null;
  const record = (data as { record?: unknown }).record;
  if (typeof record !== "object" || record === null) return null;
  return parseAmountValue((record as { amount?: unknown }).amount);
}

/** Parse an ISO timestamp string into millisecond epoch, or `null` when absent/invalid. */
function parseTimestamp(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Millisecond timestamp of an event, falling back to when this console saw it. */
function eventTime(event: TelemetryEvent): number | null {
  return parseTimestamp(event.ledgerClosedAt) ?? parseTimestamp(event.observedAt);
}

/** Convert a `PolicyConfig`'s unix-second bounds into millisecond bounds once per replay. */
function normalizePolicyBounds(policy: PolicyConfig): PolicyBounds {
  return {
    windowMs: policy.window_secs > 0n ? policy.window_secs * MS_PER_SEC : 0n,
    // A zero bound means "no bound on this side".
    activeFromMs: policy.active_from > 0n ? policy.active_from * MS_PER_SEC : null,
    activeUntilMs: policy.active_until > 0n ? policy.active_until * MS_PER_SEC : null,
    perTxCap: policy.per_tx_cap,
    windowCap: policy.window_cap,
    paused: policy.paused,
  };
}

/** Build the pass-through record for events telemetry cannot judge. */
function makeUnjudgedEvent(
  event: TelemetryEvent,
  time: number | null,
  amount: bigint | null,
): SimulatedEvent {
  return {
    time,
    amountStroops: amount,
    outcome: "unjudged",
    reason: null,
    chainReason: event.decision?.reason ?? null,
    ledger: event.ledger,
  };
}

/** Return `true` when `judgedAt` falls outside the policy's half-open `[activeFromMs, activeUntilMs)` window. */
function isOutsideActiveWindow(judgedAt: number, bounds: PolicyBounds): boolean {
  return (
    (bounds.activeFromMs !== null && judgedAt < bounds.activeFromMs) ||
    (bounds.activeUntilMs !== null && judgedAt >= bounds.activeUntilMs)
  );
}

/** Remove entries that have aged out of the rolling window and return the remaining spend. */
function drainExpiredWindowEntries(
  window: WindowEntry[],
  judgedAt: number,
  windowMs: bigint,
  currentSpend: bigint,
): bigint {
  if (windowMs <= 0n) return currentSpend;
  const windowStart = judgedAt - Number(windowMs);
  let spend = currentSpend;
  for (;;) {
    const oldest = window[0];
    if (oldest === undefined || oldest.time > windowStart) break;
    spend -= oldest.amount;
    window.shift();
  }
  return spend;
}

/**
 * Evaluate one judgeable call in the contract's check order:
 * pause → active window → per-transaction cap → rolling-window cap → approved.
 */
function evaluateEvent(
  amount: bigint,
  judgedAt: number,
  windowSpend: bigint,
  bounds: PolicyBounds,
): PolicyVerdict {
  if (bounds.paused) {
    return { outcome: "rejected", reason: "policy_paused" };
  }
  if (isOutsideActiveWindow(judgedAt, bounds)) {
    return { outcome: "rejected", reason: "policy_not_active" };
  }
  if (bounds.perTxCap > 0n && amount > bounds.perTxCap) {
    return { outcome: "rejected", reason: "per_tx_cap" };
  }
  if (bounds.windowCap > 0n && windowSpend + amount > bounds.windowCap) {
    return { outcome: "throttled", reason: "window_cap_exceeded" };
  }
  return { outcome: "approved", reason: null };
}

/** Tally simulation outcomes and per-tx-cap rejections in a single pass. */
function countSimulationOutcomes(events: readonly SimulatedEvent[]): SimulationCounts {
  let approved = 0;
  let throttled = 0;
  let rejected = 0;
  let perTxCapBlocks = 0;

  for (const entry of events) {
    if (entry.outcome === "approved") approved += 1;
    else if (entry.outcome === "throttled") throttled += 1;
    else if (entry.outcome === "rejected") {
      rejected += 1;
      if (entry.reason === "per_tx_cap") perTxCapBlocks += 1;
    }
  }

  return {
    judged: approved + throttled + rejected,
    approved,
    throttled,
    rejected,
    perTxCapBlocks,
  };
}

/**
 * Replay telemetry events against a candidate `PolicyConfig`.
 *
 * Never talks to the chain and never throws on odd input: events that do not
 * carry a judgeable decision (heartbeats, admin events, auth events without a
 * recorded amount) are passed through as `unjudged`.
 *
 * @param events - Historical telemetry events in arrival/ledger order.
 * @param policy - Candidate on-chain `PolicyConfig` to evaluate against.
 * @param options - Optional simulation settings (e.g. a deterministic `now` clock in ms).
 * @returns Aggregate counts, aligned per-event verdicts, rolling spend curve, approval rate, and summary text.
 * @example
 * const result = simulatePolicy(events, candidatePolicy, { now: Date.now() });
 * console.log(result.summary);
 */
export function simulatePolicy(
  events: readonly TelemetryEvent[],
  policy: PolicyConfig,
  options: SimulationOptions = {},
): SimulationResult {
  const now = options.now ?? Date.now();
  const bounds = normalizePolicyBounds(policy);

  const simulated: SimulatedEvent[] = [];
  const curve: SpendCurvePoint[] = [];

  // Sliding window of (time, amount) for judged calls, kept in arrival order —
  // telemetry is appended in ledger order, and equal timestamps accumulate.
  const window: WindowEntry[] = [];
  let windowSpend = 0n;

  for (const event of events) {
    const time = eventTime(event);
    const amount = eventAmount(event);

    if (event.kind !== "auth_checked" || amount === null) {
      simulated.push(makeUnjudgedEvent(event, time, amount));
      continue;
    }

    const judgedAt = time ?? now;
    windowSpend = drainExpiredWindowEntries(window, judgedAt, bounds.windowMs, windowSpend);

    const { outcome, reason } = evaluateEvent(amount, judgedAt, windowSpend, bounds);

    // The rolling window tracks what the policy would have accepted into its
    // own accounting. Throttled calls never landed on chain, so they add no
    // spend — replaying them as spend would compound refusals that a real
    // retry after the window drains would not hit.
    if (outcome === "approved") {
      window.push({ time: judgedAt, amount });
      windowSpend += amount;
    }

    curve.push({ time: judgedAt, spendStroops: windowSpend });
    simulated.push({
      time,
      amountStroops: amount,
      outcome,
      reason,
      chainReason: event.decision?.reason ?? null,
      ledger: event.ledger,
    });
  }

  const { judged, approved, throttled, rejected, perTxCapBlocks } =
    countSimulationOutcomes(simulated);
  const approvalRate = judged > 0 ? Math.round((approved / judged) * 100) : null;
  const otherBlocks = rejected - perTxCapBlocks;
  const summary = summarize(approvalRate, judged, perTxCapBlocks, otherBlocks, throttled);

  return {
    total: events.length,
    judged,
    approved,
    throttled,
    rejected,
    events: simulated,
    curve,
    windowSpendStroops: windowSpend,
    approvalRate,
    summary,
  };
}

/** Build the issue's summary sentence, e.g. "Would have approved 94% of historical calls (6 blocked due to per-tx cap)". */
function summarize(
  approvalRate: number | null,
  judged: number,
  perTxCapBlocks: number,
  otherBlocks: number,
  throttled: number,
): string {
  if (approvalRate === null || judged === 0) {
    return "No historical calls to simulate — no auth decisions in the selected telemetry";
  }
  const notes: string[] = [];
  if (perTxCapBlocks > 0) notes.push(`${perTxCapBlocks} blocked due to per-tx cap`);
  if (otherBlocks > 0)
    notes.push(`${otherBlocks} refused while paused or outside the active window`);
  if (throttled > 0) notes.push(`${throttled} throttled by the rolling window`);
  const suffix = notes.length > 0 ? ` (${notes.join(", ")})` : "";
  return `Would have approved ${approvalRate}% of historical calls${suffix}`;
}
