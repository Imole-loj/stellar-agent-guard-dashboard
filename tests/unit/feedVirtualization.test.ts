import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  COMPACT_FEED_ROW_HEIGHT,
  DEFAULT_FEED_ROW_HEIGHT,
  FALLBACK_VIEWPORT_HEIGHT,
  VIRTUALIZE_ROW_THRESHOLD,
  VIRTUAL_OVERSCAN_ROWS,
  computeVirtualWindow,
  feedRowHeight,
} from "../../lib/guard/feedVirtualization.ts";

describe("feed virtualization window", () => {
  it("renders short feeds in full without spacers", () => {
    const window = computeVirtualWindow({
      totalRows: 12,
      scrollTop: 200,
      viewportHeight: 600,
      rowHeight: 44,
    });
    assert.equal(window.virtualized, false);
    assert.equal(window.startIndex, 0);
    assert.equal(window.endIndex, 12);
    assert.equal(window.visibleCount, 12);
    assert.equal(window.topSpacerHeight, 0);
    assert.equal(window.bottomSpacerHeight, 0);
  });

  it("renders only the viewport plus overscan for large feeds", () => {
    const window = computeVirtualWindow({
      totalRows: 10_000,
      scrollTop: 44 * 500,
      viewportHeight: 440,
      rowHeight: 44,
      overscan: 4,
    });
    assert.equal(window.virtualized, true);
    assert.equal(window.startIndex, 496);
    assert.equal(window.endIndex, 500 + 10 + 4);
    assert.equal(window.visibleCount, 18);
    assert.equal(window.topSpacerHeight, 496 * 44);
    assert.equal(window.bottomSpacerHeight, (10_000 - 514) * 44);
    assert.ok(window.visibleCount < 100, "mounted rows stay bounded");
  });

  it("clamps at the top and bottom edges", () => {
    const top = computeVirtualWindow({
      totalRows: 500,
      scrollTop: -50,
      viewportHeight: 440,
      rowHeight: 44,
    });
    assert.equal(top.startIndex, 0);
    assert.equal(top.topSpacerHeight, 0);

    const bottom = computeVirtualWindow({
      totalRows: 500,
      scrollTop: 999_999,
      viewportHeight: 440,
      rowHeight: 44,
    });
    assert.equal(bottom.endIndex, 500);
    assert.equal(bottom.bottomSpacerHeight, 0);
    assert.ok(bottom.startIndex < bottom.endIndex, "the last rows stay mounted");
    assert.ok(bottom.visibleCount >= 1);
  });

  it("falls back safely for partial or invalid measurements", () => {
    const window = computeVirtualWindow({
      totalRows: 100,
      scrollTop: Number.NaN,
      viewportHeight: 0,
      rowHeight: -1,
      overscan: Number.NaN,
      threshold: VIRTUALIZE_ROW_THRESHOLD,
    });
    assert.equal(window.virtualized, true);
    assert.equal(window.startIndex, 0);
    assert.equal(
      window.endIndex,
      Math.ceil(FALLBACK_VIEWPORT_HEIGHT / DEFAULT_FEED_ROW_HEIGHT) + VIRTUAL_OVERSCAN_ROWS,
    );
    assert.ok(Number.isFinite(window.topSpacerHeight));
    assert.ok(Number.isFinite(window.bottomSpacerHeight));
  });

  it("handles empty and negative totals without throwing", () => {
    const empty = computeVirtualWindow({
      totalRows: 0,
      scrollTop: 100,
      viewportHeight: 400,
      rowHeight: 44,
    });
    assert.equal(empty.virtualized, false);
    assert.equal(empty.visibleCount, 0);
    const negative = computeVirtualWindow({
      totalRows: -20,
      scrollTop: 0,
      viewportHeight: 400,
      rowHeight: 44,
    });
    assert.equal(negative.endIndex, 0);
  });

  it("uses smaller row heights for compact density", () => {
    assert.equal(feedRowHeight("comfortable"), DEFAULT_FEED_ROW_HEIGHT);
    assert.equal(feedRowHeight("compact"), COMPACT_FEED_ROW_HEIGHT);
    assert.ok(COMPACT_FEED_ROW_HEIGHT < DEFAULT_FEED_ROW_HEIGHT);
  });
});
