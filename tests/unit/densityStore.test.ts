import { test, before, beforeEach, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import { installDom } from "./domHarness.ts";
import {
  DENSITY_STORAGE_KEY,
  density,
  densityClass,
  initDensityStore,
  type Density,
} from "../../lib/guard/densityStore.ts";

describe("densityStore", () => {
  let unsubscribe: () => void;

  before(() => {
    installDom();
  });

  beforeEach(() => {
    // Clear localStorage before each test
    localStorage.clear();
  });

  afterEach(() => {
    if (unsubscribe) {
      unsubscribe();
    }
    localStorage.clear();
  });

  test("initializes with comfortable density by default", () => {
    // Initialize the store
    unsubscribe = initDensityStore();

    assert.strictEqual(density.get(), "comfortable");
  });

  test("initializes from localStorage if set", () => {
    // Set localStorage value
    localStorage.setItem("display-density", "compact");

    // Initialize the store
    unsubscribe = initDensityStore();

    assert.strictEqual(density.get(), "compact");
  });

  test("ignores invalid localStorage values", () => {
    // Set invalid localStorage value
    localStorage.setItem("display-density", "invalid");

    // Initialize the store
    unsubscribe = initDensityStore();

    // Should default to comfortable
    assert.strictEqual(density.get(), "comfortable");
  });

  test("updates localStorage when density changes", () => {
    // Initialize the store
    unsubscribe = initDensityStore();

    // Change density to compact
    density.set("compact");

    // Check localStorage was updated
    assert.strictEqual(localStorage.getItem("display-density"), "compact");

    // Change density back to comfortable
    density.set("comfortable");

    // Check localStorage was updated
    assert.strictEqual(localStorage.getItem("display-density"), "comfortable");
  });

  test("notifies subscribers when density changes", () => {
    // Initialize the store
    unsubscribe = initDensityStore();

    let changeCount = 0;
    let lastValue: "comfortable" | "compact" = "comfortable";

    const sub = density.subscribe((value) => {
      changeCount++;
      lastValue = value;
    });

    // Change the value
    density.set("compact");
    assert.strictEqual(changeCount, 1);
    assert.strictEqual(lastValue, "compact");

    // Change the value again
    density.set("comfortable");
    assert.strictEqual(changeCount, 2);
    assert.strictEqual(lastValue, "comfortable");

    sub();
  });

  test("densityClass maps both modes and falls back for anything else", () => {
    assert.equal(densityClass("compact"), "compact");
    assert.equal(densityClass("comfortable"), "comfortable");
    assert.equal(densityClass("unknown" as Density), "comfortable");
    assert.equal(densityClass(null as unknown as Density), "comfortable");
    assert.equal(densityClass(undefined as unknown as Density), "comfortable");
    assert.equal(densityClass("" as Density), "comfortable");
  });

  test("the persistence key is the documented one", () => {
    assert.equal(DENSITY_STORAGE_KEY, "display-density");
  });

  test("update derives the next value from the current one", () => {
    unsubscribe = initDensityStore();
    const seen: Density[] = [];
    const sub = density.subscribe((value) => seen.push(value));
    try {
      assert.equal(density.get(), "comfortable");
      density.update(() => "compact");
      assert.equal(density.get(), "compact");
      density.update((current) => (current === "compact" ? "comfortable" : "compact"));
      assert.equal(density.get(), "comfortable");
      assert.deepEqual(seen, ["compact", "comfortable"]);
    } finally {
      sub();
    }
  });

  test("every set notifies subscribers, even when the value is unchanged", () => {
    density.set("comfortable");
    const values: Density[] = [];
    const sub = density.subscribe((value) => values.push(value));
    try {
      density.set("comfortable");
      density.set("comfortable");
      density.set("compact");
      assert.deepEqual(values, ["comfortable", "comfortable", "compact"]);
    } finally {
      sub();
      density.set("comfortable");
    }
  });

  test("unsubscribing stops notifications and is idempotent", () => {
    let calls = 0;
    const off = density.subscribe(() => {
      calls += 1;
    });
    off();
    off();
    density.set("compact");
    density.set("comfortable");
    assert.equal(calls, 0);
  });

  test("each subscriber sees the same value until it unsubscribes", () => {
    const first: Density[] = [];
    const second: Density[] = [];
    const offFirst = density.subscribe((value) => first.push(value));
    const offSecond = density.subscribe((value) => second.push(value));
    try {
      density.set("compact");
      assert.deepEqual(first, ["compact"]);
      assert.deepEqual(second, ["compact"]);
      offFirst();
      density.set("comfortable");
      assert.deepEqual(first, ["compact"], "an unsubscribed listener stays silent");
      assert.deepEqual(second, ["compact", "comfortable"]);
    } finally {
      offSecond();
    }
  });

  test("a subscriber removed during a notification does not stop the current fan-out", () => {
    const seen: string[] = [];
    let offSecond: (() => void) | null = null;
    const offFirst = density.subscribe(() => {
      seen.push("first");
      offSecond?.();
    });
    offSecond = density.subscribe(() => seen.push("second"));
    try {
      density.set("compact");
      assert.deepEqual(seen, ["first", "second"], "set() iterates a snapshot");
      seen.length = 0;
      density.set("comfortable");
      assert.deepEqual(seen, ["first"], "and the removal holds on the next set");
    } finally {
      offFirst();
      offSecond();
    }
  });

  test("only the two exact stored values are accepted; everything else defaults", () => {
    const cases: readonly [raw: string, expected: Density][] = [
      ["compact", "compact"],
      ["comfortable", "comfortable"],
      ["COMPACT", "comfortable"],
      [" compact ", "comfortable"],
      ["", "comfortable"],
      ["2", "comfortable"],
    ];
    for (const [raw, expected] of cases) {
      localStorage.setItem(DENSITY_STORAGE_KEY, raw);
      unsubscribe = initDensityStore();
      assert.equal(density.get(), expected, `stored ${JSON.stringify(raw)}`);
      unsubscribe();
    }
    localStorage.removeItem(DENSITY_STORAGE_KEY);
    unsubscribe = initDensityStore();
    assert.equal(density.get(), "comfortable", "an absent key is the default");
  });

  test("a failed persistence write is swallowed without losing the in-memory value", () => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    let attempts = 0;
    const failingStore = {
      getItem: () => null,
      setItem: () => {
        attempts += 1;
        throw new Error("quota");
      },
    } as unknown as Storage;
    Object.defineProperty(globalThis, "localStorage", {
      value: failingStore,
      configurable: true,
      writable: true,
    });
    let off: (() => void) | null = null;
    try {
      off = initDensityStore();
      assert.doesNotThrow(() => density.set("compact"));
      assert.equal(density.get(), "compact");
      assert.equal(attempts, 1);
    } finally {
      off?.();
      if (saved) Object.defineProperty(globalThis, "localStorage", saved);
    }
  });

  test("initDensityStore is inert when localStorage is unavailable", () => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    let off: (() => void) | null = null;
    Reflect.deleteProperty(globalThis, "localStorage");
    try {
      density.set("compact");
      off = initDensityStore();
      assert.equal(density.get(), "compact", "no storage means no read and no reset");
      assert.doesNotThrow(() => density.set("comfortable"));
    } finally {
      off?.();
      if (saved) Object.defineProperty(globalThis, "localStorage", saved);
    }
  });

  test("each initDensityStore call owns an independent persistence subscription", () => {
    unsubscribe = initDensityStore();
    const offSecond = initDensityStore();
    try {
      density.set("compact");
      assert.equal(localStorage.getItem(DENSITY_STORAGE_KEY), "compact");
      unsubscribe();
      density.set("comfortable");
      assert.equal(
        localStorage.getItem(DENSITY_STORAGE_KEY),
        "comfortable",
        "the second listener still persists after the first is removed",
      );
    } finally {
      offSecond();
    }
  });
});
