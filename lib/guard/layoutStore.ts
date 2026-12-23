/**
 * Dashboard layout preferences, persisted in `localStorage` (#149, #378).
 *
 * Different operators prioritise different panels — a wall monitor wants the
 * telemetry feed first, a responder wants the panic button. This module owns
 * the layout state: which panels exist, the order they render in, and whether
 * each is collapsed or expanded. The store is framework-free TypeScript (the
 * console's established split: pure logic unit-tested under node:test, thin
 * React views over it), and the persistence seam mirrors `txHistory.ts` and
 * `instance.ts`: best-effort writes, validated reads, injectable storage so
 * tests never touch a browser.
 *
 * Layout *shape* is validated on load, so a stored layout from an older build
 * (a panel that no longer exists, a corrupted payload) degrades to the default
 * arrangement instead of silently dropping a panel the operator relies on —
 * and a panel added by a newer build appears even though no stored entry names
 * it.
 *
 * Named layouts (#378): operators can save a small number of named panel
 * arrangements and switch between them. Layouts are local presentation
 * preferences only; they never affect guard or chain state.
 */

import {
  decodeVersionedRecord,
  encodeVersionedRecord,
  writeStoredValue,
  type StorageOutcome,
} from "./versionedStorage.ts";

/** The panels the console's grid can hold. */
export type PanelId =
  "status" | "txhistory" | "panic" | "incident" | "telemetry" | "multisig" | "xdr";

export const PANEL_IDS: readonly PanelId[] = [
  "status",
  "txhistory",
  "panic",
  "incident",
  "telemetry",
  "multisig",
  "xdr",
];

/** The default arrangement, newest-relevant-first: state, history, emergency. */
export const DEFAULT_LAYOUT: readonly PanelId[] = [
  "status",
  "txhistory",
  "panic",
  "incident",
  "telemetry",
  "multisig",
  "xdr",
];

export const LAYOUT_STORAGE_KEY = "stellar-agent-guard-dashboard.layout.v1";
export const LAYOUT_SCHEMA = "stellar-agent-guard/dashboard-layout";
export const LAYOUT_VERSION = 1;

/** Maximum number of named layouts an operator can save. */
export const MAX_NAMED_LAYOUTS = 10;

/** Maximum length of a layout name. */
export const MAX_LAYOUT_NAME_LENGTH = 50;

/** Storage key for named layouts. */
export const NAMED_LAYOUTS_STORAGE_KEY = "stellar-agent-guard-dashboard.namedLayouts.v1";

/** A named layout: a name and the panel arrangement. */
export interface NamedLayout {
  name: string;
  layout: DashboardLayout;
}

/** The subset of `Storage` the store needs, so tests can inject a fake. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** The outcome of a named-layout write: the stored entry, or a message to show the operator. */
export type NamedLayoutResult = { ok: true; layout: NamedLayout } | { ok: false; error: string };

const EMPTY_NAME_ERROR = "Layout name cannot be empty.";

/** The browser's `localStorage`, or null on the server and where access is denied. */
function defaultStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * One panel's placement: where it sits and whether it is expanded.
 *
 * `collapsed` panels keep their place in the order (a hidden panel that lost
 * its spot would be a panel the operator cannot find again).
 */
export interface PanelPlacement {
  id: PanelId;
  collapsed: boolean;
}

export interface DashboardLayout {
  order: PanelPlacement[];
}

function isPanelId(value: unknown): value is PanelId {
  return typeof value === "string" && (PANEL_IDS as readonly string[]).includes(value);
}

/** True for anything placement-shaped, including a panel id this build does not know. */
function isPlacementShaped(value: unknown): value is { id: string; collapsed: boolean } {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { id?: unknown; collapsed?: unknown };
  return typeof candidate.id === "string" && typeof candidate.collapsed === "boolean";
}

function isPlacement(value: unknown): value is PanelPlacement {
  return isPlacementShaped(value) && isPanelId(value.id);
}

function isDashboardLayout(value: unknown): value is DashboardLayout {
  if (typeof value !== "object" || value === null) return false;
  const { order } = value as Partial<DashboardLayout>;
  return Array.isArray(order) && order.every(isPlacement);
}

/**
 * Build the default layout.
 *
 * @returns A fresh layout in default order with every panel expanded.
 */
export function defaultLayout(): DashboardLayout {
  return {
    order: DEFAULT_LAYOUT.map((id) => ({ id, collapsed: false })),
  };
}

/**
 * Validate and reconcile a stored layout against the known panels.
 *
 * Duplicates are dropped (the first occurrence wins), unknown ids are removed,
 * and panels that exist but are missing from the stored order are appended in
 * default order — so an upgraded build never hides a new panel from an
 * operator whose stored layout predates it. Any structural failure yields the
 * default layout.
 *
 * @param value - The stored `order` array, untrusted.
 * @returns A layout naming every known panel exactly once.
 */
export function normalizeLayout(value: unknown): DashboardLayout {
  if (!Array.isArray(value)) return defaultLayout();
  const seen = new Set<PanelId>();
  const order: PanelPlacement[] = [];
  for (const entry of value) {
    if (!isPlacement(entry) || seen.has(entry.id)) continue;
    seen.add(entry.id);
    order.push({ id: entry.id, collapsed: entry.collapsed });
  }
  for (const id of DEFAULT_LAYOUT) {
    if (!seen.has(id)) order.push({ id, collapsed: false });
  }
  return { order };
}

/**
 * Migrate a version-0 payload: a bare array of placements with no envelope.
 *
 * Unknown panel ids are tolerated (normalization drops them), but a malformed
 * entry throws, which the decoder reports as a failed migration — so the stored
 * bytes are left untouched for recovery instead of being overwritten.
 */
function migrateLegacyLayout(value: unknown): DashboardLayout {
  if (!Array.isArray(value) || value.length === 0 || !value.every(isPlacementShaped)) {
    throw new Error("Invalid legacy layout");
  }
  return normalizeLayout(value);
}

function encodeLayout(layout: DashboardLayout): string {
  return encodeVersionedRecord(LAYOUT_SCHEMA, LAYOUT_VERSION, layout);
}

/**
 * Load the persisted layout, upgrading a legacy payload in place.
 *
 * @param storage - Where to read from; null when no storage is available.
 * @returns The stored layout, or the default when nothing (valid) is stored.
 */
export function loadLayout(storage: StorageLike | null = defaultStorage()): DashboardLayout {
  if (!storage) return defaultLayout();
  try {
    const raw = storage.getItem(LAYOUT_STORAGE_KEY);
    if (!raw) return defaultLayout();
    const decoded = decodeVersionedRecord({
      raw,
      schema: LAYOUT_SCHEMA,
      version: LAYOUT_VERSION,
      migrations: { 0: migrateLegacyLayout },
      validate: isDashboardLayout,
    });
    if (!decoded.ok) return defaultLayout();
    if (decoded.needsMigration) {
      writeStoredValue(storage, LAYOUT_STORAGE_KEY, encodeLayout(decoded.value));
    }
    return normalizeLayout(decoded.value.order);
  } catch {
    return defaultLayout();
  }
}

/**
 * Persist the layout, normalized. A private-mode write failure is not worth surfacing.
 *
 * @param layout - The arrangement to store.
 * @param storage - Where to write; null when no storage is available.
 * @returns Success, or the kind of storage failure. Never throws on a failed write.
 */
export function saveLayout(
  layout: DashboardLayout,
  storage: StorageLike | null = defaultStorage(),
): StorageOutcome<void> {
  return writeStoredValue(storage, LAYOUT_STORAGE_KEY, encodeLayout(normalizeLayout(layout.order)));
}

/** Truncate `index` to an integer and pin it inside a list of `length` entries. */
function clampIndex(index: number, length: number): number {
  return Math.min(Math.max(0, Math.trunc(index)), length - 1);
}

/** A copy of `items` with the entry at `from` moved to `to`, shifting the others aside. */
function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}

/**
 * Move a panel to a new zero-based index, shifting the others aside.
 *
 * @param layout - The current arrangement; never mutated.
 * @param id - The panel to move.
 * @param toIndex - The target index, clamped to the ends of the order.
 * @returns The new arrangement, or `layout` itself when nothing would move.
 */
export function reorderPanel(
  layout: DashboardLayout,
  id: PanelId,
  toIndex: number,
): DashboardLayout {
  const from = layout.order.findIndex((placement) => placement.id === id);
  if (from === -1) return layout;
  const target = clampIndex(toIndex, layout.order.length);
  if (target === from) return layout;
  return { order: moveItem(layout.order, from, target) };
}

/**
 * Reorder rendered panels while leaving unavailable panel slots untouched.
 *
 * @param layout - The current arrangement; never mutated.
 * @param id - The panel to move.
 * @param toIndex - The target index among the available panels only, clamped to their ends.
 * @param available - The panels the grid is currently rendering.
 * @returns The new arrangement, or `layout` itself when nothing would move.
 */
export function reorderAvailablePanels(
  layout: DashboardLayout,
  id: PanelId,
  toIndex: number,
  available: readonly PanelId[],
): DashboardLayout {
  // The slots, in full-layout indices, that the rendered panels occupy.
  const positions = layout.order.flatMap((placement, index) =>
    available.includes(placement.id) ? [index] : [],
  );
  const visible = positions.map((position) => layout.order[position]!);
  const from = visible.findIndex((placement) => placement.id === id);
  if (from === -1) return layout;
  const target = clampIndex(toIndex, visible.length);
  if (target === from) return layout;

  const reordered = moveItem(visible, from, target);
  const order = [...layout.order];
  positions.forEach((position, index) => {
    order[position] = reordered[index]!;
  });
  return { order };
}

/**
 * Move a panel one slot earlier or later. No-op at the ends.
 *
 * @param layout - The current arrangement; never mutated.
 * @param id - The panel to move.
 * @param direction - `"up"` for one slot earlier, `"down"` for one slot later.
 * @returns The new arrangement, or `layout` itself when nothing would move.
 */
export function movePanel(
  layout: DashboardLayout,
  id: PanelId,
  direction: "up" | "down",
): DashboardLayout {
  const index = layout.order.findIndex((placement) => placement.id === id);
  if (index === -1) return layout;
  // Stepping off either end clamps back to `index`, which reorderPanel treats as a no-op.
  return reorderPanel(layout, id, direction === "up" ? index - 1 : index + 1);
}

/**
 * Collapse or expand a panel, preserving its position.
 *
 * @param layout - The current arrangement; never mutated.
 * @param id - The panel to change.
 * @param collapsed - `true` to collapse, `false` to expand.
 * @returns A new arrangement with that panel's state replaced.
 */
export function setCollapsed(
  layout: DashboardLayout,
  id: PanelId,
  collapsed: boolean,
): DashboardLayout {
  return {
    order: layout.order.map((placement) =>
      placement.id === id ? { ...placement, collapsed } : placement,
    ),
  };
}

/**
 * The exact arrangement the reset button restores.
 *
 * @returns The default layout.
 */
export function resetLayout(): DashboardLayout {
  return defaultLayout();
}

// ── Named layouts (#378) ──────────────────────────────────────────────────────

/** Trim a name and cut it to the maximum length. */
function normalizeLayoutName(name: string): string {
  return name.trim().slice(0, MAX_LAYOUT_NAME_LENGTH);
}

/** The index of the layout called `name`, ignoring case, or -1. */
function findLayoutIndex(layouts: readonly NamedLayout[], name: string): number {
  const wanted = name.toLowerCase();
  return layouts.findIndex((entry) => entry.name.toLowerCase() === wanted);
}

/** Read one stored entry, or null when it has no usable name or layout. */
function parseNamedLayout(value: unknown): NamedLayout | null {
  if (typeof value !== "object" || value === null) return null;
  const { name, layout } = value as Partial<NamedLayout>;
  if (typeof name !== "string" || typeof layout !== "object" || layout === null) return null;
  const normalizedName = normalizeLayoutName(name);
  if (normalizedName === "") return null;
  return { name: normalizedName, layout: normalizeLayout(layout.order) };
}

function writeNamedLayouts(layouts: readonly NamedLayout[], storage: StorageLike | null): void {
  // Best-effort: in private mode or over quota the layouts stay in memory for this session.
  writeStoredValue(storage, NAMED_LAYOUTS_STORAGE_KEY, JSON.stringify(layouts));
}

/**
 * Load all saved named layouts, dropping entries that cannot be read.
 *
 * @param storage - Where to read from; null when no storage is available.
 * @returns At most `MAX_NAMED_LAYOUTS` layouts, or an empty list when none are readable.
 */
export function loadNamedLayouts(storage: StorageLike | null = defaultStorage()): NamedLayout[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(NAMED_LAYOUTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(parseNamedLayout)
      .filter((entry) => entry !== null)
      .slice(0, MAX_NAMED_LAYOUTS);
  } catch {
    return [];
  }
}

/**
 * Save a named layout, enforcing the cap and name length.
 *
 * A name that matches a saved layout (ignoring case) replaces its arrangement
 * and keeps its original casing. The cap is checked first, so at
 * `MAX_NAMED_LAYOUTS` even a replacement is refused until one is deleted.
 *
 * @param name - The operator's name for the layout; surrounding whitespace is ignored.
 * @param layout - The arrangement to save.
 * @param storage - Where to persist; null when no storage is available.
 * @returns The saved entry, or the message explaining why it was refused.
 */
export function saveNamedLayout(
  name: string,
  layout: DashboardLayout,
  storage: StorageLike | null = defaultStorage(),
): NamedLayoutResult {
  const trimmedName = name.trim();
  if (trimmedName.length === 0) return { ok: false, error: EMPTY_NAME_ERROR };
  if (trimmedName.length > MAX_LAYOUT_NAME_LENGTH) {
    return { ok: false, error: `Layout name cannot exceed ${MAX_LAYOUT_NAME_LENGTH} characters.` };
  }
  const layouts = loadNamedLayouts(storage);
  if (layouts.length >= MAX_NAMED_LAYOUTS) {
    return { ok: false, error: `Maximum of ${MAX_NAMED_LAYOUTS} named layouts reached.` };
  }
  const existingIndex = findLayoutIndex(layouts, trimmedName);
  const saved: NamedLayout = {
    name: layouts[existingIndex]?.name ?? trimmedName,
    layout: normalizeLayout(layout.order),
  };
  if (existingIndex === -1) layouts.push(saved);
  else layouts[existingIndex] = saved;
  writeNamedLayouts(layouts, storage);
  return { ok: true, layout: saved };
}

/**
 * Rename a saved named layout.
 *
 * @param oldName - The current name, matched ignoring case.
 * @param newName - The replacement; cut to `MAX_LAYOUT_NAME_LENGTH` rather than refused.
 * @param storage - Where to persist; null when no storage is available.
 * @returns The renamed entry, or the message explaining why it was refused.
 */
export function renameNamedLayout(
  oldName: string,
  newName: string,
  storage: StorageLike | null = defaultStorage(),
): NamedLayoutResult {
  const normalizedOld = normalizeLayoutName(oldName);
  const normalizedNew = normalizeLayoutName(newName);
  if (normalizedOld === "" || normalizedNew === "") return { ok: false, error: EMPTY_NAME_ERROR };
  const layouts = loadNamedLayouts(storage);
  const index = findLayoutIndex(layouts, normalizedOld);
  if (index === -1) return { ok: false, error: "Layout not found." };
  const others = layouts.filter((_, position) => position !== index);
  if (findLayoutIndex(others, normalizedNew) !== -1) {
    return { ok: false, error: "A layout with that name already exists." };
  }
  const renamed: NamedLayout = { ...layouts[index]!, name: normalizedNew };
  layouts[index] = renamed;
  writeNamedLayouts(layouts, storage);
  return { ok: true, layout: renamed };
}

/**
 * Delete a saved named layout.
 *
 * @param name - The layout's name, matched ignoring case.
 * @param storage - Where to persist; null when no storage is available.
 * @returns `true` when a layout was removed, `false` when none has that name.
 */
export function deleteNamedLayout(
  name: string,
  storage: StorageLike | null = defaultStorage(),
): boolean {
  const layouts = loadNamedLayouts(storage);
  const index = findLayoutIndex(layouts, normalizeLayoutName(name));
  if (index === -1) return false;
  layouts.splice(index, 1);
  writeNamedLayouts(layouts, storage);
  return true;
}

/**
 * Get a specific named layout by name.
 *
 * @param name - The layout's name, matched ignoring case.
 * @param storage - Where to read from; null when no storage is available.
 * @returns The saved layout, or null when none has that name.
 */
export function getNamedLayout(
  name: string,
  storage: StorageLike | null = defaultStorage(),
): NamedLayout | null {
  const layouts = loadNamedLayouts(storage);
  return layouts[findLayoutIndex(layouts, normalizeLayoutName(name))] ?? null;
}
