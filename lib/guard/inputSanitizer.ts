/**
 * Accidental key-leak guard — the global secret-key paste interceptor.
 *
 * Operators configure agent and admin *addresses* in this dashboard, and a
 * Stellar secret seed (`S…`, 56 characters) is never one of them. The worst
 * input the console could receive is a secret key pasted into what the
 * operator believes is an address field, so every text-entry paste and change
 * is screened against the secret-seed shape before a value can settle.
 *
 * Three layers, in the order a paste actually happens:
 *
 *   1. `paste` (capture, document-level): the clipboard text is inspected
 *      before the browser inserts it, and a secret-shaped paste is cancelled —
 *      `preventDefault()` means the value never reaches the field or React
 *      state at all.
 *   2. `input`: a safety net for engines that surface no clipboard data; the
 *      post-insertion value is screened and cleared if it matches.
 *   3. `change`: fires on blur, so a secret sitting in a field is still caught
 *      before the operator moves on.
 *
 * A blocked value clears the field immediately and raises a high-priority
 * alert rendered by `<SecretKeyGuard />`. The store is deliberately
 * framework-free so its semantics are unit-testable under node:test — the
 * same split as `useToast` and `useAnnounce`.
 *
 * The file also hosts the *label policy* for operator-authored text (issue
 * #384) — the second place where what a field displays must equal what it
 * contains. Both sections share one principle: a value that can display as
 * something other than what it says is refused, with a reason the operator
 * can act on.
 */

/** The Stellar secret seed shape: `S` followed by 55 uppercase base32 characters. */
export const SECRET_KEY_PATTERN = /^S[A-Z0-9]{55}$/;

/** The exact warning every blocked paste or change raises. */
export const SECRET_KEY_WARNING =
  "SECURITY ALERT: You pasted a secret key. This dashboard never requires secret keys. Do not share your private key.";

const CONTROL_AND_FORMAT_CHARS_PATTERN = /[\p{Cc}\p{Cf}]/gu;
const EMBEDDED_SECRET_KEY_PATTERN = /(?:^|[^A-Za-z0-9])(S[A-Z0-9]{55})(?![A-Za-z0-9])/;

const LABEL_CONTROL_CHAR_PATTERN = /\p{Cc}/u;
const LABEL_ALLOWED_WHITESPACE_PATTERN = /[\t\n\r]/u;
const LABEL_INVISIBLE_CHAR_PATTERN = /[\p{Cf}\p{Zl}\p{Zp}]/u;

const CODE_POINT_LINE_SEPARATOR = 0x2028;
const CODE_POINT_PARAGRAPH_SEPARATOR = 0x2029;
const CODE_POINT_HEX_WIDTH = 4;

const DIAGNOSTIC_REDACTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  // 1. Redact Stellar secret keys (S followed by uppercase alphanumeric characters, standard 56 chars or test sentinels).
  // Also catch seeds split by invisible format characters, which would otherwise
  // pass the pattern and leak on copy (#779).
  [/(^|[^A-Za-z0-9])(S[A-Z0-9\u200B-\u200F\u2060\uFEFF]{50,60})(?![A-Za-z0-9])/g, "$1[REDACTED]"],
  // 2. Redact credential-like URL userinfo for any URL scheme: scheme://user:pass@host -> scheme://user:[REDACTED]@host
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+):[^\s/@]+@/gi, "$1:[REDACTED]@"],
  // 3. Redact credential-like URL query parameters (expanded to cover OAuth/JWT/signature/session names).
  [
    /([?&](?:access_token|refresh_token|id_token|client_secret|secret_key|private_key|token|api_key|apikey|secret|password|passwd|pwd|authorization|auth|bearer|key|signature|sig|credential|session|hmac|jwt)=)[^&\s#]+/gi,
    "$1[REDACTED]",
  ],
  // 4. Redact Bearer/Basic authorization values, including trailing punctuation-safe token characters.
  [/(Bearer\s+)[A-Za-z0-9_\-\.~+/]+=*/gi, "$1[REDACTED]"],
  [/(Basic\s+)[A-Za-z0-9+/]+=*/gi, "$1[REDACTED]"],
  // 5. Redact secret-bearing JSON fields (including snake_case and OAuth names).
  [
    /("(?:secretKey|privateKey|secret_key|private_key|password|passwd|secret|token|access_token|refresh_token|apiKey|api_key|client_secret|mnemonic|seedPhrase)"\s*:\s*")[^"]+(")/gi,
    "$1[REDACTED]$2",
  ],
  // 6. Redact common secret-bearing header lines (Authorization: <scheme> <value>).
  [/((?:^|\n)\s*(?:authorization|x-api-key|x-auth-token)\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]"],
];

/**
 * Check whether an entire value (ignoring surrounding whitespace) matches a Stellar secret seed.
 *
 * @param value - Candidate input text to test.
 * @returns `true` when the trimmed string matches `SECRET_KEY_PATTERN`.
 * @example
 * isStellarSecretKey("S" + "A".repeat(55)); // true
 */
export function isStellarSecretKey(value: string): boolean {
  return SECRET_KEY_PATTERN.test(value.trim());
}

/**
 * Remove C0/C1 control characters and invisible format characters (bidi
 * overrides, zero-width joiners, BOM) from a single-line address value (#779).
 *
 * These characters are never part of a Stellar address and can split a secret
 * seed so a naive pattern misses it or make one address display as another.
 *
 * @param value - Raw address input text.
 * @returns Input string with all `\p{Cc}` and `\p{Cf}` characters stripped.
 * @example
 * stripControlCharacters("GABC\u200BDEF"); // "GABCDEF"
 */
export function stripControlCharacters(value: string): string {
  return value.replace(CONTROL_AND_FORMAT_CHARS_PATTERN, "");
}

/**
 * Scan arbitrary pasted text for a standalone Stellar secret-seed token.
 *
 * Catches bare secrets as well as seeds embedded in labels, JSON, or
 * multi-line dumps between non-alphanumeric edges; ignores longer (57+ char)
 * alphanumeric runs.
 *
 * @param text - Arbitrary text to scan for a secret seed.
 * @returns The matched secret seed string, or `null` if none was found.
 * @example
 * findSecretKeyInText("key: S" + "A".repeat(55)); // "SAAAA..."
 */
export function findSecretKeyInText(text: string): string | null {
  if (isStellarSecretKey(text)) return text.trim();
  const token = EMBEDDED_SECRET_KEY_PATTERN.exec(text);
  return token?.[1] ?? null;
}

/**
 * Screen and normalize a value about to enter a text/address field.
 *
 * Screens the raw value first, then strips invisible/control characters and
 * screens again so seeds split by zero-width joiners or bidi controls cannot
 * slip through. Any match clears the entire string rather than keeping a
 * partial value.
 *
 * @param value - Candidate field value entered or pasted by the operator.
 * @returns The cleaned value with control/format characters removed, or `""` if tainted by a secret seed.
 * @example
 * sanitizeAddressInput("key: S" + "A".repeat(55)); // ""
 */
export function sanitizeAddressInput(value: string): string {
  // Screen the raw value first (so a seed separated by whitespace is still a
  // tainted value), then normalize invisible/control characters *before* the
  // second screen, so a seed split by a zero-width joiner or wrapped in bidi
  // controls cannot slip through. Clean values without such characters are
  // untouched.
  if (findSecretKeyInText(value) !== null) return "";
  const cleaned = stripControlCharacters(value);
  return findSecretKeyInText(cleaned) === null ? cleaned : "";
}

const LABEL_CHARACTER_NAMES = new Map<number, string>([
  [0x00ad, "SOFT HYPHEN"],
  [0x034f, "COMBINING GRAPHEME JOINER"],
  [0x061c, "ARABIC LETTER MARK"],
  [0x200b, "ZERO WIDTH SPACE"],
  [0x200c, "ZERO WIDTH NON-JOINER"],
  [0x200d, "ZERO WIDTH JOINER"],
  [0x202a, "LEFT-TO-RIGHT EMBEDDING"],
  [0x202b, "RIGHT-TO-LEFT EMBEDDING"],
  [0x202c, "POP DIRECTIONAL FORMATTING"],
  [0x202d, "LEFT-TO-RIGHT OVERRIDE"],
  [0x202e, "RIGHT-TO-LEFT OVERRIDE"],
  [0x2060, "WORD JOINER"],
  [0x2066, "LEFT-TO-RIGHT ISOLATE"],
  [0x2067, "RIGHT-TO-LEFT ISOLATE"],
  [0x2068, "FIRST STRONG ISOLATE"],
  [0x2069, "POP DIRECTIONAL ISOLATE"],
  [0xfeff, "BOM"],
]);

/** Details describing the first disallowed control or invisible character in a label. */
export interface DisallowedLabelCharacter {
  index: number;
  code: string;
  name: string;
}

function formatCodePoint(codePoint: number): string {
  return `U+${codePoint.toString(16).toUpperCase().padStart(CODE_POINT_HEX_WIDTH, "0")}`;
}

function resolveDisallowedCharName(codePoint: number, isControl: boolean): string {
  const known = LABEL_CHARACTER_NAMES.get(codePoint);
  if (known !== undefined) return known;
  if (codePoint === CODE_POINT_LINE_SEPARATOR) return "LINE SEPARATOR";
  if (codePoint === CODE_POINT_PARAGRAPH_SEPARATOR) return "PARAGRAPH SEPARATOR";
  return isControl ? "CONTROL CHARACTER" : "FORMAT CHARACTER";
}

function classifyDisallowedLabelChar(
  character: string,
  index: number,
): DisallowedLabelCharacter | null {
  const isControl =
    LABEL_CONTROL_CHAR_PATTERN.test(character) && !LABEL_ALLOWED_WHITESPACE_PATTERN.test(character);
  const isInvisible = LABEL_INVISIBLE_CHAR_PATTERN.test(character);
  if (!isControl && !isInvisible) return null;

  const codePoint = character.codePointAt(0)!;
  return {
    index,
    code: formatCodePoint(codePoint),
    name: resolveDisallowedCharName(codePoint, isControl),
  };
}

/**
 * Find the first control or invisible format character prohibited in an operator label.
 *
 * Allows tabs, newlines, carriage returns, and international visible text.
 *
 * @param value - Label text to inspect.
 * @returns Metadata for the first disallowed character (with UTF-16 `index`), or `null` if clean.
 * @example
 * findDisallowedLabelChar("Vault\u200BPromo"); // { index: 5, code: "U+200B", name: "ZERO WIDTH SPACE" }
 */
export function findDisallowedLabelChar(value: string): DisallowedLabelCharacter | null {
  let index = 0;
  for (const character of value) {
    const disallowed = classifyDisallowedLabelChar(character, index);
    if (disallowed !== null) return disallowed;
    index += character.length;
  }
  return null;
}

/**
 * Validate an operator-authored label against the console's visible-text policy.
 *
 * @param value - Candidate label text.
 * @returns `{ ok: true }` when clean, or `{ ok: false, error }` naming the offending character and 1-based position.
 * @example
 * validateLabel("Treasury\u200B"); // { ok: false, error: "Label contains ZERO WIDTH SPACE (U+200B) at position 9." }
 */
export function validateLabel(value: string): { ok: true } | { ok: false; error: string } {
  const disallowed = findDisallowedLabelChar(value);
  if (!disallowed) return { ok: true };
  return {
    ok: false,
    error: `Label contains ${disallowed.name} (${disallowed.code}) at position ${disallowed.index + 1}.`,
  };
}

/**
 * Redact secret-like patterns (Stellar secret seeds, URL credentials, auth tokens,
 * JSON secret fields, and auth headers) from diagnostic text before display or export.
 *
 * Keeps public addresses (`G…`, `C…`), 64-character hex transaction hashes, and
 * error codes intact.
 *
 * @param text - Diagnostic text, error message, or summary string.
 * @returns Sanitized text with secret-like substrings replaced by `[REDACTED]`.
 * @example
 * redactDiagnostics("https://user:pass@rpc.example.com?token=abc");
 * // "https://user:[REDACTED]@rpc.example.com?token=[REDACTED]"
 */
export function redactDiagnostics(text: string): string {
  if (!text) return text;
  let result = text;
  for (const [pattern, replacement] of DIAGNOSTIC_REDACTION_RULES) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

// ── Security alert store ─────────────────────────────────────────────────────
// One current alert, not a queue: repeated blocks accumulate into the attempt
// count of the alert already on screen rather than stacking dialogs.

/** Active secret-key paste/entry warning surfaced by `<SecretKeyGuard />`. */
export interface SecretKeyAlert {
  message: string;
  /** How many blocked attempts this alert covers. */
  attempts: number;
  /** Epoch ms of the first blocked attempt. */
  at: number;
}

let currentAlert: SecretKeyAlert | null = null;
const alertListeners = new Set<(alert: SecretKeyAlert | null) => void>();

function emitAlert(): void {
  for (const listener of [...alertListeners]) listener(currentAlert);
}

/**
 * Read the current secret-key security alert, if one is active.
 *
 * @returns Active `SecretKeyAlert`, or `null` when dismissed.
 */
export function getSecretKeyAlert(): SecretKeyAlert | null {
  return currentAlert;
}

/**
 * Watch the secret-key alert store.
 *
 * Invokes `listener` immediately with the current alert state so nothing raised
 * before mount is missed, then again on every subsequent change.
 *
 * @param listener - Callback invoked with the active alert or `null`.
 * @returns Unsubscribe function that removes `listener`.
 * @example
 * const stop = subscribeSecretKeyAlerts((alert) => console.log(alert?.attempts ?? 0));
 * stop();
 */
export function subscribeSecretKeyAlerts(
  listener: (alert: SecretKeyAlert | null) => void,
): () => void {
  alertListeners.add(listener);
  listener(currentAlert);
  return () => {
    alertListeners.delete(listener);
  };
}

/**
 * Raise (or repeat) the secret-key security warning.
 *
 * Repeated calls while an alert is active increment `attempts` in place while
 * keeping the original `at` timestamp.
 *
 * @param now - Epoch milliseconds for the initial alert timestamp (defaults to `Date.now()`).
 */
export function raiseSecretKeyAlert(now: number = Date.now()): void {
  currentAlert =
    currentAlert === null
      ? { message: SECRET_KEY_WARNING, attempts: 1, at: now }
      : { ...currentAlert, attempts: currentAlert.attempts + 1 };
  emitAlert();
}

/**
 * Dismiss the active secret-key alert and notify subscribers, if one is present.
 */
export function dismissSecretKeyAlert(): void {
  if (currentAlert === null) return;
  currentAlert = null;
  emitAlert();
}

// ── DOM interception ─────────────────────────────────────────────────────────

/** Input types where a pasted secret would actually sit as text. */
const TEXT_INPUT_TYPES = new Set(["text", "search", "url", "tel", "email", "password", "number"]);

function isTextEntryTarget(
  target: EventTarget | null,
): target is HTMLInputElement | HTMLTextAreaElement {
  if (typeof HTMLInputElement === "undefined" || typeof HTMLTextAreaElement === "undefined") {
    return false;
  }
  if (target instanceof HTMLTextAreaElement) return !target.readOnly && !target.disabled;
  if (target instanceof HTMLInputElement) {
    if (target.disabled || target.readOnly) return false;
    return TEXT_INPUT_TYPES.has(target.type);
  }
  return false;
}

function readClipboardText(event: Event): string | null {
  const data = (event as ClipboardEvent).clipboardData;
  if (!data) return null;
  const read = (type: string): string => {
    try {
      return data.getData(type);
    } catch {
      // Some engines throw for unimplemented types; an unreadable type is
      // simply not evidence of a secret.
      return "";
    }
  };
  return read("text/plain") || read("text");
}

/**
 * Empty the field the React-safe way.
 *
 * React tracks the value property to detect onChange; writing through the
 * native prototype setter (the technique React itself uses) keeps that tracker
 * consistent, and the synthetic `input` event lets a controlled field settle
 * on the cleared state instead of keeping the pre-paste value on screen.
 */
function clearInputValue(element: HTMLInputElement | HTMLTextAreaElement): void {
  const prototype =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  if (setter) setter.call(element, "");
  else element.value = "";

  // Created through the element's own realm (not a bare `new Event`), so the
  // event is a first-class citizen of whatever document the field lives in.
  const event = element.ownerDocument.createEvent("Event");
  event.initEvent("input", true, false);
  element.dispatchEvent(event);
}

function rejectFieldSecret(element: HTMLInputElement | HTMLTextAreaElement): void {
  clearInputValue(element);
  raiseSecretKeyAlert();
}

function handlePaste(event: Event): void {
  const element = event.target;
  if (!isTextEntryTarget(element)) return;
  const pasted = readClipboardText(event);
  // No clipboard data means the paste itself cannot be pre-screened; the
  // `input` and `change` nets below still screen whatever lands in the field.
  if (pasted === null) return;
  if (findSecretKeyInText(pasted) === null) return;
  event.preventDefault();
  rejectFieldSecret(element);
}

function screenFieldValue(event: Event): void {
  const element = event.target;
  if (!isTextEntryTarget(element)) return;
  if (findSecretKeyInText(element.value) === null) return;
  rejectFieldSecret(element);
}

/** Configuration options for `installSecretKeyGuard`. */
export interface SecretKeyGuardOptions {
  /** Where the listeners attach; defaults to the current document. */
  target?: Document;
}

/**
 * Install the document-level capture-phase paste, input, and change interceptor.
 *
 * Listeners run in capture phase so the screen inspects every event before
 * field-level handlers can consume it, covering dynamically added text inputs.
 *
 * @param options - Optional configuration specifying the target `Document`.
 * @returns Uninstall callback that detaches all installed listeners.
 * @example
 * const uninstall = installSecretKeyGuard();
 * // later on unmount:
 * uninstall();
 */
export function installSecretKeyGuard(options: SecretKeyGuardOptions = {}): () => void {
  const target = options.target ?? (typeof document !== "undefined" ? document : null);
  if (!target) return () => {};

  target.addEventListener("paste", handlePaste, true);
  target.addEventListener("input", screenFieldValue, true);
  target.addEventListener("change", screenFieldValue, true);
  return () => {
    target.removeEventListener("paste", handlePaste, true);
    target.removeEventListener("input", screenFieldValue, true);
    target.removeEventListener("change", screenFieldValue, true);
  };
}
