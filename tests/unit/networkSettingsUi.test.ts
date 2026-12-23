import assert from "node:assert/strict";
import { before, beforeEach, test } from "node:test";
import { installDom, loadReact, sleep, type Act } from "./domHarness.ts";
import { NetworkSettings } from "../../components/NetworkSettings.tsx";
import {
  FUTURENET_PASSPHRASE,
  FUTURENET_RPC_URL,
  TESTNET_RPC_URL,
  type CustomEndpointProbeResult,
} from "../../lib/guard/network.ts";
import {
  NETWORK_ACTIVE_SELECTION_KEY,
  getActiveNetworkConfig,
  networkEndpointStorageKey,
  selectNetworkPreset,
} from "../../lib/guard/networkSettings.ts";

installDom();

let react: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let act: Act;

before(async () => {
  const loaded = await loadReact();
  react = loaded.react;
  createRoot = loaded.createRoot;
  act = loaded.act;
});

beforeEach(() => {
  window.localStorage.clear();
  selectNetworkPreset("testnet", { storage: null });
});

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  input.dispatchEvent(new window.Event("change", { bubbles: true }));
}

test("an unreachable custom endpoint shows an inline error and saves nothing (#21)", async () => {
  const calls: string[] = [];
  const probeImpl = async (url: string): Promise<CustomEndpointProbeResult> => {
    calls.push(url);
    return {
      ok: false,
      error: "The endpoint is unreachable: the endpoint answered HTTP 503",
      failure: "unavailable",
    };
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(react.createElement(NetworkSettings, { probeImpl }));
    });
    const input = container.querySelector<HTMLInputElement>('[data-testid="custom-rpc-input"]');
    const save = container.querySelector<HTMLButtonElement>('[data-testid="custom-rpc-save"]');
    assert.ok(input && save);

    await act(async () => {
      setInputValue(input, "https://rpc.unreachable.example.org");
    });
    await act(async () => {
      save.click();
      await sleep(0);
    });

    assert.deepEqual(calls, ["https://rpc.unreachable.example.org"]);
    assert.equal(
      container.querySelector('[data-testid="network-settings-error"]')?.textContent,
      "The endpoint is unreachable: the endpoint answered HTTP 503",
    );
    assert.equal(container.querySelector('[data-testid="network-settings-message"]'), null);
    assert.equal(window.localStorage.getItem(NETWORK_ACTIVE_SELECTION_KEY), null);
    assert.equal(window.localStorage.getItem(networkEndpointStorageKey("testnet")), null);
    assert.equal(window.localStorage.getItem(networkEndpointStorageKey("futurenet")), null);
    assert.equal(getActiveNetworkConfig().rpcUrl, TESTNET_RPC_URL);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("a reachable custom endpoint saves under its network and presets can be selected (#21)", async () => {
  const calls: string[] = [];
  const probeImpl = async (url: string): Promise<CustomEndpointProbeResult> => {
    calls.push(url);
    return {
      ok: true,
      latencyMs: 14,
      config: {
        name: "futurenet",
        rpcUrl: FUTURENET_RPC_URL,
        passphrase: FUTURENET_PASSPHRASE,
      },
    };
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(react.createElement(NetworkSettings, { probeImpl }));
    });
    const input = container.querySelector<HTMLInputElement>('[data-testid="custom-rpc-input"]');
    const save = container.querySelector<HTMLButtonElement>('[data-testid="custom-rpc-save"]');
    assert.ok(input && save);

    await act(async () => {
      setInputValue(input, FUTURENET_RPC_URL);
    });
    await act(async () => {
      save.click();
      await sleep(0);
    });

    assert.deepEqual(calls, [FUTURENET_RPC_URL]);
    assert.match(
      container.querySelector('[data-testid="network-settings-message"]')?.textContent ?? "",
      /Saved custom endpoint for futurenet/,
    );
    assert.equal(container.querySelector('[data-testid="network-settings-error"]'), null);
    assert.ok(window.localStorage.getItem(networkEndpointStorageKey("futurenet")));
    assert.equal(window.localStorage.getItem(networkEndpointStorageKey("testnet")), null);
    assert.equal(getActiveNetworkConfig().rpcUrl, FUTURENET_RPC_URL);

    // Switching to the testnet preset swaps the active endpoint and saves the selection.
    const select = container.querySelector<HTMLSelectElement>(
      '[data-testid="network-preset-select"]',
    );
    assert.ok(select);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLSelectElement.prototype,
        "value",
      )?.set;
      setter?.call(select, "testnet");
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    assert.equal(getActiveNetworkConfig().rpcUrl, TESTNET_RPC_URL);
    assert.match(
      container.querySelector('[data-testid="network-settings-active"]')?.textContent ?? "",
      /testnet/,
    );
    assert.deepEqual(JSON.parse(window.localStorage.getItem(NETWORK_ACTIVE_SELECTION_KEY)!), {
      version: 1,
      presetId: "testnet",
      network: "testnet",
    });
    // The futurenet custom endpoint bucket is untouched and remains isolated.
    assert.ok(window.localStorage.getItem(networkEndpointStorageKey("futurenet")));
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
