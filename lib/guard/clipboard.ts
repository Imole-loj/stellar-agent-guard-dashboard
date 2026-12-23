/**
 * The clipboard write, as a pure, testable core (issues #33, #777, #781).
 *
 * `CopyButton` and `EventRowMenu` are the component faces; this module is the
 * logic they bind to, so the arg-exactness, secret-refusal and failure-path
 * guarantees are testable without mounting a React tree.
 *
 * Secure-context note (the failure the issue is about): the async Clipboard API
 * only exists in a secure context (HTTPS, or `file:`/localhost exemptions) and
 * only when the user's agent has granted write access. A dev server reached
 * over plain `http://` from a LAN address, or a permission denial, makes
 * `writeText` throw — the caller must surface that as a visible failure (the
 * component shows the manual-select hint and announces it), never as silence.
 *
 * Secret refusal (#781): the clipboard is shared with every other application
 * on the machine, so a copy that contains a Stellar secret seed, private key,
 * bearer token or credential-bearing URL is refused before `writeText` is
 * called. The refusal error is fixed text and never echoes the value.
 *
 * Hot path (#777): copy buttons render on many rows. The secret scan is a set
 * of module-level regexes, and its result is memoised in a small bounded LRU
 * keyed by the exact text so repeated copies of the same address or hash do not
 * re-scan it. Capability probing compares the current writer object and secure
 * flag, so a changed clipboard or context invalidates the cache instead of
 * returning a stale answer.
 */

import { findSecretKeyInText } from "./inputSanitizer.ts";

/** The outcome of one copy attempt. `failure` carries what went wrong, briefly. */
export type CopyResult = { ok: true } | { ok: false; error: string };

/** The shape of `navigator.clipboard` this module needs (the write half only). */
export interface ClipboardWriter {
  writeText(text: string): Promise<void>;
}

/** Fixed refusal shown when a copy contains secret-like material. */
export const SECRET_CLIPBOARD_REFUSAL =
  "Refusing to copy text that appears to contain secret material. Secret keys, passwords and tokens must not be placed on the clipboard.";

/** How many exact strings the secret-scan result cache keeps. */
export const CLIPBOARD_SCAN_CACHE_LIMIT = 32;

/** Text longer than this is scanned directly rather than cached. */
const CLIPBOARD_SCAN_CACHE_MAX_TEXT = 8192;

const SENSITIVE_TEXT_RULES: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, reason: "private key block" },
  {
    // Already-redacted placeholders (`[REDACTED]`) are safe to copy.
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:(?!\[REDACTED\]@)[^\s/@]+@/i,
    reason: "URL credentials",
  },
  {
    pattern:
      /[?&](?:token|api_key|apikey|secret|password|auth|bearer|key)=(?!\[REDACTED\])([^&\s#]+)/i,
    reason: "URL secret parameter",
  },
  { pattern: /\bBearer\s+[A-Za-z0-9_.-]{8,}/i, reason: "bearer token" },
  {
    pattern:
      /"(?:secretKey|privateKey|secret_seed|mnemonic|seedPhrase|password|apiKey|api_key|token)"\s*:\s*"(?!\[REDACTED\]")([^"]+)"/i,
    reason: "secret-bearing JSON field",
  },
];

const scanCache = new Map<string, string | null>();

/** Read the live clipboard writer, or `null` outside a browser context. */
function liveClipboard(): ClipboardWriter | null {
  if (typeof navigator === "undefined") return null;
  const writer = (navigator as Navigator & { clipboard?: ClipboardWriter }).clipboard;
  return writer ?? null;
}

let capabilityCache: { writer: ClipboardWriter | null; secure: boolean; value: boolean } | null =
  null;

/**
 * True when the current context can plausibly support the async Clipboard API.
 *
 * `window.isSecureContext` is the browser's own answer; jsdom and other test
 * environments leave it undefined, so the absence of the API is treated as the
 * same "not available" case — which is exactly the insecure-context failure the
 * copy button must render rather than swallow. The answer is memoised until
 * the writer object or secure flag changes.
 */
export function secureContextOk(): boolean {
  if (typeof window === "undefined") return false;
  const writer = liveClipboard();
  const secure = window.isSecureContext === true;
  if (
    capabilityCache !== null &&
    capabilityCache.writer === writer &&
    capabilityCache.secure === secure
  ) {
    return capabilityCache.value;
  }
  const value = secure && writer !== null;
  capabilityCache = { writer, secure, value };
  return value;
}

/**
 * A fixed reason when `text` must not enter the clipboard, otherwise null.
 *
 * Never includes the rejected text in the result. Results for short exact
 * strings are memoised in a bounded LRU; cache hits do not repeat any regex
 * work. The cache is a pure function memo, so callers always see the same
 * answer for the same input.
 */
export function clipboardSecurityIssue(text: unknown): string | null {
  if (typeof text !== "string") return "Only text can be copied to the clipboard.";
  const cacheable = text.length <= CLIPBOARD_SCAN_CACHE_MAX_TEXT;
  if (cacheable && scanCache.has(text)) {
    return scanCache.get(text) ?? null;
  }
  let issue: string | null = null;
  if (findSecretKeyInText(text) !== null) {
    issue = "Stellar secret seed";
  } else {
    for (const rule of SENSITIVE_TEXT_RULES) {
      if (rule.pattern.test(text)) {
        issue = rule.reason;
        break;
      }
    }
  }
  if (cacheable) {
    scanCache.set(text, issue);
    while (scanCache.size > CLIPBOARD_SCAN_CACHE_LIMIT) {
      const oldest = scanCache.keys().next();
      if (oldest.done === true) break;
      scanCache.delete(oldest.value);
    }
  }
  return issue;
}

/** Test/maintenance seam: clear memoised capability and scan results. */
export function resetClipboardCacheForTest(): void {
  capabilityCache = null;
  scanCache.clear();
}

/** Test seam: current number of memoised scan results (never exceeds the limit). */
export function clipboardScanCacheSizeForTest(): number {
  return scanCache.size;
}

/**
 * Copy `text` through the async Clipboard API.
 *
 * Never throws: a rejected or refused value comes back as `{ ok: false, error }`.
 * Secret-like text is refused before the writer is touched. The `writer`
 * parameter exists for tests to inject a capturing or rejecting mock;
 * production callers omit it.
 */
export async function copyToClipboard(text: string, writer?: ClipboardWriter): Promise<CopyResult> {
  const issue = clipboardSecurityIssue(text);
  if (issue !== null) {
    return { ok: false, error: SECRET_CLIPBOARD_REFUSAL };
  }
  const target = writer ?? liveClipboard();
  if (!target) {
    return {
      ok: false,
      error:
        "clipboard is unavailable — this browser context is not secure or has denied clipboard access",
    };
  }
  try {
    await target.writeText(text);
    return { ok: true };
  } catch (caught) {
    return {
      ok: false,
      error: caught instanceof Error ? caught.message : String(caught),
    };
  }
}
