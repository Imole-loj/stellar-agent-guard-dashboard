/**
 * Hardening tests for issues #777, #781, #782 and #783:
 * clipboard secret refusal + scan memoisation, browser storage leak audit,
 * and wallet-session expiry.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  CLIPBOARD_SCAN_CACHE_LIMIT,
  SECRET_CLIPBOARD_REFUSAL,
  clipboardScanCacheSizeForTest,
  clipboardSecurityIssue,
  copyToClipboard,
  resetClipboardCacheForTest,
  secureContextOk,
  type ClipboardWriter,
} from "../../lib/guard/clipboard.ts";
import {
  auditBrowserStorage,
  findStorageValueLeaks,
  type AuditableStorage,
} from "../../lib/guard/storage.ts";
import { WALLET_SESSION_TTL_MS, createWalletSessionGuard } from "../../lib/guard/walletSession.ts";

const SECRET_SEED = `S${"A".repeat(55)}`;
const GUARD_ADDRESS = "CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44";
const TX_HASH = "bcd8eac52d6efb50eb2c8d7d9650493da9be7fe73b0be18a450282fa24006579";

function capturingWriter(): { writer: ClipboardWriter; texts: string[] } {
  const texts: string[] = [];
  return {
    texts,
    writer: {
      writeText: async (text: string) => {
        texts.push(text);
      },
    },
  };
}

test("wallet session expiry rejects stale tokens and supports renewal (#783)", () => {
  let clock = 1_000;
  const guard = createWalletSessionGuard({ ttlMs: 5_000, now: () => clock });
  assert.equal(guard.generation, 0);
  const token = guard.begin();
  assert.equal(guard.expiresAt(), 6_000);
  assert.equal(guard.remainingMs(), 5_000);
  assert.equal(guard.isCurrent(token), true);
  assert.equal(guard.accept(token, "wallet"), "wallet");

  clock = 5_500;
  assert.equal(guard.renew(), true);
  assert.equal(guard.expiresAt(), 10_500);

  clock = 10_500;
  assert.equal(guard.isExpired(), true);
  assert.equal(guard.isCurrent(token), false, "an expired session is not current");
  assert.equal(guard.accept(token, "wallet"), null, "an expired answer is not adopted");
  assert.equal(guard.remainingMs(), 0);
  assert.equal(guard.renew(), false, "an expired session cannot be renewed");

  const next = guard.begin();
  assert.equal(guard.isExpired(), false, "a new attempt starts a fresh session");
  assert.equal(guard.isCurrent(next), true);
  assert.equal(guard.expiresAt(), 15_500);
});

test("wallet session invalidation clears the deadline and ttl 0 disables expiry (#783)", () => {
  let clock = 10;
  const expiring = createWalletSessionGuard({ ttlMs: 100, now: () => clock });
  const token = expiring.begin();
  expiring.invalidate();
  assert.equal(expiring.expiresAt(), null);
  assert.equal(expiring.isCurrent(token), false);
  assert.equal(expiring.remainingMs(), null);

  const permanent = createWalletSessionGuard({ ttlMs: 0, now: () => clock });
  const permanentToken = permanent.begin();
  clock = 999_999_999;
  assert.equal(permanent.isCurrent(permanentToken), true);
  assert.equal(permanent.renew(), true);
  assert.equal(permanent.expiresAt(), null);
});

test("wallet session keeps the numeric initial-generation signature (#783)", () => {
  const guard = createWalletSessionGuard(7);
  assert.equal(guard.generation, 7);
  assert.equal(guard.begin(), 8);
  assert.ok(WALLET_SESSION_TTL_MS > 0);
});

test("GuardProvider schedules disconnect at the session deadline (#783)", () => {
  const source = readFileSync("components/GuardProvider.tsx", "utf8");
  assert.match(source, /sessionGuardRef\.current\.expiresAt\(\)/);
  assert.match(source, /sessionGuardRef\.current\.isExpired\(\)\) disconnect\(\)/);
});

test("clipboard refuses secret seeds and credential-like content without echoing it (#781)", async () => {
  resetClipboardCacheForTest();
  const { writer, texts } = capturingWriter();
  const forbidden = [
    SECRET_SEED,
    `key: ${SECRET_SEED}`,
    "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
    "https://user:hunter2@rpc.example.org/secret",
    "https://rpc.example.org/?api_key=topsecret",
    "Bearer abcdefghijklmnop",
    '{"privateKey":"abc123"}',
    '{"mnemonic":"one two three"}',
  ];
  for (const value of forbidden) {
    const result = await copyToClipboard(value, writer);
    assert.equal(result.ok, false, `expected refusal for ${value.slice(0, 24)}`);
    assert.equal(result.ok === false && result.error, SECRET_CLIPBOARD_REFUSAL);
    assert.equal(
      result.ok === false && result.error.includes(SECRET_SEED),
      false,
      "the refusal never echoes the secret",
    );
  }
  assert.deepEqual(texts, [], "writeText is never called for refused values");

  const nonString = await copyToClipboard(123 as unknown as string, writer);
  assert.equal(nonString.ok, false);
});

test("clipboard still copies public addresses and hashes exactly (#781)", async () => {
  resetClipboardCacheForTest();
  const { writer, texts } = capturingWriter();
  assert.deepEqual(await copyToClipboard(GUARD_ADDRESS, writer), { ok: true });
  assert.deepEqual(await copyToClipboard(TX_HASH, writer), { ok: true });
  assert.deepEqual(texts, [GUARD_ADDRESS, TX_HASH]);
  assert.equal(clipboardSecurityIssue(GUARD_ADDRESS), null);
  assert.equal(clipboardSecurityIssue(TX_HASH), null);
});

test("clipboard scan results are memoised in a bounded cache (#777)", () => {
  resetClipboardCacheForTest();
  for (let i = 0; i < 100; i += 1) {
    assert.equal(clipboardSecurityIssue(GUARD_ADDRESS), null);
  }
  assert.equal(clipboardScanCacheSizeForTest(), 1, "repeated input is cached once");

  for (let i = 0; i < CLIPBOARD_SCAN_CACHE_LIMIT + 20; i += 1) {
    clipboardSecurityIssue(`clean-value-${i}`);
  }
  assert.equal(
    clipboardScanCacheSizeForTest(),
    CLIPBOARD_SCAN_CACHE_LIMIT,
    "cache stays bounded regardless of input count",
  );
  assert.equal(clipboardSecurityIssue(GUARD_ADDRESS), null, "evicted entries still scan correctly");
});

test("secureContextOk reflects secure context and clipboard availability", () => {
  resetClipboardCacheForTest();
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalNavigator = (globalThis as { navigator?: unknown }).navigator;
  try {
    const writer = capturingWriter().writer;
    Object.defineProperty(globalThis, "navigator", {
      value: { clipboard: writer },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: { isSecureContext: true },
      configurable: true,
      writable: true,
    });
    assert.equal(secureContextOk(), true);
    Object.defineProperty(globalThis, "window", {
      value: { isSecureContext: false },
      configurable: true,
      writable: true,
    });
    assert.equal(secureContextOk(), false, "changed secure flag invalidates the probe cache");
  } finally {
    resetClipboardCacheForTest();
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
    if (originalNavigator === undefined) delete (globalThis as { navigator?: unknown }).navigator;
    else (globalThis as { navigator?: unknown }).navigator = originalNavigator;
  }
});

function memoryStorage(
  entries: Record<string, string>,
): AuditableStorage & { entries: Record<string, string> } {
  return {
    entries,
    get length() {
      return Object.keys(this.entries).length;
    },
    key(index: number) {
      return Object.keys(this.entries)[index] ?? null;
    },
    getItem(key: string) {
      return Object.prototype.hasOwnProperty.call(this.entries, key) ? this.entries[key]! : null;
    },
  };
}

test("storage audit finds secret-like values without echoing them (#782)", () => {
  const storage = memoryStorage({
    layout: '{"order":["overview","telemetry"]}',
    seed: `operator key ${SECRET_SEED}`,
    creds: "https://user:hunter2@rpc.example.org/private?token=topsecret",
    json: '{"privateKey":"abc123"}',
    pem: "-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----",
    auth: "Bearer abcdefghijklmnop",
    [SECRET_SEED]: "value",
  });
  const report = auditBrowserStorage(storage, "localStorage");
  assert.equal(report.errors, 0);
  assert.equal(report.clean, false);
  assert.equal(report.scannedKeys, 7);
  assert.ok(report.findings.some((f) => f.key === "seed" && f.reason === "Stellar secret seed"));
  assert.ok(
    report.findings.some((f) => f.key === "creds" && f.reason === "embedded URL credentials"),
  );
  assert.ok(report.findings.some((f) => f.key === "creds" && f.reason === "URL secret parameter"));
  assert.ok(
    report.findings.some((f) => f.key === "json" && f.reason === "secret-bearing JSON field"),
  );
  assert.ok(report.findings.some((f) => f.key === "pem" && f.reason === "private key material"));
  assert.ok(report.findings.some((f) => f.key === "auth" && f.reason === "bearer token"));
  assert.ok(
    report.findings.some((f) => f.key === "[redacted-key]" && f.reason === "Stellar secret seed"),
  );

  const serialized = JSON.stringify(report);
  for (const leaked of [
    SECRET_SEED,
    "hunter2",
    "topsecret",
    "abc123",
    "MIIabc",
    "abcdefghijklmnop",
  ]) {
    assert.equal(serialized.includes(leaked), false, `report must not echo ${leaked.slice(0, 8)}`);
  }
});

test("storage audit reports clean storage, null storage and read errors (#782)", () => {
  const cleanStorage = memoryStorage({
    layout: '{"order":["overview"]}',
    address: GUARD_ADDRESS,
  });
  const clean = auditBrowserStorage(cleanStorage);
  assert.equal(clean.clean, true);
  assert.equal(clean.scannedKeys, 2);
  assert.deepEqual(clean.findings, []);

  const empty = auditBrowserStorage(null);
  assert.equal(empty.clean, true);
  assert.equal(empty.scannedKeys, 0);

  const broken: AuditableStorage = {
    length: 2,
    key: (index) => (index === 0 ? "ok" : "denied"),
    getItem: (key) => {
      if (key === "denied") throw new Error("SecurityError");
      return `value ${SECRET_SEED}`;
    },
  };
  const partial = auditBrowserStorage(broken);
  assert.equal(partial.errors, 1);
  assert.equal(partial.clean, false);
  assert.ok(partial.findings.some((f) => f.key === "ok"));

  assert.deepEqual(findStorageValueLeaks(""), []);
  assert.deepEqual(findStorageValueLeaks("plain value"), []);
});
