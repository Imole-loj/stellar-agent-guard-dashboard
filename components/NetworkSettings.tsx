"use client";

import { useEffect, useState, type FormEvent } from "react";
import {
  ENDPOINT_PING_TIMEOUT_MS,
  NETWORK_PRESETS,
  probeCustomEndpoint,
  sanitizeEndpointOrigin,
  type CustomEndpointProbeResult,
} from "../lib/guard/network.ts";
import {
  hydrateNetworkConfig,
  selectCustomEndpoint,
  selectNetworkPreset,
  type NetworkSelectionId,
} from "../lib/guard/networkSettings.ts";
import { useActiveNetwork } from "../lib/guard/useNetworkConfig.ts";
import { ConfigureNetworkContext } from "./ConfigureNetworkContext.tsx";

export interface NetworkSettingsProps {
  /** Injected for tests; defaults to the real 2-second getNetwork ping. */
  probeImpl?: (url: string) => Promise<CustomEndpointProbeResult>;
}

/**
 * RPC endpoint presets and custom URL entry (#21).
 *
 * The presets and their endpoint URLs come from `NETWORK_PRESETS` in
 * `lib/guard/network.ts` — the same single constants export WalletBar imports.
 * A custom endpoint is only saved after URL validation and a reachable
 * getNetwork ping (2-second bound); malformed or unreachable URLs show an inline
 * error and leave the active configuration and storage untouched.
 */
export function NetworkSettings({ probeImpl }: NetworkSettingsProps) {
  const active = useActiveNetwork();
  const [customChoice, setCustomChoice] = useState(false);
  const [customUrl, setCustomUrl] = useState(
    active.presetId === "custom" ? active.config.rpcUrl : "",
  );
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const selected: NetworkSelectionId = customChoice ? "custom" : active.presetId;

  useEffect(() => {
    hydrateNetworkConfig();
  }, []);

  function choosePreset(next: NetworkSelectionId) {
    setCustomChoice(next === "custom");
    setError(null);
    setMessage(null);
    if (next === "custom") return;
    const config = selectNetworkPreset(next);
    if (config) {
      const label = NETWORK_PRESETS.find((p) => p.id === next)?.label ?? next;
      setMessage(`Using ${label} at ${sanitizeEndpointOrigin(config.rpcUrl)}.`);
    }
  }

  async function testAndSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setMessage(null);
    setChecking(true);
    try {
      const result = probeImpl
        ? await probeImpl(customUrl)
        : await probeCustomEndpoint(customUrl, { timeoutMs: ENDPOINT_PING_TIMEOUT_MS });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      if (!selectCustomEndpoint(result.config)) {
        setError("That endpoint configuration could not be saved.");
        return;
      }
      setCustomChoice(true);
      setCustomUrl(result.config.rpcUrl);
      setMessage(
        `Saved custom endpoint for ${result.config.name} at ${sanitizeEndpointOrigin(result.config.rpcUrl)} (${result.latencyMs} ms).`,
      );
    } finally {
      setChecking(false);
    }
  }

  return (
    <section
      className="panel"
      aria-labelledby="network-settings-title"
      data-testid="network-settings"
    >
      <h3 id="network-settings-title">RPC endpoint and network preset</h3>
      <p className="tiny muted">
        Presets and custom endpoints change where the console reads. A custom URL is saved only
        after a read-only getNetwork ping that must answer within 2 seconds; saved endpoints are
        scoped per network in this browser. The build default still comes from the NEXT_PUBLIC_*
        variables.
      </p>

      <label className="field">
        <span className="lbl">Network preset</span>
        <select
          value={selected}
          onChange={(event) => choosePreset(event.target.value as NetworkSelectionId)}
          data-testid="network-preset-select"
        >
          {NETWORK_PRESETS.map((preset) => (
            <option key={preset.id} value={preset.id}>
              {preset.label}
            </option>
          ))}
          <option value="custom">Custom RPC endpoint</option>
        </select>
      </label>

      <p className="tiny muted" data-testid="network-settings-active">
        Active: <strong>{active.config.name}</strong> ·{" "}
        <code title={sanitizeEndpointOrigin(active.config.rpcUrl)}>
          {sanitizeEndpointOrigin(active.config.rpcUrl)}
        </code>
      </p>

      <form onSubmit={(event) => void testAndSave(event)}>
        <label className="field">
          <span className="lbl">Custom Soroban RPC URL</span>
          <input
            type="url"
            value={customUrl}
            onChange={(event) => {
              setCustomUrl(event.target.value);
              setError(null);
              setMessage(null);
            }}
            placeholder="https://rpc.example.org"
            aria-label="Custom Soroban RPC URL"
            data-testid="custom-rpc-input"
            disabled={checking}
          />
        </label>
        <div className="row">
          <button
            type="submit"
            className="secondary"
            disabled={checking || customUrl.trim() === ""}
            data-testid="custom-rpc-save"
          >
            {checking ? "Checking endpoint…" : "Test and save endpoint"}
          </button>
          <span className="tiny muted">
            Validated, then pinged with getNetwork; at most 2 seconds.
          </span>
        </div>
      </form>

      {error && (
        <p className="tiny warn" role="alert" data-testid="network-settings-error">
          {error}
        </p>
      )}
      {message && (
        <p className="tiny" role="status" data-testid="network-settings-message">
          {message}
        </p>
      )}
    </section>
  );
}

/**
 * Header network display that follows the runtime selection; the interactive
 * panel itself keeps its existing probe/failover behaviour in ConfigureNetworkContext.
 */
export function NetworkContextHeader() {
  const active = useActiveNetwork();
  return <ConfigureNetworkContext networkName={active.config.name} rpcUrl={active.config.rpcUrl} />;
}
