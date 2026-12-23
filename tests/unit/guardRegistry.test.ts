/**
 * The saved-guard registry: CRUD, per-network namespacing and the one-time v1
 * migration. These are the pure-storage guarantees the switcher depends on, so
 * every write is checked against a fake `Storage` rather than a browser.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  INSTANCE_LIMIT,
  INSTANCE_REGISTRY_SCHEMA,
  INSTANCE_REGISTRY_VERSION,
  INSTANCE_STORAGE_PREFIX,
  KNOWN_INSTANCES,
  KNOWN_INSTANCE_ADDED_AT,
  LEGACY_INSTANCE_STORAGE_KEY,
  defaultGuard,
  defaultGuardLabel,
  defaultInstance,
  findInstance,
  instanceStorageKey,
  isKnownInstance,
  loadInstances,
  loadSavedInstances,
  looksLikeContractAddress,
  rememberInstance,
  renameInstance,
  removeInstance,
  removeInstances,
  restoreInstances,
  type GuardInstance,
  type StorageLike,
} from "../../lib/guard/instance.ts";
import {
  captureRegistryBackup,
  planBulkCleanup,
  restoreRegistryBackup,
  type RegistryBackup,
} from "../../lib/guard/registry.ts";

const PHASE1 = KNOWN_INSTANCES[0]!.guard;
const PHASE2 = KNOWN_INSTANCES[1]!.guard;
const ADDED = "CBLQLJAG72M4XQRJMQHSKYIFVHQD7LNTNOQH2GRMCMBWMSLBSLTGTJC7";
const OTHER = "CDCYDGBGS5AZ5BZS6XY2SK2PHJHSOEGTN3N4INCK34KF6GU2BGC7Z6MB";

function memoryStorage(
  initial: Record<string, string> = {},
): StorageLike & { dump(): Record<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => (data.has(key) ? (data.get(key) as string) : null),
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
    dump: () => Object.fromEntries(data),
  };
}

/** A syntactically valid, unique `C…` address, used to fill past the storage cap. */
function syntheticAddress(index: number): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const low = alphabet[index % alphabet.length]!;
  const high = alphabet[Math.floor(index / alphabet.length) % alphabet.length]!;
  return `C${"A".repeat(53)}${low}${high}`;
}

describe("loading and defaults", () => {
  it("offers the known instances with a network and addedAt when storage is empty", () => {
    const loaded = loadInstances({ storage: memoryStorage() });
    assert.deepEqual(
      loaded.map((instance) => instance.guard),
      KNOWN_INSTANCES.map((instance) => instance.guard),
    );
    for (const instance of loaded) {
      assert.equal(instance.network, "testnet");
      assert.equal(instance.addedAt, KNOWN_INSTANCE_ADDED_AT);
    }
  });

  it("is inert without storage (server render, private mode)", () => {
    assert.equal(loadInstances({ storage: null }).length, KNOWN_INSTANCES.length);
  });

  it("drops corrupted, non-array and invalid entries instead of throwing", () => {
    const corrupt = memoryStorage({ [instanceStorageKey("testnet")]: "{ not json" });
    assert.equal(loadInstances({ storage: corrupt }).length, KNOWN_INSTANCES.length);

    const notArray = memoryStorage({ [instanceStorageKey("testnet")]: '{"a":1}' });
    assert.equal(loadInstances({ storage: notArray }).length, KNOWN_INSTANCES.length);

    const mixed = memoryStorage({
      [instanceStorageKey("testnet")]: JSON.stringify([
        { guard: ADDED, label: "Good" },
        { guard: "not-an-address", label: "Bad" },
        { guard: OTHER, label: "   " },
      ]),
    });
    const loaded = loadInstances({ storage: mixed });
    // Both valid addresses survive; the blank label falls back to a default.
    const added = loaded.find((instance) => instance.guard === ADDED)!;
    assert.equal(added.label, "Good");
    const other = loaded.find((instance) => instance.guard === OTHER)!;
    assert.equal(other.label, defaultGuardLabel(OTHER));
    assert.equal(
      loaded.some((instance) => instance.guard === "not-an-address"),
      false,
    );
  });

  it("caps the saved list at INSTANCE_LIMIT", () => {
    const entries = Array.from({ length: INSTANCE_LIMIT + 20 }, (_, index) => ({
      guard: syntheticAddress(index),
      label: `Guard ${index}`,
      network: "testnet",
      addedAt: KNOWN_INSTANCE_ADDED_AT,
      provenance: "test",
    }));
    const storage = memoryStorage({ [instanceStorageKey("testnet")]: JSON.stringify(entries) });
    const saved = loadInstances({ storage }).filter((instance) => !isKnownInstance(instance.guard));
    assert.equal(saved.length, INSTANCE_LIMIT);
  });
});

describe("adding and remembering", () => {
  it("persists under the network-namespaced key with the full shape", () => {
    const storage = memoryStorage();
    const saved = rememberForTest(ADDED, "Treasury", "testnet", storage);
    const entry = saved.find((instance) => instance.guard === ADDED)!;
    assert.equal(entry.label, "Treasury");
    assert.equal(entry.network, "testnet");
    assert.match(entry.addedAt, /^\d{4}-\d{2}-\d{2}T/);
    const raw = storage.dump()[instanceStorageKey("testnet")];
    assert.ok(raw, "written under the namespaced key");
    assert.equal(
      storage.dump()[instanceStorageKey("mainnet")],
      undefined,
      "not written to another network",
    );
  });

  it("namespaces per network: a Testnet guard never appears in the Mainnet list", () => {
    const storage = memoryStorage();
    rememberForTest(ADDED, "Testnet guard", "testnet", storage);
    const mainnet = loadInstances({ network: "mainnet", storage });
    assert.equal(
      mainnet.some((instance) => instance.guard === ADDED),
      false,
    );
    assert.equal(instanceStorageKey("mainnet"), `${INSTANCE_STORAGE_PREFIX}.mainnet`);
  });

  it("does not duplicate or overwrite a known instance", () => {
    const storage = memoryStorage();
    const saved = rememberForTest(PHASE1, "Renamed by add", "testnet", storage);
    assert.equal(saved.find((instance) => instance.guard === PHASE1)!.label, "Phase 1 guard");
    assert.equal(saved.filter((instance) => instance.guard === PHASE1).length, 1);
  });
});

describe("rename and delete", () => {
  it("renames a saved instance in place", () => {
    const storage = memoryStorage();
    rememberForTest(ADDED, "Old", "testnet", storage);
    const renamed = renameInstance(ADDED, "New", { storage });
    assert.equal(renamed.find((instance) => instance.guard === ADDED)!.label, "New");
    // Persisted: a fresh load still sees the new name.
    assert.equal(findInstance(ADDED, { storage })!.label, "New");
  });

  it("renames a known instance with a shadow override that wins on load", () => {
    const storage = memoryStorage();
    const renamed = renameInstance(PHASE2, "My Phase 2", { storage });
    const matches = renamed.filter((instance) => instance.guard === PHASE2);
    assert.equal(matches.length, 1, "the known instance is not duplicated");
    assert.equal(matches[0]!.label, "My Phase 2");
    assert.match(matches[0]!.provenance, /Renamed from this browser/);
  });

  it("ignores a blank rename rather than wiping the label", () => {
    const storage = memoryStorage();
    rememberForTest(ADDED, "Keep me", "testnet", storage);
    const after = renameInstance(ADDED, "   ", { storage });
    assert.equal(after.find((instance) => instance.guard === ADDED)!.label, "Keep me");
  });

  it("removes a saved instance and leaves the rest and the known ones", () => {
    const storage = memoryStorage();
    rememberForTest(ADDED, "A", "testnet", storage);
    rememberForTest(OTHER, "B", "testnet", storage);
    const after = removeInstance(ADDED, { storage });
    assert.equal(
      after.some((instance) => instance.guard === ADDED),
      false,
    );
    assert.equal(
      after.some((instance) => instance.guard === OTHER),
      true,
    );
    assert.equal(
      after.filter((instance) => isKnownInstance(instance.guard)).length,
      KNOWN_INSTANCES.length,
    );
  });

  it("cannot delete a build-seeded instance", () => {
    const storage = memoryStorage();
    const after = removeInstance(PHASE1, { storage });
    assert.equal(
      after.some((instance) => instance.guard === PHASE1),
      true,
    );
  });
});

describe("v1 → v2 migration", () => {
  it("leaves a partially malformed legacy list unchanged for recovery", () => {
    const raw = JSON.stringify([
      { guard: ADDED, label: "Legacy" },
      { guard: "not-an-address", label: "Malformed" },
    ]);
    const storage = memoryStorage({ [LEGACY_INSTANCE_STORAGE_KEY]: raw });
    loadInstances({ storage });
    assert.equal(storage.dump()[LEGACY_INSTANCE_STORAGE_KEY], raw);
    assert.equal(storage.dump()[instanceStorageKey("testnet")], undefined);
  });

  it("adopts legacy entries into the current network and removes the old key", () => {
    const storage = memoryStorage({
      [LEGACY_INSTANCE_STORAGE_KEY]: JSON.stringify([{ guard: ADDED, label: "Legacy" }]),
    });
    const loaded = loadInstances({ storage });
    const migrated = loaded.find((instance) => instance.guard === ADDED)!;
    assert.ok(migrated, "the legacy entry survives");
    assert.equal(migrated.network, "testnet", "adopted into the current network");
    assert.match(migrated.addedAt, /^\d{4}-\d{2}-\d{2}T/, "given an addedAt");
    assert.equal(storage.dump()[LEGACY_INSTANCE_STORAGE_KEY], undefined, "legacy key removed");
    assert.ok(storage.dump()[instanceStorageKey("testnet")], "written to the v2 key");
  });

  it("runs only when the v2 key is absent, so an emptied v2 list is not re-seeded", () => {
    const storage = memoryStorage({
      [instanceStorageKey("testnet")]: "[]",
      [LEGACY_INSTANCE_STORAGE_KEY]: JSON.stringify([{ guard: ADDED, label: "Legacy" }]),
    });
    const loaded = loadInstances({ storage });
    assert.equal(
      loaded.some((instance) => instance.guard === ADDED),
      false,
      "no re-seed",
    );
    assert.ok(storage.dump()[LEGACY_INSTANCE_STORAGE_KEY], "legacy key is left alone");
  });

  it("does not migrate for a different network's first load", () => {
    const storage = memoryStorage({
      [LEGACY_INSTANCE_STORAGE_KEY]: JSON.stringify([{ guard: ADDED, label: "Legacy" }]),
    });
    const mainnet = loadInstances({ network: "mainnet", storage });
    assert.equal(
      mainnet.some((instance) => instance.guard === ADDED),
      false,
    );
    // The migration is not consumed: Testnet's first load can still adopt it.
    const testnet = loadInstances({ network: "testnet", storage });
    assert.equal(
      testnet.some((instance) => instance.guard === ADDED),
      true,
    );
  });
});

function rememberForTest(
  guard: string,
  label: string,
  network: string,
  storage: StorageLike,
): ReturnType<typeof loadInstances> {
  return rememberInstance(guard, label, { network, storage });
}

// ── Issue #302: one reviewed bulk cleanup, with a one-step restore ─────────

describe("bulk cleanup of stale registry entries", () => {
  it("refuses an empty selection rather than reading it as everything", () => {
    const plan = planBulkCleanup({
      instances: loadInstances({ storage: memoryStorage() }),
      selected: [],
    });
    assert.equal(plan.ok, false);
    assert.equal(plan.ok === false ? plan.kind : "", "empty");
    assert.match(plan.ok === false ? plan.error : "", /Select at least one/);

    const blanks = planBulkCleanup({
      instances: [],
      selected: ["", "   ", ""],
    });
    assert.equal(blanks.ok, false);
    assert.equal(blanks.ok === false ? blanks.kind : "", "empty");
  });

  it("offers the exact addresses and labels the confirmation must show", () => {
    const storage = memoryStorage();
    rememberForTest(ADDED, "Treasury", "testnet", storage);
    rememberForTest(OTHER, "Hot wallet", "testnet", storage);
    const plan = planBulkCleanup({
      instances: loadInstances({ storage }),
      selected: [ADDED, OTHER],
    });
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.deepEqual(
      plan.entries.map((entry) => [entry.guard, entry.label, entry.network]),
      [
        [ADDED, "Treasury", "testnet"],
        [OTHER, "Hot wallet", "testnet"],
      ],
    );
    assert.deepEqual(plan.skipped, []);
  });

  it("collapses duplicate selections so an address is confirmed once", () => {
    const storage = memoryStorage();
    rememberForTest(ADDED, "Treasury", "testnet", storage);
    const plan = planBulkCleanup({
      instances: loadInstances({ storage }),
      selected: [ADDED, ` ${ADDED} `, ADDED],
    });
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.deepEqual(
      plan.entries.map((entry) => entry.guard),
      [ADDED],
    );
  });

  it("keeps build-seeded guards and names them as skipped", () => {
    const storage = memoryStorage();
    rememberForTest(ADDED, "Treasury", "testnet", storage);
    const instances = loadInstances({ storage });

    const mixed = planBulkCleanup({ instances, selected: [PHASE1, ADDED] });
    assert.equal(mixed.ok, true);
    if (!mixed.ok) return;
    assert.deepEqual(
      mixed.entries.map((entry) => entry.guard),
      [ADDED],
    );
    assert.deepEqual(mixed.skipped, [PHASE1]);

    const onlyKnown = planBulkCleanup({ instances, selected: [PHASE1, PHASE2] });
    assert.equal(onlyKnown.ok, false);
    assert.equal(onlyKnown.ok === false ? onlyKnown.kind : "", "unchanged");
    assert.deepEqual(onlyKnown.ok === false ? onlyKnown.skipped : [], [PHASE1, PHASE2]);
  });

  it("removes several saved entries in one write and leaves the rest", () => {
    const storage = memoryStorage();
    rememberForTest(ADDED, "A", "testnet", storage);
    rememberForTest(OTHER, "B", "testnet", storage);
    const third = syntheticAddress(3);
    rememberForTest(third, "C", "testnet", storage);

    const result = removeInstances([ADDED, ` ${OTHER} `, ADDED], { storage });
    assert.equal(result.ok, true);
    assert.deepEqual(result.removed, [ADDED, OTHER], "the duplicate is removed once");

    const remaining = loadInstances({ storage });
    assert.equal(
      remaining.some((instance) => instance.guard === ADDED || instance.guard === OTHER),
      false,
    );
    assert.equal(
      remaining.some((instance) => instance.guard === third),
      true,
      "an unselected entry survives",
    );
    assert.equal(
      remaining.filter((instance) => isKnownInstance(instance.guard)).length,
      KNOWN_INSTANCES.length,
      "build-seeded guards are untouched",
    );
  });

  it("never deletes a build-seeded guard, even when one is named", () => {
    const storage = memoryStorage();
    rememberForTest(ADDED, "A", "testnet", storage);
    const result = removeInstances([PHASE1, ADDED], { storage });
    assert.equal(result.ok, true);
    assert.deepEqual(result.removed, [ADDED]);
    assert.equal(
      loadInstances({ storage }).some((instance) => instance.guard === PHASE1),
      true,
    );
  });

  it("reports a storage failure without leaving the list half-written", () => {
    const backing = memoryStorage();
    rememberForTest(ADDED, "A", "testnet", backing);
    const failing: StorageLike = {
      getItem: backing.getItem,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: (key: string) => backing.removeItem?.(key),
    };

    const result = removeInstances([ADDED], { storage: failing });
    assert.equal(result.ok, false, "the write is reported, not thrown");
    assert.deepEqual(result.removed, []);
    assert.equal(
      loadInstances({ storage: backing }).some((instance) => instance.guard === ADDED),
      true,
      "the stored list is exactly as it was",
    );
  });

  it("restores the previous registry in one step, keeping entries added since", () => {
    const storage = memoryStorage();
    rememberForTest(ADDED, "A", "testnet", storage);
    rememberForTest(OTHER, "B", "testnet", storage);
    const backup = captureRegistryBackup({ storage, activeGuard: ADDED });

    assert.equal(removeInstances([ADDED, OTHER], { storage }).ok, true);
    assert.equal(
      loadInstances({ storage }).some((instance) => !isKnownInstance(instance.guard)),
      false,
      "the saved list is empty after the cleanup",
    );

    const later = syntheticAddress(7);
    rememberForTest(later, "Added after the backup", "testnet", storage);

    const restored = restoreRegistryBackup(backup, { storage });
    assert.equal(restored.ok, true);
    assert.equal(restored.error, null);
    const saved = loadInstances({ storage }).filter((instance) => !isKnownInstance(instance.guard));
    assert.deepEqual(saved.map((instance) => instance.guard).sort(), [ADDED, OTHER, later].sort());
    assert.equal(backup.activeGuard, ADDED, "the backup remembers what was on screen");
  });

  it("refuses a restore that names another network", () => {
    const storage = memoryStorage();
    rememberForTest(ADDED, "A", "testnet", storage);
    const backup = captureRegistryBackup({ storage });

    const result = restoreRegistryBackup(backup, { storage, network: "mainnet" });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /another network/);
    assert.equal(
      loadInstances({ storage }).some((instance) => instance.guard === ADDED),
      true,
      "nothing was written",
    );
  });

  it("never merges another network's entries into this bucket", () => {
    const storage = memoryStorage();
    const foreign: GuardInstance = {
      guard: OTHER,
      label: "Mainnet guard",
      network: "mainnet",
      addedAt: KNOWN_INSTANCE_ADDED_AT,
      provenance: "test",
    };
    const result = restoreInstances([foreign], { storage });
    assert.equal(result.ok, true);
    assert.equal(
      loadInstances({ storage }).some((instance) => instance.guard === OTHER),
      false,
      "a Testnet bucket never receives a Mainnet address",
    );
  });
});

// ── Issue #481: what `docs/guides/registry-backups.md` claims about a backup ─
//
// The guide's whole value is the boundary: a backup is this browser's address
// list, and everything else about a guard is chain state re-read on each
// refresh. Each test below pins one sentence of that guide, including the two
// places the code is weaker than an operator would assume — the label a restore
// overwrites, and the network refusal the fleet undo never triggers.

describe("registry backup contents and restore conflicts (issue #481)", () => {
  it("captures the envelope's four fields and each entry's five, and nothing else", () => {
    const storage = memoryStorage();
    rememberForTest(ADDED, "Treasury", "testnet", storage);
    rememberForTest(OTHER, "Hot wallet", "testnet", storage);

    const backup = captureRegistryBackup({ storage, activeGuard: ADDED });

    assert.deepEqual(Object.keys(backup).sort(), [
      "activeGuard",
      "capturedAt",
      "entries",
      "network",
    ]);
    assert.equal(backup.network, "testnet");
    assert.equal(backup.activeGuard, ADDED);
    assert.equal(backup.entries.length, 2);

    // The complete `GuardInstance`: five keys, no more. This is the assertion
    // that falsifies the guide's "what each entry holds" table.
    for (const entry of backup.entries) {
      assert.deepEqual(Object.keys(entry).sort(), [
        "addedAt",
        "guard",
        "label",
        "network",
        "provenance",
      ]);
    }
    const treasury = backup.entries.find((entry) => entry.guard === ADDED)!;
    assert.deepEqual(treasury, {
      guard: ADDED,
      label: "Treasury",
      network: "testnet",
      addedAt: treasury.addedAt,
      provenance: "Added from this browser.",
    });
    assert.match(treasury.addedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

    // A backup carries no policy, no status, no spend and no key material,
    // because none of it reaches this store on any path.
    const serialized = JSON.stringify(backup);
    for (const absent of [
      "per_tx_cap",
      "window_cap",
      "window_secs",
      "dms_grace_secs",
      "allow_any_recipient",
      "recipients",
      "protocols",
      "admin_frozen",
      "heartbeat_expired",
      "last_heartbeat",
      "paused",
      "secret",
      "private_key",
      "signature",
    ]) {
      assert.ok(!serialized.includes(absent), `a backup must not carry ${absent}`);
    }
  });

  it("excludes build-seeded guards, but captures the saved shadow a rename creates", () => {
    const storage = memoryStorage();
    rememberForTest(ADDED, "Treasury", "testnet", storage);

    const seeded = captureRegistryBackup({ storage });
    assert.deepEqual(
      seeded.entries.map((entry) => entry.guard),
      [ADDED],
      "the selector offers the known guards, but a capture never contains them",
    );
    for (const known of KNOWN_INSTANCES) {
      assert.equal(
        seeded.entries.some((entry) => entry.guard === known.guard),
        false,
        "a build-seeded instance is a constant, not stored state",
      );
    }

    // Renaming a seeded guard writes a saved entry, so the operator's name
    // survives a cleanup even though the address was never at risk.
    renameInstance(PHASE1, "Our Phase 1", { storage });
    const renamed = captureRegistryBackup({ storage });
    const shadow = renamed.entries.find((entry) => entry.guard === PHASE1);
    assert.ok(shadow, "the rename is stored, so the capture holds it");
    assert.equal(shadow!.label, "Our Phase 1");
    assert.match(shadow!.provenance, /^Renamed from this browser\./);
  });

  it("restores the captured label over a rename made after the capture", () => {
    const storage = memoryStorage();
    rememberForTest(ADDED, "Treasury", "testnet", storage);
    const backup = captureRegistryBackup({ storage });

    renameInstance(ADDED, "Cold - do not touch", { storage });
    assert.equal(findInstance(ADDED, { storage })!.label, "Cold - do not touch");

    const result = restoreRegistryBackup(backup, { storage });

    // Merge is `[...entries, ...saved]` with first-seen winning, so the older
    // capture wins the address and the operator's rename is silently lost.
    assert.equal(result.ok, true);
    assert.equal(result.error, null, "no conflict is reported for the overwritten label");
    assert.equal(findInstance(ADDED, { storage })!.label, "Treasury");
  });

  it("drops another network's entry when restoring a backup, and says nothing", () => {
    const storage = memoryStorage();
    const local: GuardInstance = {
      guard: ADDED,
      label: "Testnet guard",
      network: "testnet",
      addedAt: KNOWN_INSTANCE_ADDED_AT,
      provenance: "test",
    };
    const foreign: GuardInstance = { ...local, guard: OTHER, network: "mainnet" };
    const backup: RegistryBackup = {
      network: "testnet",
      capturedAt: "2026-11-01T00:00:00.000Z",
      activeGuard: "",
      entries: [local, foreign],
    };

    const result = restoreRegistryBackup(backup, { storage });

    assert.equal(result.ok, true);
    assert.equal(result.error, null, "a dropped entry is not reported");
    const saved = loadInstances({ storage }).filter((instance) => !isKnownInstance(instance.guard));
    assert.deepEqual(
      saved.map((instance) => instance.guard),
      [ADDED],
    );
    assert.equal(
      storage.dump()[instanceStorageKey("mainnet")],
      undefined,
      "the other network's bucket is not written either",
    );
  });

  it("drops a malformed address in a captured backup instead of throwing", () => {
    const storage = memoryStorage();
    rememberForTest(ADDED, "Treasury", "testnet", storage);
    const backup = captureRegistryBackup({ storage });
    const malformed: GuardInstance = {
      guard: "GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNO",
      label: "Not a contract address",
      network: "testnet",
      addedAt: KNOWN_INSTANCE_ADDED_AT,
      provenance: "test",
    };
    backup.entries.push(malformed);

    const result = restoreRegistryBackup(backup, { storage });

    assert.equal(result.ok, true, "the restore completes; the bad entry is skipped");
    assert.equal(result.error, null);
    assert.equal(
      loadInstances({ storage }).some((instance) => instance.guard === malformed.guard),
      false,
    );
    assert.equal(findInstance(ADDED, { storage }) !== null, true, "the valid entry survived");
  });

  it("reports no network refusal when the caller names no target network", () => {
    const storage = memoryStorage();
    rememberForTest(ADDED, "Treasury", "testnet", storage);
    const backup = captureRegistryBackup({ storage });

    // The guard reads `options.network ?? backup.network`, so with no target
    // passed `backup.network !== network` can never be true and the refusal in
    // "refuses a restore that names another network" above is unreachable from
    // this call shape. Only the per-entry filter in `restoreInstances` protects
    // the bucket here (see the guide's network-scoping section).
    const defaulted = restoreRegistryBackup(backup, { storage });
    assert.equal(defaulted.ok, true);
    assert.equal(defaulted.error, null);
    assert.equal(findInstance(ADDED, { storage }) !== null, true);
  });

  it("with no options at all writes the backup's own bucket, as the fleet undo does", () => {
    const storage = memoryStorage();
    rememberForTest(ADDED, "Treasury", "testnet", storage);
    rememberForTest(OTHER, "Hot wallet", "testnet", storage);
    const backup = captureRegistryBackup({ storage, activeGuard: ADDED });
    assert.equal(removeInstances([ADDED, OTHER], { storage }).ok, true);

    // `restoreRegistry` in `components/GuardProvider.tsx` calls
    // `restoreRegistryBackup(backup)` with no second argument, so storage comes
    // from `window.localStorage` and the target network from the backup itself.
    type BrowserWindow = { localStorage: StorageLike };
    const globalScope = globalThis as unknown as { window?: BrowserWindow };
    const previousWindow = globalScope.window;
    globalScope.window = { localStorage: storage };
    try {
      const result = restoreRegistryBackup(backup);
      assert.equal(result.ok, true);
      assert.equal(result.error, null);
      const saved = loadInstances({ storage }).filter(
        (instance) => !isKnownInstance(instance.guard),
      );
      assert.deepEqual(saved.map((instance) => instance.guard).sort(), [ADDED, OTHER].sort());
      assert.ok(
        storage.dump()[instanceStorageKey(backup.network)],
        "written to the bucket the backup names",
      );
      assert.equal(
        storage.dump()[instanceStorageKey("mainnet")],
        undefined,
        "and to no other bucket",
      );
    } finally {
      if (previousWindow === undefined) delete globalScope.window;
      else globalScope.window = previousWindow;
    }
  });

  it("caps a restore at INSTANCE_LIMIT, so what falls off is what was added later", () => {
    const storage = memoryStorage();
    const captured = Array.from({ length: 30 }, (_, index) => syntheticAddress(index));
    for (const guard of captured)
      rememberForTest(guard, `Captured ${guard.slice(-4)}`, "testnet", storage);
    const backup = captureRegistryBackup({ storage });
    assert.equal(backup.entries.length, 30);

    // The cleanup takes the captured entries away, then 50 different guards are
    // added. A restore now has 80 candidates for a 50-entry store.
    assert.equal(removeInstances(captured, { storage }).ok, true);
    const addedLater = Array.from({ length: 50 }, (_, index) => syntheticAddress(index + 30));
    for (const guard of addedLater)
      rememberForTest(guard, `Later ${guard.slice(-4)}`, "testnet", storage);

    const result = restoreRegistryBackup(backup, { storage });
    assert.equal(result.ok, true);
    assert.equal(result.error, null, "the truncated entries are not reported");

    const saved = loadInstances({ storage }).filter((instance) => !isKnownInstance(instance.guard));
    assert.equal(saved.length, INSTANCE_LIMIT);
    for (const guard of captured) {
      assert.ok(
        saved.some((instance) => instance.guard === guard),
        "the backup is restored first",
      );
    }
    for (const guard of addedLater.slice(0, 20)) {
      assert.ok(saved.some((instance) => instance.guard === guard));
    }
    for (const guard of addedLater.slice(20)) {
      assert.equal(
        saved.some((instance) => instance.guard === guard),
        false,
        "the merge is cut after the captured entries, so the newest saves are the ones lost",
      );
    }
  });
});

// ── Characterization tests (#731) ───────────────────────────────────────────

describe("instance.ts characterization edge cases (#731)", () => {
  it("defaultInstance and defaultGuard match the first known instance", () => {
    assert.deepEqual(defaultInstance(), KNOWN_INSTANCES[0]);
    assert.equal(defaultGuard(), KNOWN_INSTANCES[0]!.guard);
  });

  it("defaultGuardLabel formats a 6-char prefix and 4-char suffix with an ellipsis", () => {
    assert.equal(defaultGuardLabel(ADDED), `Guard ${ADDED.slice(0, 6)}…${ADDED.slice(-4)}`);
  });

  it("looksLikeContractAddress validates C-prefixed 56-char base32 strings with trimming", () => {
    assert.equal(looksLikeContractAddress(ADDED), true);
    assert.equal(looksLikeContractAddress(`  ${ADDED}\n`), true);
    assert.equal(looksLikeContractAddress(""), false);
    assert.equal(looksLikeContractAddress(`G${ADDED.slice(1)}`), false);
    assert.equal(looksLikeContractAddress(ADDED.toLowerCase()), false);
    assert.equal(looksLikeContractAddress(`${ADDED.slice(0, 55)}0`), false);
    assert.equal(looksLikeContractAddress(`${ADDED.slice(0, 55)}8`), false);
    assert.equal(looksLikeContractAddress(ADDED.slice(0, 55)), false);
    assert.equal(looksLikeContractAddress(`${ADDED}A`), false);
  });

  it("rememberInstance falls back to defaultGuardLabel, updates existing label, and caps tail at INSTANCE_LIMIT", () => {
    const storage = memoryStorage();
    rememberInstance(` ${ADDED} `, "   ", { storage });
    const first = findInstance(ADDED, { storage })!;
    assert.equal(first.label, defaultGuardLabel(ADDED));
    assert.equal(first.provenance, "Added from this browser.");

    rememberInstance(ADDED, "  Updated  ", { storage });
    const updated = findInstance(ADDED, { storage })!;
    assert.equal(updated.label, "Updated");
    assert.equal(updated.addedAt, first.addedAt);
    assert.equal(updated.provenance, first.provenance);

    for (let i = 0; i < INSTANCE_LIMIT; i += 1) {
      rememberInstance(syntheticAddress(i), `S${i}`, { storage });
    }
    const saved = loadSavedInstances({ storage });
    assert.equal(saved.length, INSTANCE_LIMIT);
    assert.equal(
      saved.some((entry) => entry.guard === ADDED),
      false,
      "oldest entry is trimmed when slicing last INSTANCE_LIMIT entries",
    );
  });

  it("renameInstance ignores unknown guards and findInstance handles missing/known lookups", () => {
    const storage = memoryStorage();
    const before = renameInstance(ADDED, "Unknown", { storage });
    assert.equal(before.length, KNOWN_INSTANCES.length);
    assert.equal(findInstance(ADDED, { storage }), null);
    assert.equal(findInstance(PHASE1, { storage })?.guard, PHASE1);
  });

  it("removeInstances skips storage writes on no-op selections and restoreInstances reports write failure", () => {
    let writes = 0;
    const countingStorage: StorageLike = {
      getItem: () => null,
      setItem: () => {
        writes += 1;
      },
    };
    const noop = removeInstances(["", PHASE1], { storage: countingStorage });
    assert.deepEqual(noop, { ok: true, removed: [], instances: KNOWN_INSTANCES });
    assert.equal(writes, 0);

    const failingStorage: StorageLike = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    const failedRestore = restoreInstances(
      [
        {
          guard: ADDED,
          label: "Restored",
          network: "testnet",
          addedAt: KNOWN_INSTANCE_ADDED_AT,
          provenance: "backup",
        },
      ],
      { storage: failingStorage },
    );
    assert.equal(failedRestore.ok, false);
    assert.equal(failedRestore.restored, 0);
  });

  it("migrates valid v0/v1 payloads in place, deduplicates stored guards, and leaves future versions untouched", () => {
    const key = instanceStorageKey("testnet");
    const v0Storage = memoryStorage({
      [key]: JSON.stringify([
        { guard: ADDED, label: "First" },
        { guard: ADDED, label: "Duplicate" },
      ]),
    });
    const loaded = loadSavedInstances({ storage: v0Storage });
    assert.deepEqual(
      loaded.map((i) => [i.guard, i.label]),
      [[ADDED, "First"]],
    );
    const migratedRaw = JSON.parse(v0Storage.dump()[key]!) as {
      schema: string;
      version: number;
      data: GuardInstance[];
    };
    assert.equal(migratedRaw.schema, INSTANCE_REGISTRY_SCHEMA);
    assert.equal(migratedRaw.version, INSTANCE_REGISTRY_VERSION);

    const futurePayload = JSON.stringify({
      schema: INSTANCE_REGISTRY_SCHEMA,
      version: INSTANCE_REGISTRY_VERSION + 1,
      data: [{ guard: ADDED, label: "Future" }],
    });
    const futureStorage = memoryStorage({ [key]: futurePayload });
    assert.equal(loadInstances({ storage: futureStorage }).length, KNOWN_INSTANCES.length);
    assert.equal(futureStorage.dump()[key], futurePayload);

    const throwingStorage: StorageLike = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {},
    };
    assert.equal(loadInstances({ storage: throwingStorage }).length, KNOWN_INSTANCES.length);
  });
});
