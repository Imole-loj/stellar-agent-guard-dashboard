/**
 * Security and consistency checks for the travis605_oss batch:
 * #791 rpcPool bounds, #790 network config/mixed-network validation,
 * #788 strict versioned-storage envelopes, and the SPEC state-model inventory.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  MAX_CURSOR_KEY_LENGTH,
  MAX_RPC_CURSORS,
  MAX_RPC_LISTENERS,
  MAX_RPC_POOL_ENDPOINTS,
  RpcPool,
} from "../../lib/guard/rpcPool.ts";
import {
  assertNetworkConfig,
  networkConfigProblem,
  resolveNetworkConfig,
  validateNetworkConfig,
  type NetworkConfig,
} from "../../lib/guard/network.ts";
import { decodeVersionedRecord, encodeVersionedRecord } from "../../lib/guard/versionedStorage.ts";

const TESTNET: NetworkConfig = {
  name: "testnet",
  rpcUrl: "https://soroban-testnet.stellar.org",
  passphrase: "Test SDF Network ; September 2015",
};

test("RpcPool bounds fallback endpoints, cursors and listeners (#791)", () => {
  const fallbacks = Array.from({ length: 50 }, (_, index) => `https://rpc-${index}.example.com`);
  const pool = new RpcPool("https://primary.example.com/", [
    TESTNET.rpcUrl,
    ...fallbacks,
    ...fallbacks,
  ]);
  assert.ok(pool.fallbackUrls.length <= MAX_RPC_POOL_ENDPOINTS - 1);
  assert.equal(
    new Set(pool.fallbackUrls).size,
    pool.fallbackUrls.length,
    "fallbacks are de-duplicated",
  );
  assert.equal(
    pool.fallbackUrls.includes(pool.primaryUrl),
    false,
    "primary is not its own fallback",
  );

  for (let index = 0; index < MAX_RPC_CURSORS + 100; index += 1) {
    pool.setCursor(`cursor-${index}`, `https://endpoint-${index}.example.com`);
  }
  assert.equal(pool.cursorCount, MAX_RPC_CURSORS);
  assert.equal(
    pool.getCursor("https://endpoint-0.example.com"),
    null,
    "oldest cursors are evicted",
  );
  assert.equal(
    pool.getCursor(`https://endpoint-${MAX_RPC_CURSORS + 99}.example.com`),
    `cursor-${MAX_RPC_CURSORS + 99}`,
    "newest cursors are kept",
  );

  // Updating an existing key refreshes its slot without growing the map.
  pool.setCursor("updated", `https://endpoint-${MAX_RPC_CURSORS + 99}.example.com`);
  assert.equal(pool.getCursor(`https://endpoint-${MAX_RPC_CURSORS + 99}.example.com`), "updated");
  assert.equal(pool.cursorCount, MAX_RPC_CURSORS);

  // Overlong keys and blank keys are ignored rather than stored.
  pool.setCursor("value", "x".repeat(MAX_CURSOR_KEY_LENGTH + 1));
  pool.setCursor("value", "   ");
  assert.equal(pool.cursorCount, MAX_RPC_CURSORS);

  let endpointCalls = 0;
  const listener = () => {
    endpointCalls += 1;
  };
  pool.onEndpointChange(listener);
  pool.onEndpointChange(listener);
  pool.switchEndpoint("https://next.example.com");
  assert.equal(endpointCalls, 1, "duplicate listener registration does not double-fire");

  const many = Array.from({ length: MAX_RPC_LISTENERS + 10 }, (_, index) => () => index);
  for (const fn of many) pool.onNetworkChange(fn);
  assert.ok(
    (pool as unknown as { networkListeners: unknown[] }).networkListeners.length <=
      MAX_RPC_LISTENERS,
  );
});

test("networkConfigProblem accepts matching networks and local sandbox config (#790)", () => {
  assert.equal(networkConfigProblem(TESTNET), null);
  assert.equal(validateNetworkConfig(TESTNET), null);
  assert.equal(assertNetworkConfig(TESTNET).rpcUrl, TESTNET.rpcUrl);
  assert.equal(
    networkConfigProblem({
      name: "local",
      rpcUrl: "http://localhost:8000/soroban/rpc",
      passphrase: "Standalone Network ; February 2017",
    }),
    null,
  );
  assert.equal(
    networkConfigProblem({
      name: "mainnet",
      rpcUrl: "https://soroban.stellar.org",
      passphrase: "Public Global Stellar Network ; September 2015",
    }),
    null,
  );
  assert.equal(resolveNetworkConfig({}).name, "testnet");
});

test("networkConfigProblem rejects mixed networks, bad URLs, credentials and secret params (#790)", () => {
  const mixed: Array<[string, Partial<NetworkConfig>]> = [
    [
      "testnet URL + mainnet passphrase",
      { ...TESTNET, passphrase: "Public Global Stellar Network ; September 2015" },
    ],
    ["mainnet URL + testnet passphrase", { ...TESTNET, rpcUrl: "https://soroban.stellar.org" }],
    ["mainnet name + testnet passphrase", { ...TESTNET, name: "mainnet" }],
    ["testnet name + localhost URL", { ...TESTNET, rpcUrl: "http://localhost:8000/soroban/rpc" }],
    [
      "futurenet URL + testnet passphrase",
      { ...TESTNET, rpcUrl: "https://rpc-futurenet.stellar.org" },
    ],
  ];
  for (const [label, config] of mixed) {
    const problem = networkConfigProblem(config as NetworkConfig);
    assert.ok(problem, label);
    assert.match(problem, /mixes networks/i, label);
  }

  const badUrls = [
    "http://soroban-testnet.stellar.org",
    "https://user:pass@soroban-testnet.stellar.org",
    "https://user@soroban-testnet.stellar.org",
    "https://soroban-testnet.stellar.org/?token=abc123",
    "https://soroban-testnet.stellar.org/?api_key=xyz",
    "not a url",
    "",
  ];
  for (const rpcUrl of badUrls) {
    const problem = networkConfigProblem({ ...TESTNET, rpcUrl });
    assert.ok(problem, rpcUrl);
    assert.doesNotMatch(problem, /abc123|xyz|user:pass/, "refusal must not echo credentials");
  }

  assert.ok(networkConfigProblem({ ...TESTNET, name: "" }));
  assert.ok(networkConfigProblem({ ...TESTNET, name: "test\nnet" }));
  assert.ok(networkConfigProblem({ ...TESTNET, passphrase: "" }));
  assert.throws(
    () => assertNetworkConfig({ ...TESTNET, name: "mainnet" }),
    /Invalid network configuration/,
  );
  assert.throws(
    () => resolveNetworkConfig({ passphrase: "Public Global Stellar Network ; September 2015" }),
    /mixes networks/,
  );
});

test("versioned storage enforces a strict envelope and own migration steps (#788)", () => {
  const contract = {
    schema: "test/record",
    version: 2,
    migrations: {
      0: (value: unknown) => ({ count: (value as { count: number }).count }),
      1: (value: unknown) => ({ ...(value as object), ready: true }),
    },
    validate: (value: unknown): value is { count: number; ready: boolean } =>
      typeof value === "object" &&
      value !== null &&
      typeof (value as { count?: unknown }).count === "number" &&
      typeof (value as { ready?: unknown }).ready === "boolean",
  };

  const rejectParse = (raw: string) => {
    const result = decodeVersionedRecord({ ...contract, raw });
    assert.equal(result.ok, false, raw);
    if (!result.ok) {
      assert.equal(result.error, "parse", raw);
      assert.equal(result.recoveryExport, raw, "the original payload is preserved");
    }
  };

  // Unknown top-level keys, missing keys, wrong schema, wrong types and negative versions are refused.
  rejectParse(
    JSON.stringify({
      schema: "test/record",
      version: 2,
      data: { count: 1, ready: true },
      extra: true,
    }),
  );
  rejectParse(JSON.stringify({ schema: "test/record", version: 2 }));
  rejectParse(
    JSON.stringify({ schema: "other/schema", version: 2, data: { count: 1, ready: true } }),
  );
  rejectParse(
    JSON.stringify({ schema: "test/record", version: -1, data: { count: 1, ready: true } }),
  );
  rejectParse(
    JSON.stringify({ schema: "test/record", version: 1.5, data: { count: 1, ready: true } }),
  );
  rejectParse(
    JSON.stringify({ schema: "test/record", version: "2", data: { count: 1, ready: true } }),
  );

  // Future versions stay exportable; legacy payloads still migrate deterministically.
  const future = encodeVersionedRecord("test/record", 3, { count: 9, ready: true });
  const futureResult = decodeVersionedRecord({ ...contract, raw: future });
  assert.equal(futureResult.ok, false);
  if (!futureResult.ok) assert.equal(futureResult.error, "future-version");

  const legacy = decodeVersionedRecord({ ...contract, raw: JSON.stringify({ count: 4 }) });
  assert.deepEqual(legacy, { ok: true, value: { count: 4, ready: true }, needsMigration: true });

  // Migrations inherited from a prototype are not treated as registered steps.
  const protoMigrations = Object.create({ 0: () => ({ count: 1 }) }) as Record<
    number,
    (value: unknown) => unknown
  >;
  protoMigrations[1] = (value) => ({ ...(value as object), ready: true });
  const inherited = decodeVersionedRecord({
    ...contract,
    migrations: protoMigrations,
    raw: JSON.stringify({ count: 1 }),
  });
  assert.equal(inherited.ok, false);
  if (!inherited.ok) assert.equal(inherited.error, "migration");

  assert.throws(() => encodeVersionedRecord("", 1, {}), TypeError);
  assert.throws(() => encodeVersionedRecord("test/record", -1, {}), TypeError);
  assert.throws(() => encodeVersionedRecord("test/record", 1.5, {}), TypeError);
});

test("SPEC state model documents the current browser persistence inventory and webhook secret (#794)", () => {
  const spec = readFileSync("SPEC.md", "utf8");
  for (const key of [
    "webhooks.v1",
    "alertDedupe.v1",
    "fleet-tags.v1",
    "fleet-display-names.v1",
    "fleet-view.v1",
    "fleet-columns.v1",
    "privacy-mask",
    "setup-wizard.v1",
  ]) {
    assert.ok(spec.includes(key), `SPEC §8 must mention ${key}`);
  }
  assert.match(spec, /webhook HMAC signing secret/i);
  assert.equal(
    spec.includes("React components are thin over them and are not covered by automated tests"),
    false,
    "SPEC §9 must not claim components have no automated tests",
  );
});
