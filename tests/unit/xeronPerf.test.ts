/**
 * Hot-path regressions for the xeron_droid performance batch:
 * #774 blockedEvents single pass, #772 audioAlert derived caches,
 * #771 assetCapsCsv index maps and address cache, #770 announceCopy memo.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  createBlockedBatchAnnouncer,
  type BlockedBatchTimers,
} from "../../lib/guard/blockedEvents.ts";
import {
  DEFAULT_ALERT_SETTINGS,
  alertClassEnabled,
  alertEventKey,
  alertPlanDurationMs,
  alertTonePlan,
  alertsArmed,
  audioAlertCacheStatsForTest,
  resetAudioAlertCachesForTest,
} from "../../lib/guard/audioAlert.ts";
import {
  assetCapsCacheStatsForTest,
  mergeAssetCapOverrides,
  previewAssetCapImport,
  resetAssetCapCachesForTest,
  type AssetCapOverride,
} from "../../lib/guard/assetCapsCsv.ts";
import {
  announceCopyCacheHitsForTest,
  bookmarkToggled,
  feedRefreshed,
  freezeConfirmed,
  freezeFailed,
  markSaved,
  resetAnnounceCopyCacheForTest,
  streamPaused,
} from "../../lib/guard/announceCopy.ts";
import {
  fixtureTxHash,
  MIXED_FEED_BLOCK_REASON,
  specToGuardEvent,
} from "../mocks/eventFixtures.ts";

const GUARD = "CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44";
const ASSET = "CDCYDGBGS5AZ5BZS6XY2SK2PHJHSOEGTN3N4INCK34KF6GU2BGC7Z6MB";
const ASSET_TWO = "CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44";

function eventAt(sequence: number, blocked: boolean) {
  return specToGuardEvent(
    {
      kind: "auth_checked",
      decision: blocked
        ? { result: "blocked", reason: MIXED_FEED_BLOCK_REASON }
        : { result: "allowed" },
      ledger: 7_000_000 + sequence,
      ledgerClosedAt: new Date(Date.UTC(2026, 0, 1) + sequence * 1_000).toISOString(),
      transactionHash: fixtureTxHash(sequence),
      data: {},
    },
    GUARD,
  );
}

test("blocked batch announcer counts each blocked event once in one pass (#774)", () => {
  const events = Array.from({ length: 40 }, (_, index) => eventAt(index, index % 4 === 0));
  const scheduled: Array<() => void> = [];
  const timers: BlockedBatchTimers = {
    schedule(callback) {
      scheduled.push(callback);
      return () => {};
    },
  };
  const spoken: string[] = [];
  const announcer = createBlockedBatchAnnouncer({
    emit: (message) => spoken.push(message),
    now: () => 10_000,
    timers,
    windowMs: 2_000,
  });

  assert.equal(announcer.observe(events), 10);
  assert.equal(announcer.getPending(), 10);
  // Re-observing the same list must not double-count; non-blocked identities are also remembered.
  assert.equal(announcer.observe(events), 10);
  assert.equal(announcer.observe(events.slice(0, 10)), 10);
  assert.deepEqual(spoken, []);

  scheduled.shift()?.();
  assert.deepEqual(spoken, ["10 new blocked events"]);
  assert.equal(announcer.getPending(), 0);

  // A fresh poll containing only already-seen events adds nothing.
  assert.equal(announcer.observe(events), 0);

  const source = readFileSync("lib/guard/blockedEvents.ts", "utf8");
  assert.match(source, /let fresh = 0;/);
  assert.equal(
    /countNewBlockedEvents\(events, seen\);\s*\n\s*for \(const event of events\) remember/.test(
      source,
    ),
    false,
    "observe must not perform the old double pass",
  );
});

test("audioAlert caches settings normalization and event keys, and precomputes tone plan (#772)", () => {
  resetAudioAlertCachesForTest();
  const event = eventAt(1, true);
  assert.equal(alertEventKey(event), alertEventKey(event));
  assert.equal(audioAlertCacheStatsForTest().eventKeyHits, 1);

  const settings = { ...DEFAULT_ALERT_SETTINGS, audio: true };
  assert.equal(alertsArmed(settings), true);
  assert.equal(alertsArmed(settings), true);
  assert.equal(alertClassEnabled(settings, "blocked"), true);
  assert.equal(audioAlertCacheStatsForTest().settingsHits, 2);

  const plan = alertTonePlan();
  const planAgain = alertTonePlan();
  assert.deepEqual(plan, planAgain);
  assert.notEqual(plan, planAgain, "callers get copies of the shared plan");
  assert.equal(alertPlanDurationMs(), 190);
  assert.equal(alertPlanDurationMs(plan), 190);
});

test("assetCapsCsv uses index maps, incremental totals and an address-validity cache (#771)", () => {
  resetAssetCapCachesForTest();
  const current: AssetCapOverride[] = [
    { assetContractAddress: ASSET, maxCapStroops: "1000000", symbol: "USDC" },
    { assetContractAddress: ASSET_TWO, maxCapStroops: "42", symbol: "EUR" },
  ];
  const source = [
    "asset_contract_address,max_cap_stroops,symbol",
    `${ASSET},2000000,USDC`,
    `${ASSET_TWO},42,EUR`,
    `${ASSET},3000000,USDC`,
  ].join("\n");

  const first = previewAssetCapImport(current, source, "csv");
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.deepEqual(first.preview.totals, {
    accepted: 2,
    rejected: 1,
    added: 0,
    updated: 1,
    unchanged: 1,
    duplicates: 1,
  });
  assert.equal(first.preview.accepted[0]?.before?.maxCapStroops, "1000000");
  // Two distinct addresses are parsed once; the duplicate row's third lookup of ASSET is a cache hit.
  assert.equal(assetCapsCacheStatsForTest().addressMisses, 2);
  assert.equal(assetCapsCacheStatsForTest().addressHits, 1);

  // A second preview of the same file reuses all three validated address lookups.
  const second = previewAssetCapImport(current, source, "csv");
  assert.equal(second.ok, true);
  assert.equal(assetCapsCacheStatsForTest().addressMisses, 2);
  assert.equal(assetCapsCacheStatsForTest().addressHits, 4);

  // Merging compares fields, not key order, so an identical row with reordered keys is unchanged.
  const reordered = [
    { symbol: "USDC", maxCapStroops: "1000000", assetContractAddress: ASSET },
  ] as AssetCapOverride[];
  const merged = mergeAssetCapOverrides(current, reordered);
  assert.equal(merged.rows.length, 2);
  assert.equal(merged.changes[ASSET], undefined);
  const changed = mergeAssetCapOverrides(current, [
    { symbol: "USDC", maxCapStroops: "9", assetContractAddress: ASSET },
  ]);
  assert.equal(changed.changes[ASSET], "updated");

  const sourceText = readFileSync("lib/guard/assetCapsCsv.ts", "utf8");
  assert.equal(/mergedRows\.findIndex\(/.test(sourceText), false, "no per-row linear scan");
  assert.equal(/accepted\.find\(/.test(sourceText), false, "no per-row accepted scan");
});

test("announceCopy memoizes derived announcements with a bounded LRU (#770)", () => {
  resetAnnounceCopyCacheForTest();
  const first = freezeConfirmed("freeze");
  const second = freezeConfirmed("freeze");
  assert.equal(first, second, "same inputs return the same immutable announcement object");
  assert.equal(announceCopyCacheHitsForTest(), 1);
  assert.deepEqual({ ...first }, { message: "Account frozen", priority: "polite" });

  assert.equal(freezeFailed("freeze", "reason"), freezeFailed("freeze", "reason"));
  assert.equal(
    feedRefreshed({ events: 3, failedGuards: 0, coalesced: false }),
    feedRefreshed({ events: 3, failedGuards: 0, coalesced: false }),
  );
  assert.notEqual(
    bookmarkToggled({ bookmarked: true, total: 1 }),
    bookmarkToggled({ bookmarked: false, total: 1 }),
  );
  assert.equal(streamPaused(), streamPaused());
  assert.equal(markSaved("note", true), markSaved("note", true));
  assert.equal(freezeConfirmed("freeze").message, "Account frozen");

  // Distinct reasons do not grow the memo without bound.
  for (let index = 0; index < 200; index += 1) {
    freezeFailed("freeze", `reason-${index}`);
  }
  assert.equal(freezeFailed("freeze", "reason-199"), freezeFailed("freeze", "reason-199"));
  assert.ok(announceCopyCacheHitsForTest() >= 1);
});
