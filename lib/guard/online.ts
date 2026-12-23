"use client";

/**
 * Connectivity, and what the console may claim while it is gone (issue #348).
 *
 * The service worker serves a cached app shell offline, which is useful for
 * opening the console and dangerous for reading it: an offline shell must not
 * make last-known values look like current chain state, and no write may be
 * prepared when the live read it needs cannot complete. This module holds the
 * one browser signal for that (`navigator.onLine` and its events) and the rule
 * that turns it, plus a failed live read, into a single visible statement.
 *
 * `online === false` is trustworthy; `online === true` only means a network
 * interface exists, so a failed read still disables writes on its own.
 */

import { useSyncExternalStore } from "react";

let online = true;

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function setOnline(value: boolean): void {
  if (online === value) return;
  online = value;
  emit();
}

if (typeof window !== "undefined") {
  online = navigator.onLine;
  window.addEventListener("online", () => setOnline(true));
  window.addEventListener("offline", () => setOnline(false));
}

/**
 * Returns the current connectivity state as a stable primitive for `useSyncExternalStore`.
 *
 * @returns `true` when the browser reports network connectivity, `false` when offline.
 */
export function onlineSnapshot(): boolean {
  return online;
}

/**
 * Subscribe to browser connectivity changes.
 *
 * @param listener - Callback invoked whenever the online status transitions.
 * @returns Unsubscribe function that removes `listener` from active subscribers.
 */
export function subscribeOnline(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Test seam: drive connectivity without a browser's events.
 *
 * @param value - Connectivity state to set for subsequent snapshots.
 */
export function setOnlineForTest(value: boolean): void {
  setOnline(value);
}

/**
 * Subscribe to live browser connectivity.
 * The server snapshot is `true` because no connector exists during SSR;
 * the first client render reads the real value.
 *
 * @returns Current connectivity boolean (`true` when online).
 */
export function useOnlineStatus(): boolean {
  return useSyncExternalStore(subscribeOnline, onlineSnapshot, () => true);
}

export const OFFLINE_SHELL_TITLE = "Offline — cached app shell, not live chain data";

/**
 * Spoken once through the shell's announcement queue when connectivity drops.
 * The visible notice is not a live region of its own: every announcement in
 * this console leaves through `announce()`, so it inherits the queue's
 * ordering, deduplication and cap.
 */
export const OFFLINE_ANNOUNCEMENT =
  "Offline. This is the cached app shell, not live chain data, and write actions are unavailable until a live read succeeds.";

export const WRITES_UNAVAILABLE_TITLE = "Write actions are unavailable until a live read succeeds";

export interface OfflineView {
  /** Whether anything should be shown at all. */
  visible: boolean;
  /** True whenever writes must not be offered. */
  writesDisabled: boolean;
  title: string;
  detail: string;
}

/**
 * Return the sanitized origin label that offline detection is allowed to display.
 *
 * Connectivity is detected from the browser's own online signal, not by
 * probing an RPC URL. When an endpoint is mentioned alongside an offline state
 * it is reduced to its scheme, host and port: path segments, query strings,
 * fragments and embedded credentials never leave this function. Anything that
 * is not a parseable http(s) URL becomes the generic label, so malformed input
 * cannot be reflected back into the UI or a log line.
 *
 * @param endpoint - Raw endpoint URL string.
 * @returns Origin string (`scheme://host[:port]`) for valid `http(s)` URLs, or `"the configured endpoint"`.
 */
export function safeOfflineEndpoint(endpoint: string): string {
  if (typeof endpoint !== "string" || endpoint.length === 0 || endpoint.length > 2048) {
    return "the configured endpoint";
  }
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return "the configured endpoint";
    }
    return parsed.origin;
  } catch {
    return "the configured endpoint";
  }
}

function formatEndpointNote(endpoint: string | undefined): string {
  if (endpoint === undefined) return "";
  return ` Offline detection is passive (browser connectivity only) and does not probe ${safeOfflineEndpoint(endpoint)}.`;
}

function blockedOfflineView(title: string, detail: string): OfflineView {
  return { visible: true, writesDisabled: true, title, detail };
}

/**
 * Evaluate what an offline or read-blocked console may display and allow.
 *
 * Kept out of the components so the three states — online and readable, offline
 * with a cached shell, online but the required live read failed — are testable
 * without a browser.
 *
 * @param input - Connectivity, live-read status, and optional endpoint label.
 * @param input.online - Whether the browser currently reports network connectivity.
 * @param input.liveReadFailed - Whether the preflight live read failed.
 * @param input.endpoint - Optional RPC endpoint; only its sanitized origin is ever shown.
 * @returns Structured view model indicating notice visibility, copy, and write lock state.
 */
export function evaluateOffline(input: {
  online: boolean;
  liveReadFailed: boolean;
  /** Optional RPC endpoint; only its sanitized origin is ever shown. */
  endpoint?: string;
}): OfflineView {
  if (input.online && !input.liveReadFailed) {
    return { visible: false, writesDisabled: false, title: "", detail: "" };
  }

  const endpointNote = formatEndpointNote(input.endpoint);

  if (!input.online) {
    return blockedOfflineView(
      OFFLINE_SHELL_TITLE,
      "There is no network connection, so any values on screen are from the last successful live read — not current chain state — and the interface itself may be the cached shell. Nothing can be prepared or submitted until a live read succeeds." +
        endpointNote,
    );
  }

  return blockedOfflineView(
    WRITES_UNAVAILABLE_TITLE,
    "The live read a write must preflight failed, so the console will not submit blind. Retry the read; write actions re-enable as soon as it succeeds." +
      endpointNote,
  );
}
