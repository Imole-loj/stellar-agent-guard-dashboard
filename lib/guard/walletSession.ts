"use client";

/**
 * Which provider answer still owns the session (issue #519), and for how long
 * (issue #783).
 *
 * A wallet is a browser extension that can be updated, locked, reloaded or
 * replaced while this console is open. Its `connect()`/`getAddress()` promises
 * do not care: an answer that started before the operator disconnected can
 * resolve afterwards and, if it is written into state unconditionally, it
 * re-enables every write control for a session the operator has already left.
 * The same is true of a second connect attempt: the first provider's late
 * answer must not overwrite the wallet the operator is now using.
 *
 * The rule is one generation counter:
 *
 *   - every connect attempt (and every silent reconnect) calls `begin()` and
 *     keeps the returned token;
 *   - a disconnect, a tab-wide disconnect announcement or a newer attempt calls
 *     `invalidate()`, which moves the counter past every outstanding token;
 *   - when a provider finally answers, the caller adopts it only through
 *     `accept(token, connection)`, and a stale token is dropped.
 *
 * Session expiry is layered on the same check: `begin()` stamps a deadline
 * (`now + ttlMs`), and `isCurrent()`/`accept()` refuse a token once that
 * deadline has passed. An expired session therefore cannot be adopted, and a
 * caller that re-checks `isCurrent()` at a write boundary sees it as gone. The
 * clock and TTL are injectable so expiry is tested at a fixed instant, not by
 * waiting.
 *
 * Dropping an answer is deliberately silent: it is not an error, and it must
 * not reach `setWalletError` either, because the operator did not do anything
 * wrong — they disconnected while the extension was still thinking.
 *
 * Pure and React-free so `node --test` can prove the late-callback rules with
 * deferred promises, without an extension or a component tree.
 */

/** Default lifetime for an adopted wallet session (30 minutes). */
export const WALLET_SESSION_TTL_MS = 30 * 60_000;

export interface WalletSessionOptions {
  /** Starting generation for tests; production starts at 0. */
  initialGeneration?: number;
  /** How long a begun session stays current. `0` or non-finite disables expiry. */
  ttlMs?: number;
  /** Injectable clock in epoch milliseconds. */
  now?: () => number;
}

export interface WalletSessionGuard {
  /** The generation new attempts are stamped with. */
  readonly generation: number;
  /**
   * Start a connect attempt. Any attempt begun earlier becomes stale, so a
   * late answer from the previous provider can no longer be adopted. The
   * session deadline is stamped from the current clock.
   */
  begin(): number;
  /** Disconnect or supersede the session: every outstanding token is now stale. */
  invalidate(): void;
  /** Is this token still the session the operator is looking at, and unexpired? */
  isCurrent(token: number): boolean;
  /**
   * Adopt a provider's late answer only when its token is still current and the
   * session has not expired, returning `null` when the answer is stale.
   */
  accept<T>(token: number, value: T): T | null;
  /** True when the current session exists and its deadline has passed. */
  isExpired(): boolean;
  /** Epoch milliseconds when the current session expires, or null if none/never. */
  expiresAt(): number | null;
  /** Milliseconds left until expiry (0 when expired, null if no deadline). */
  remainingMs(): number | null;
  /**
   * Extend an unexpired session from the current clock. Returns false when no
   * current session exists or it has already expired.
   */
  renew(): boolean;
}

/**
 * Create a wallet-session guard.
 *
 * Called with no arguments it uses generation 0, the default 30-minute TTL and
 * `Date.now`; tests can pass options or a numeric starting generation for
 * compatibility with the original signature.
 */
export function createWalletSessionGuard(
  initialGenerationOrOptions: number | WalletSessionOptions = 0,
): WalletSessionGuard {
  const options: WalletSessionOptions =
    typeof initialGenerationOrOptions === "number"
      ? { initialGeneration: initialGenerationOrOptions }
      : initialGenerationOrOptions;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? WALLET_SESSION_TTL_MS;
  const expiring = Number.isFinite(ttlMs) && ttlMs > 0;
  let current = options.initialGeneration ?? 0;
  let deadline: number | null = null;
  let hasSession = false;

  function isExpired(): boolean {
    return deadline !== null && now() >= deadline;
  }

  return {
    get generation() {
      return current;
    },
    begin() {
      current += 1;
      hasSession = true;
      deadline = expiring ? now() + ttlMs : null;
      return current;
    },
    invalidate() {
      current += 1;
      hasSession = false;
      deadline = null;
    },
    isCurrent(token) {
      return token === current && !isExpired();
    },
    accept<T>(token: number, value: T): T | null {
      return token === current && !isExpired() ? value : null;
    },
    isExpired,
    expiresAt() {
      return deadline;
    },
    remainingMs() {
      if (deadline === null) return null;
      return Math.max(0, deadline - now());
    },
    renew() {
      if (!hasSession || isExpired()) return false;
      if (expiring) deadline = now() + ttlMs;
      return true;
    },
  };
}
