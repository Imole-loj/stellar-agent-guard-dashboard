import { loadScopedValue, saveScopedValue, type ScopedOptions } from "./guardScoped.ts";

export type AllowlistNoteKind = "asset" | "recipient" | "protocol";
export type AllowlistNotes = Record<string, string>;

const POLICY_NOTES_STORAGE_BASE = "policyNotes";

/** A note key includes the allowlist kind so the same address can be annotated independently. */
export function allowlistNoteKey(kind: AllowlistNoteKind, entry: string): string {
  return `${kind}:${entry.trim()}`;
}

/** Extract unique entries using the form's existing newline/comma conventions. */
export function allowlistNoteEntries(text: string, kind: AllowlistNoteKind): string[] {
  const candidates =
    kind === "protocol"
      ? text.split("\n").map((line) => line.split(":", 1)[0] ?? "")
      : text.split(/[\n,]/);
  return [...new Set(candidates.map((entry) => entry.trim()).filter(Boolean))];
}

/** Load notes for one guard and network; malformed local data is ignored. */
export function loadAllowlistNotes(
  network: string,
  guard: string,
  options?: ScopedOptions,
): AllowlistNotes {
  const stored = loadScopedValue<unknown>(POLICY_NOTES_STORAGE_BASE, network, guard, options);
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};

  return Object.fromEntries(
    Object.entries(stored).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

/** Save only operator-owned note text; it is never part of a policy draft. */
export function saveAllowlistNotes(
  network: string,
  guard: string,
  notes: AllowlistNotes,
  options?: ScopedOptions,
): void {
  saveScopedValue(POLICY_NOTES_STORAGE_BASE, network, guard, notes, options);
}
