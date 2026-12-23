/**
 * The local investigation timeline (#489).
 *
 * An operator working across several guards wants one compact sequence of the
 * events they are chasing, without touching the live query that produced them.
 * A feed table is a window: it holds the most recent `STREAM_BUFFER_LIMIT` rows
 * of whichever guards are tailed, and a filter or a historical range replaces
 * what is in it. Bookmarking is how a row survives that: the operator picks the
 * rows, and the timeline keeps them in ledger order across every saved guard.
 *
 * Three decisions shape this module:
 *
 *   - **A bookmark is a record of facts, not a reference into the buffer.** The
 *     row a bookmark points at leaves the table as soon as the feed fills up,
 *     the filter changes or the guard stops being tailed. So the record carries
 *     the fields the timeline displays — including both timestamps — and the
 *     link to the row is a *bonus*, reported as present or absent rather than
 *     assumed.
 *
 *   - **Ordering says what it was ordered by.** A committed row has
 *     `ledgerClosedAt`: chain time. A diagnostic row has no ledger at all — it
 *     was never broadcast — so its only time is when this console observed it.
 *     Those are not the same kind of fact, and sorting them together silently
 *     would present a local clock as chain time, so every item is labelled with
 *     which one placed it. An item with neither is not dropped: it is placed
 *     last and labelled as having nothing to order it by.
 *
 *   - **Storage is per guard, because deletion is per guard.** The bucket key is
 *     the scoped key from `guardScoped.ts`, so removing an instance removes the
 *     bookmarks it held, and a bookmark about guard B does not vanish when guard
 *     A is deleted. The bucket is keyed by the *event's* guard rather than the
 *     one on screen for exactly that reason.
 *
 * Nothing here leaves the browser: no API route, no server, no key material.
 * The timeline is a local reading aid; the live chain read stays the authority
 * on what happened.
 */

import type { GuardEvent, GuardEventKind } from "stellar-agent-guard-sdk";
import { NETWORK } from "./network.ts";
import {
  loadScopedValue,
  saveScopedValue,
  type ScopedBase,
  type ScopedOptions,
} from "./guardScoped.ts";
import type { TelemetryEvent } from "./telemetry.ts";

/**
 * The scoped base under which each guard's bookmarks are remembered. Typed as a
 * member of the closed list in `guardScoped.ts`, which `clearGuardScopedState`
 * enumerates on delete — a base outside that list would survive the guard it
 * belongs to.
 */
export const BOOKMARKS_STORAGE_BASE: ScopedBase = "bookmarks";

/**
 * How many bookmarks one guard bucket holds. The cap bounds localStorage growth
 * on a tab that runs for weeks; the oldest bookmark (by the time it was taken)
 * is the one dropped, so the sequence an operator is actively reading is the one
 * that survives.
 */
export const BOOKMARK_CAP = 50;

const ROW_ANCHOR_PREFIX = "row-";
const MERGE_KEY_SEPARATOR = "\u0000";
const DEFAULT_EVENT_KIND: GuardEventKind = "unknown";
const ISO_INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}[T ]/;

/** Chain time outranks local time when two items land on the same instant. */
const ORDERING_RANK: Record<TimelineOrdering, number> = { ledger: 0, observed: 1, missing: 2 };

/** Options controlling which network bucket and storage backend a bookmark call targets. */
export interface BookmarkOptions extends ScopedOptions {
  /** Which network's buckets to read or write. Defaults to this build's network. */
  network?: string;
}

/**
 * What one bookmark remembers about the row it came from.
 *
 * `guard` is the bucket this record lives in, and `contractId` is the guard the
 * event names for itself. They are usually the same value; they differ only for
 * an event whose contract could not be identified, which is filed under the
 * guard on screen so it still has a bucket to be deleted with.
 */
export interface BookmarkRecord {
  eventId: string;
  network: string;
  guard: string;
  kind: GuardEventKind;
  topic: string;
  /** The SDK's origin discriminator: `ledger` rows settled, `diagnostic` ones did not. */
  source: GuardEvent["source"];
  contractId: string | null;
  ledger: number | null;
  /** Chain time. Only a committed row has it. */
  ledgerClosedAt: string | null;
  /** When this console saw the event. The only time a diagnostic row can have. */
  observedAt: string | null;
  transactionHash: string | null;
  decision: string | null;
  reason: string | null;
  /** When the bookmark was taken, for the cap and for ordering what has no other time. */
  bookmarkedAt: string;
}

/** Which fact placed an item in the timeline. */
export type TimelineOrdering =
  /** A committed row, placed by the ledger that closed it. */
  | "ledger"
  /** A diagnostic row, placed by this console's clock because it has no ledger time. */
  | "observed"
  /** Nothing to place it by: listed after the dated items and labelled as such. */
  | "missing";

/** A bookmark enriched with its timeline sort basis and live table link state. */
export interface TimelineItem {
  record: BookmarkRecord;
  ordering: TimelineOrdering;
  /** The instant used to place this item; `null` when `ordering` is `"missing"`. */
  orderedAtMs: number | null;
  /** The `id` attribute of this event's row, for the link to it. */
  anchorId: string;
  /** True when that row is in the table right now. */
  rowPresent: boolean;
}

/**
 * The network and the storage seam a call acts on. Storage resolution — the
 * `localStorage` default and the no-storage fallback — belongs to
 * `guardScoped.ts`, so this only supplies the network default.
 */
function split(options?: BookmarkOptions): { network: string; scope: ScopedOptions } {
  return {
    network: options?.network ?? NETWORK.name,
    scope: options?.storage === undefined ? {} : { storage: options.storage },
  };
}

/**
 * Resolve the guard bucket address where a bookmark for `event` belongs.
 *
 * Uses the event's own `contractId` when present, falling back to `activeGuard`
 * so events without an identified contract still belong to a deletable bucket.
 *
 * @param event - Telemetry event being bookmarked.
 * @param activeGuard - Currently selected guard address in the UI.
 * @returns Guard contract address used as the scoped storage bucket.
 * @example
 * const bucket = bookmarkBucketFor(event, activeGuard);
 */
export function bookmarkBucketFor(event: TelemetryEvent, activeGuard: string): string {
  return event.contractId ?? activeGuard;
}

/**
 * Build a serializable `BookmarkRecord` snapshot from a live `TelemetryEvent`.
 *
 * @param event - Telemetry event to snapshot into the timeline record.
 * @param params - Bucket guard, bookmark creation ISO timestamp, and optional network name.
 * @returns Normalized `BookmarkRecord` carrying all fields needed for display and ordering.
 * @example
 * const record = bookmarkFromEvent(event, { guard, bookmarkedAt: new Date().toISOString() });
 */
export function bookmarkFromEvent(
  event: TelemetryEvent,
  params: { guard: string; bookmarkedAt: string; network?: string },
): BookmarkRecord {
  return {
    eventId: event.id,
    network: params.network ?? NETWORK.name,
    guard: params.guard,
    kind: event.kind,
    topic: event.topic,
    source: event.source,
    contractId: event.contractId ?? null,
    ledger: event.ledger ?? null,
    ledgerClosedAt: event.ledgerClosedAt ?? null,
    observedAt: event.observedAt ?? null,
    transactionHash: event.transactionHash ?? null,
    decision: event.decision?.result ?? null,
    reason: event.decision?.reason ?? null,
    bookmarkedAt: params.bookmarkedAt,
  };
}

/**
 * Load all valid bookmarks stored for one guard on the selected network.
 *
 * Corrupt payloads and records missing required origin fields are ignored so a
 * malformed storage entry never throws or misattributes an event.
 *
 * @param guard - Guard bucket address to read.
 * @param options - Optional network and storage overrides.
 * @returns Array of validated `BookmarkRecord` entries in stored order.
 * @example
 * const records = loadBookmarks(guard, { network: "testnet" });
 */
export function loadBookmarks(guard: string, options?: BookmarkOptions): BookmarkRecord[] {
  const { network, scope } = split(options);
  const stored = loadScopedValue<unknown>(BOOKMARKS_STORAGE_BASE, network, guard, scope);
  if (!Array.isArray(stored)) return [];
  const records: BookmarkRecord[] = [];
  for (const entry of stored) {
    const record = readRecord(entry, network);
    // An entry this build cannot attribute is not shown rather than shown wrong:
    // a bookmark with an unreadable origin is the exact row #490 warns about.
    if (record !== null) records.push(record);
  }
  return records;
}

/**
 * Persist one guard's bookmark bucket, enforcing `BOOKMARK_CAP`, and return what was kept.
 *
 * @param records - Bookmark records to store for the guard.
 * @param guard - Guard bucket address to write.
 * @param options - Optional network and storage overrides.
 * @returns Capped list of `BookmarkRecord` entries written to storage.
 * @example
 * const kept = saveBookmarks(records, guard, { network: "testnet" });
 */
export function saveBookmarks(
  records: readonly BookmarkRecord[],
  guard: string,
  options?: BookmarkOptions,
): BookmarkRecord[] {
  const { network, scope } = split(options);
  const kept = enforceCap(records);
  saveScopedValue(BOOKMARKS_STORAGE_BASE, network, guard, kept, scope);
  return kept;
}

/**
 * Add or remove the bookmark for `params.event` in the named guard bucket.
 *
 * @param params - Event to toggle, target bucket guard, timestamp, and storage options.
 * @returns `{ bookmarked, records }` indicating whether the event is now bookmarked and the saved bucket.
 * @example
 * const { bookmarked } = toggleBookmark({ event, guard, bookmarkedAt: new Date().toISOString() });
 */
export function toggleBookmark(params: {
  event: TelemetryEvent;
  guard: string;
  bookmarkedAt: string;
  options?: BookmarkOptions;
}): { bookmarked: boolean; records: BookmarkRecord[] } {
  const current = loadBookmarks(params.guard, params.options);
  const index = current.findIndex((record) => record.eventId === params.event.id);
  if (index >= 0) {
    const records = current.filter((_, position) => position !== index);
    return {
      bookmarked: false,
      records: saveBookmarks(records, params.guard, params.options),
    };
  }
  const added = bookmarkFromEvent(params.event, {
    guard: params.guard,
    bookmarkedAt: params.bookmarkedAt,
    network: split(params.options).network,
  });
  return {
    bookmarked: true,
    records: saveBookmarks([...current, added], params.guard, params.options),
  };
}

/**
 * Remove one bookmark by `eventId` from the named guard bucket and persist the result.
 *
 * Unlike `toggleBookmark`, removing an absent `eventId` is a safe no-op rather than
 * adding a new entry.
 *
 * @param params - Target `eventId`, bucket `guard`, and optional storage overrides.
 * @returns Remaining `BookmarkRecord` entries persisted in that bucket.
 * @example
 * removeBookmark({ eventId: record.eventId, guard: record.guard });
 */
export function removeBookmark(params: {
  eventId: string;
  guard: string;
  options?: BookmarkOptions;
}): BookmarkRecord[] {
  const current = loadBookmarks(params.guard, params.options);
  return saveBookmarks(
    current.filter((record) => record.eventId !== params.eventId),
    params.guard,
    params.options,
  );
}

function mergeKey(record: BookmarkRecord): string {
  return `${record.network}${MERGE_KEY_SEPARATOR}${record.guard}${MERGE_KEY_SEPARATOR}${record.eventId}`;
}

/**
 * Combine multiple guard bookmark buckets into one list, de-duplicating by
 * `(network, guard, eventId)` while preserving first-seen order.
 *
 * @param buckets - Sequence of per-guard bookmark arrays to merge.
 * @returns Flattened, de-duplicated array of `BookmarkRecord` entries.
 * @example
 * const all = mergeBookmarks([bookmarksA, bookmarksB]);
 */
export function mergeBookmarks(buckets: readonly (readonly BookmarkRecord[])[]): BookmarkRecord[] {
  const seen = new Set<string>();
  const merged: BookmarkRecord[] = [];
  for (const bucket of buckets) {
    for (const record of bucket) {
      const key = mergeKey(record);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(record);
    }
  }
  return merged;
}

function toTimelineItem(
  record: BookmarkRecord,
  visibleEventIds: ReadonlySet<string>,
): TimelineItem {
  const placed = orderingOf(record);
  return {
    record,
    ordering: placed.ordering,
    orderedAtMs: placed.ms,
    anchorId: rowAnchorId(record.eventId),
    rowPresent: visibleEventIds.has(record.eventId),
  };
}

/**
 * Build the total-ordered investigation timeline from merged bookmarks.
 *
 * Dated items are ordered chronologically (preferring chain `ledgerClosedAt` over
 * local `observedAt`), undated items appear last, and ties break deterministically
 * by ordering basis, `eventId`, and `guard`.
 *
 * @param records - Bookmark records across one or more guards.
 * @param visibleEventIds - Set of event IDs currently rendered in the feed table.
 * @returns Sorted array of `TimelineItem` entries ready for display.
 * @example
 * const timeline = buildTimeline(records, new Set(visibleEvents.map((e) => e.id)));
 */
export function buildTimeline(
  records: readonly BookmarkRecord[],
  visibleEventIds: ReadonlySet<string>,
): TimelineItem[] {
  const items = records.map((record) => toTimelineItem(record, visibleEventIds));
  items.sort(compareTimelineItems);
  return items;
}

/**
 * Determine which timestamp and ordering basis place a bookmark in the timeline.
 *
 * Prefers valid ISO-8601 `ledgerClosedAt` (`"ledger"`), falls back to valid
 * ISO-8601 `observedAt` (`"observed"`), and returns `"missing"` when neither parses.
 *
 * @param record - Bookmark record to inspect.
 * @returns Ordering classification and parsed epoch milliseconds (or `null` when `"missing"`).
 * @example
 * orderingOf(record); // { ordering: "ledger", ms: 1767225600000 }
 */
export function orderingOf(record: BookmarkRecord): {
  ordering: TimelineOrdering;
  ms: number | null;
} {
  const ledgerMs = parseInstant(record.ledgerClosedAt);
  if (ledgerMs !== null) return { ordering: "ledger", ms: ledgerMs };
  const observedMs = parseInstant(record.observedAt);
  if (observedMs !== null) return { ordering: "observed", ms: observedMs };
  return { ordering: "missing", ms: null };
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareNullableMs(aMs: number | null, bMs: number | null): number {
  if (aMs === null || bMs === null) {
    if (aMs === bMs) return 0;
    return aMs === null ? 1 : -1;
  }
  return aMs - bMs;
}

function compareTimelineItems(a: TimelineItem, b: TimelineItem): number {
  const timeOrder = compareNullableMs(a.orderedAtMs, b.orderedAtMs);
  if (timeOrder !== 0) return timeOrder;

  const rankOrder = ORDERING_RANK[a.ordering] - ORDERING_RANK[b.ordering];
  if (rankOrder !== 0) return rankOrder;

  const idOrder = compareStrings(a.record.eventId, b.record.eventId);
  if (idOrder !== 0) return idOrder;

  return compareStrings(a.record.guard, b.record.guard);
}

/**
 * Compute the injective, whitespace-free HTML `id` attribute for an event row.
 *
 * Uses `encodeURIComponent` so distinct event IDs (including topics with spaces
 * or `%`) never collide on the same DOM anchor.
 *
 * @param eventId - Telemetry event identity string.
 * @returns DOM element `id` string prefixed with `"row-"`.
 * @example
 * rowAnchorId("ledger:abc:event auth"); // "row-ledger%3Aabc%3Aevent%20auth"
 */
export function rowAnchorId(eventId: string): string {
  return `${ROW_ANCHOR_PREFIX}${encodeURIComponent(eventId)}`;
}

/**
 * The instant a timestamp names, or `null` when it names none.
 *
 * Deliberately narrower than `Date.parse`: the SDK's timestamps are ISO-8601,
 * and a value that is *not* one must not be silently placed. `Date.parse("0")`
 * is `946681200000` — New Year's Eve 1999 — so a bare number arriving in place
 * of a close time would sort the item to the start of history rather than tell
 * the operator it has no ordering data.
 */
function parseInstant(value: string | null | undefined): number | null {
  if (typeof value !== "string") return null;
  if (!ISO_INSTANT_PATTERN.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function readTakenAtMs(record: BookmarkRecord): number {
  return parseInstant(record.bookmarkedAt) ?? 0;
}

/** Keep the newest `BOOKMARK_CAP` bookmarks in the bucket. */
function enforceCap(records: readonly BookmarkRecord[]): BookmarkRecord[] {
  if (records.length <= BOOKMARK_CAP) return [...records];
  const byAge = [...records].sort(
    (a, b) => readTakenAtMs(a) - readTakenAtMs(b) || compareStrings(a.eventId, b.eventId),
  );
  return byAge.slice(byAge.length - BOOKMARK_CAP);
}

function readRecord(entry: unknown, network: string): BookmarkRecord | null {
  if (typeof entry !== "object" || entry === null) return null;
  const raw = entry as Record<string, unknown>;
  if (typeof raw.eventId !== "string" || raw.eventId === "") return null;
  if (typeof raw.guard !== "string" || raw.guard === "") return null;
  if (raw.source !== "ledger" && raw.source !== "diagnostic") return null;
  return {
    eventId: raw.eventId,
    network: typeof raw.network === "string" ? raw.network : network,
    guard: raw.guard,
    kind: typeof raw.kind === "string" ? (raw.kind as GuardEventKind) : DEFAULT_EVENT_KIND,
    topic: typeof raw.topic === "string" ? raw.topic : "",
    source: raw.source,
    contractId: nullableString(raw.contractId),
    ledger: typeof raw.ledger === "number" && Number.isFinite(raw.ledger) ? raw.ledger : null,
    ledgerClosedAt: nullableString(raw.ledgerClosedAt),
    observedAt: nullableString(raw.observedAt),
    transactionHash: nullableString(raw.transactionHash),
    decision: nullableString(raw.decision),
    reason: nullableString(raw.reason),
    bookmarkedAt: typeof raw.bookmarkedAt === "string" ? raw.bookmarkedAt : "",
  };
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}
