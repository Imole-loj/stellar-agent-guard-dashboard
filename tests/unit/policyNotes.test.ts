import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  allowlistNoteEntries,
  allowlistNoteKey,
  loadAllowlistNotes,
  saveAllowlistNotes,
} from "../../lib/guard/policyNotes.ts";
import { scopedStorageKey } from "../../lib/guard/guardScoped.ts";
import type { StorageLike } from "../../lib/guard/instance.ts";

const GUARD_A = "CAYJZT4XH5SWDXNR7MZJCCUBIDAT2KZDDUTZ7OZQEMKCPJGD4P3X4CU7";
const GUARD_B = "CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44";

function memoryStorage(): StorageLike {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: (key) => data.delete(key),
  };
}

describe("operator-owned allowlist notes", () => {
  it("distinguishes entry kinds and extracts protocol contract IDs", () => {
    assert.notEqual(allowlistNoteKey("asset", "C123"), allowlistNoteKey("protocol", "C123"));
    assert.deepEqual(allowlistNoteEntries("C123:swap,deposit\nC456\nC123:withdraw", "protocol"), [
      "C123",
      "C456",
    ]);
    assert.deepEqual(allowlistNoteEntries("A\nA, B\n", "recipient"), ["A", "B"]);
  });

  it("keeps notes isolated by guard and network", () => {
    const storage = memoryStorage();
    const key = allowlistNoteKey("recipient", "G123");
    saveAllowlistNotes("testnet", GUARD_A, { [key]: "vendor payout" }, { storage });
    saveAllowlistNotes("testnet", GUARD_B, { [key]: "other guard" }, { storage });
    saveAllowlistNotes("mainnet", GUARD_A, { [key]: "mainnet purpose" }, { storage });

    assert.deepEqual(loadAllowlistNotes("testnet", GUARD_A, { storage }), {
      [key]: "vendor payout",
    });
    assert.deepEqual(loadAllowlistNotes("testnet", GUARD_B, { storage }), {
      [key]: "other guard",
    });
    assert.deepEqual(loadAllowlistNotes("mainnet", GUARD_A, { storage }), {
      [key]: "mainnet purpose",
    });
    assert.equal(
      storage.getItem(scopedStorageKey("policyNotes", "testnet", GUARD_A)) !== null,
      true,
    );
  });

  it("ignores malformed stored note values", () => {
    const storage = memoryStorage();
    storage.setItem(
      scopedStorageKey("policyNotes", "testnet", GUARD_A),
      JSON.stringify({ "asset:C123": "Treasury", invalid: 123 }),
    );
    assert.deepEqual(loadAllowlistNotes("testnet", GUARD_A, { storage }), {
      "asset:C123": "Treasury",
    });
  });
});
