/**
 * Issue #21: RPC endpoint presets, custom URL validation and 2-second ping,
 * per-network persistence, and atomic preset switching for reads.
 *
 * No wall-clock wait is used: the timeout test advances Node's mock timers, and
 * the read test points the SDK client at a local MockSorobanRpc through an
 * axios adapter that still records the client's real base URL.
 */
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { rpc, xdr } from "@stellar/stellar-sdk";
import {
  ENDPOINT_PING_TIMEOUT_MS,
  FUTURENET_PASSPHRASE,
  FUTURENET_RPC_URL,
  LOCAL_RPC_URL,
  NETWORK_PRESETS,
  TESTNET_RPC_URL,
  networkConfigProblem,
  probeCustomEndpoint,
} from "../../lib/guard/network.ts";
import {
  NETWORK_ACTIVE_SELECTION_KEY,
  getActiveNetworkConfig,
  getActiveNetworkState,
  hydrateNetworkConfig,
  loadNetworkSettings,
  loadActiveNetworkSelection,
  networkClientInitOptions,
  networkEndpointStorageKey,
  saveNetworkSettings,
  selectCustomEndpoint,
  selectNetworkPreset,
  subscribeNetworkConfig,
} from "../../lib/guard/networkSettings.ts";
import { createServer, expectedNetworkOf, readPolicy, readStatus } from "../../lib/guard/chain.ts";
import { MockSorobanRpc } from "../mocks/mockRpcServer.ts";
import { MOCK_GUARD, guardStatusScVal, simSuccess } from "../mocks/sorobanFixtures.ts";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
    removeItem(key: string) {
      map.delete(key);
    },
  };
}

beforeEach(() => {
  selectNetworkPreset("testnet", { storage: null });
});

describe("network presets", () => {
  test("named endpoint constants and presets are valid network configs", () => {
    assert.equal(TESTNET_RPC_URL, "https://soroban-testnet.stellar.org");
    assert.equal(FUTURENET_RPC_URL, "https://rpc-futurenet.stellar.org");
    assert.equal(LOCAL_RPC_URL, "http://localhost:8000/soroban/rpc");
    assert.deepEqual(
      NETWORK_PRESETS.map((preset) => preset.id),
      ["testnet", "futurenet", "local"],
    );
    for (const preset of NETWORK_PRESETS) {
      assert.equal(
        networkConfigProblem({
          name: preset.name,
          rpcUrl: preset.rpcUrl,
          passphrase: preset.passphrase,
        }),
        null,
        preset.id,
      );
    }
    const local = createServer(LOCAL_RPC_URL, { expectedNetwork: "local" });
    assert.equal(expectedNetworkOf(local), "local");
  });

  test("selecting a preset swaps the endpoint atomically and saves the selection", () => {
    const storage = memoryStorage();
    let notifications = 0;
    const unsubscribe = subscribeNetworkConfig(() => {
      notifications += 1;
    });
    try {
      const config = selectNetworkPreset("futurenet", { storage });
      assert.equal(notifications, 1, "one notification for the swap");
      assert.deepEqual(config, {
        name: "futurenet",
        rpcUrl: FUTURENET_RPC_URL,
        passphrase: FUTURENET_PASSPHRASE,
      });
      assert.equal(getActiveNetworkState().presetId, "futurenet");
      assert.equal(getActiveNetworkConfig().rpcUrl, FUTURENET_RPC_URL);
      assert.deepEqual(networkClientInitOptions(), {
        rpcUrl: FUTURENET_RPC_URL,
        networkPassphrase: FUTURENET_PASSPHRASE,
        expectedNetwork: "futurenet",
        allowHttp: false,
      });
      assert.deepEqual(JSON.parse(storage.getItem(NETWORK_ACTIVE_SELECTION_KEY)!), {
        version: 1,
        presetId: "futurenet",
        network: "futurenet",
      });
      assert.deepEqual(loadActiveNetworkSelection({ storage }), {
        presetId: "futurenet",
        network: "futurenet",
      });

      selectNetworkPreset("futurenet", { storage });
      assert.equal(notifications, 1, "reselecting the same endpoint is a no-op");
    } finally {
      unsubscribe();
    }
  });
});

describe("custom endpoints", () => {
  test("malformed or unsafe URLs fail before any fetch", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response("{}", { status: 200 });
    };
    for (const bad of [
      "",
      "not-a-url",
      "ftp://rpc.example.org",
      "http://rpc.example.org",
      "https://user:pass@rpc.example.org",
      "https://rpc.example.org/?token=supersecret",
    ]) {
      const result = await probeCustomEndpoint(bad, { fetchImpl });
      assert.equal(result.ok, false, bad);
      if (!result.ok) {
        assert.equal(result.failure, "invalid-url", bad);
        assert.ok(!result.error.includes("supersecret"));
        assert.ok(!result.error.includes("user:pass"));
      }
    }
    assert.equal(calls, 0, "no request is made for an invalid URL");
  });

  test("valid reachable endpoint saves under its network and restores after reload", async () => {
    assert.equal(ENDPOINT_PING_TIMEOUT_MS, 2_000);
    const storage = memoryStorage();
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { passphrase: FUTURENET_PASSPHRASE, protocolVersion: 23 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    let clock = 100;
    const result = await probeCustomEndpoint("https://rpc.example.org/future", {
      fetchImpl,
      now: () => (clock += 4),
    });
    assert.equal(calls, 1, "one getNetwork ping");
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.config, {
      name: "futurenet",
      rpcUrl: "https://rpc.example.org/future",
      passphrase: FUTURENET_PASSPHRASE,
    });
    assert.equal(result.latencyMs, 4);

    assert.equal(selectCustomEndpoint(result.config, { storage }), true);
    assert.equal(
      loadNetworkSettings("futurenet", { storage })?.rpcUrl,
      "https://rpc.example.org/future",
    );
    assert.equal(
      loadNetworkSettings("testnet", { storage }),
      null,
      "a futurenet custom endpoint is not visible in testnet config",
    );
    assert.equal(storage.getItem(networkEndpointStorageKey("testnet")), null);
    assert.ok(storage.getItem(networkEndpointStorageKey("futurenet")));
    assert.equal(getActiveNetworkConfig().rpcUrl, "https://rpc.example.org/future");
    assert.deepEqual(loadActiveNetworkSelection({ storage }), {
      presetId: "custom",
      network: "futurenet",
    });

    // Simulate a reload: memory is back on testnet, storage still has the custom endpoint.
    selectNetworkPreset("testnet", { storage: null });
    assert.equal(getActiveNetworkConfig().rpcUrl, TESTNET_RPC_URL);
    const restored = hydrateNetworkConfig({ storage });
    assert.equal(restored.presetId, "custom");
    assert.equal(restored.config.rpcUrl, "https://rpc.example.org/future");
    assert.equal(restored.config.name, "futurenet");
    assert.equal(calls, 1, "restoring from storage does not re-ping");
  });

  test("unreachable endpoint returns an error and saves nothing", async () => {
    const storage = memoryStorage();
    const previous = {
      name: "futurenet",
      rpcUrl: "https://rpc.future.example.org",
      passphrase: FUTURENET_PASSPHRASE,
    };
    assert.equal(saveNetworkSettings("futurenet", previous, { storage }), true);
    selectNetworkPreset("testnet", { storage: null });
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response("unavailable", { status: 503 });
    };
    const result = await probeCustomEndpoint("https://rpc.unreachable.example.org", {
      fetchImpl,
    });
    assert.equal(calls, 1);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.failure, "unavailable");
      assert.match(result.error, /unreachable/i);
    }
    // Nothing was selected or overwritten by the failed probe.
    assert.deepEqual(loadNetworkSettings("futurenet", { storage }), previous);
    assert.equal(storage.getItem(networkEndpointStorageKey("testnet")), null);
    assert.equal(storage.getItem(NETWORK_ACTIVE_SELECTION_KEY), null);
    assert.equal(getActiveNetworkConfig().rpcUrl, TESTNET_RPC_URL);
  });

  test("an endpoint that never answers times out at the 2-second bound", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let calls = 0;
      const fetchImpl: typeof fetch = (_input, init) => {
        calls += 1;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      };
      let settled = false;
      const pending = probeCustomEndpoint("https://rpc.slow.example.org", {
        fetchImpl,
      }).then((result) => {
        settled = true;
        return result;
      });
      t.mock.timers.tick(ENDPOINT_PING_TIMEOUT_MS - 1);
      await Promise.resolve();
      assert.equal(settled, false, "not settled before 2 seconds");
      t.mock.timers.tick(1);
      const result = await pending;
      assert.equal(calls, 1);
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.failure, "timeout");
        assert.match(result.error, /2 seconds/);
      }
    } finally {
      t.mock.timers.reset();
    }
  });
});

describe("selected endpoint drives reads", () => {
  test("status and policy reads use the futurenet URL after selecting it, then testnet after switching", async () => {
    const mock = await MockSorobanRpc.start();
    try {
      mock.onSimulate(
        { contractId: MOCK_GUARD, fn: "status" },
        simSuccess(
          guardStatusScVal({
            admin_frozen: false,
            has_policy: true,
            heartbeat_expired: false,
            last_heartbeat: 1_789_481_712,
            now: 1_789_481_732,
          }),
        ),
      );
      mock.onSimulate({ contractId: MOCK_GUARD, fn: "policy" }, simSuccess(xdr.ScVal.scvVoid()));

      const storage = memoryStorage();
      const baseUrls: string[] = [];
      const attachAdapter = (server: rpc.Server) => {
        const client = server as unknown as {
          httpClient: { defaults: Record<string, unknown> };
        };
        client.httpClient.defaults.adapter = async (config: {
          baseURL?: string;
          url?: string;
          data?: unknown;
        }) => {
          baseUrls.push(String(config.baseURL ?? config.url ?? ""));
          const response = await fetch(mock.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: typeof config.data === "string" ? config.data : JSON.stringify(config.data),
          });
          const data = await response.json();
          return {
            data,
            status: response.status,
            statusText: response.statusText,
            headers: {},
            config,
          };
        };
      };

      selectNetworkPreset("futurenet", { storage });
      let config = getActiveNetworkConfig();
      let server = createServer(config.rpcUrl, { expectedNetwork: config.name });
      assert.equal(expectedNetworkOf(server), "futurenet");
      attachAdapter(server);

      assert.equal((await readStatus(server, MOCK_GUARD)).ok, true);
      assert.equal((await readPolicy(server, MOCK_GUARD)).ok, true);
      assert.equal(baseUrls.length, 2);
      assert.ok(
        baseUrls.every((url) => url.startsWith(FUTURENET_RPC_URL)),
        `expected futurenet base URL, got ${baseUrls.join(", ")}`,
      );

      baseUrls.length = 0;
      selectNetworkPreset("testnet", { storage });
      config = getActiveNetworkConfig();
      server = createServer(config.rpcUrl, { expectedNetwork: config.name });
      assert.equal(expectedNetworkOf(server), "testnet");
      attachAdapter(server);

      assert.equal((await readStatus(server, MOCK_GUARD)).ok, true);
      assert.equal((await readPolicy(server, MOCK_GUARD)).ok, true);
      assert.equal(baseUrls.length, 2);
      assert.ok(
        baseUrls.every((url) => url.startsWith(TESTNET_RPC_URL)),
        `expected testnet base URL, got ${baseUrls.join(", ")}`,
      );
      assert.ok(
        mock.requests.filter((request) => request.method === "simulateTransaction").length >= 4,
      );
    } finally {
      await mock.stop();
    }
  });
});
