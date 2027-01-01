import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GUARD_EVENT_TOPICS } from "stellar-agent-guard-sdk";
import { parseContractSpec } from "../../lib/guard/contractSpecParser.ts";
import {
  DEMO_BADGE_TEXT,
  DEMO_BASE_LEDGER,
  DEMO_ENV_FLAG,
  DEMO_GUARD,
  DEMO_INSTANCE,
  DEMO_PROTOCOL,
  DEMO_PROTOCOL_SPEC,
  DEMO_QUERY_FLAG,
  DEMO_READ_ONLY_TEXT,
  demoEvents,
  demoFlagFromEnv,
  demoFlagFromQuery,
  demoSnapshot,
  isDemoMode,
  syntheticDemoEvent,
} from "../../lib/guard/demoFixtures.ts";
import { KNOWN_INSTANCE_ADDED_AT, looksLikeContractAddress } from "../../lib/guard/instance.ts";
import { NETWORK, PHASE1_ARTIFACT } from "../../lib/guard/network.ts";

/** A fixed clock, so the derived timestamps in the fixture are pinned. */
const NOW = 1_700_000_000_000;

/** A valid Stellar account address (`G…`, 56 chars, base32). */
const ACCOUNT_ADDRESS_RE = /^G[A-Z2-7]{55}$/;

/** A 64-character lowercase hex transaction hash. */
const TX_HASH_RE = /^[0-9a-f]{64}$/;

/** All refusal reasons the synthetic demo feed cycles through. */
const EXPECTED_BLOCKED_REASONS = new Set([
  "per_tx_cap_exceeded",
  "recipient_not_allowed",
  "window_cap_exceeded",
]);

describe("demo flag parsing", () => {
  it("exports stable flag names", () => {
    assert.equal(DEMO_ENV_FLAG, "NEXT_PUBLIC_DEMO_MODE");
    assert.equal(DEMO_QUERY_FLAG, "demo");
  });

  it("treats the affirmative environment values as on", () => {
    assert.equal(demoFlagFromEnv("true"), true);
    assert.equal(demoFlagFromEnv("1"), true);
  });

  it("treats anything else in the environment as off", () => {
    for (const value of [undefined, "", "false", "0", "yes", "TRUE", "true ", " true", "on"]) {
      assert.equal(demoFlagFromEnv(value), false, `expected ${JSON.stringify(value)} to be off`);
    }
  });

  it("reads process.env.NEXT_PUBLIC_DEMO_MODE when no argument is passed", () => {
    const previous = process.env.NEXT_PUBLIC_DEMO_MODE;
    try {
      process.env.NEXT_PUBLIC_DEMO_MODE = "true";
      assert.equal(demoFlagFromEnv(), true);

      process.env.NEXT_PUBLIC_DEMO_MODE = "1";
      assert.equal(demoFlagFromEnv(), true);

      process.env.NEXT_PUBLIC_DEMO_MODE = "false";
      assert.equal(demoFlagFromEnv(), false);

      delete process.env.NEXT_PUBLIC_DEMO_MODE;
      assert.equal(demoFlagFromEnv(), false);
    } finally {
      if (previous !== undefined) {
        process.env.NEXT_PUBLIC_DEMO_MODE = previous;
      } else {
        delete process.env.NEXT_PUBLIC_DEMO_MODE;
      }
    }
  });

  it("accepts ?demo, ?demo=, ?demo=true and ?demo=1 (with or without leading ?)", () => {
    for (const search of [
      "?demo",
      "?demo=",
      "?demo=true",
      "?demo=1",
      "demo=true",
      "demo=1",
      "demo",
      "?foo=bar&demo=true",
      "?demo=1&foo=bar",
      "?foo=1&demo",
    ]) {
      assert.equal(demoFlagFromQuery(search), true, `expected ${JSON.stringify(search)} to be on`);
    }
  });

  it("does not accept an explicit off, non-affirmative values, a different param, or an empty query", () => {
    for (const search of [
      "",
      "?",
      "?other=true",
      "?demo=false",
      "?demo=0",
      "?demo=yes",
      "?demo=TRUE",
      "?demo=true ",
      "?demo=false&demo=true",
      "?demomode=true",
    ]) {
      assert.equal(
        demoFlagFromQuery(search),
        false,
        `expected ${JSON.stringify(search)} to be off`,
      );
    }
  });

  it("is on when either the environment or the query asks for it", () => {
    assert.equal(isDemoMode({ env: "true" }), true);
    assert.equal(isDemoMode({ env: "1" }), true);
    assert.equal(isDemoMode({ env: "true", search: "?demo=false" }), true);
    assert.equal(isDemoMode({ env: undefined, search: "?demo=true" }), true);
    assert.equal(isDemoMode({ env: "false", search: "?demo=1" }), true);
    assert.equal(isDemoMode({ env: "false", search: "?demo=false" }), false);
    assert.equal(isDemoMode({ env: "0", search: "" }), false);
    assert.equal(isDemoMode({ env: "false" }), false);
  });

  it("never turns demo mode on by reading the real environment when no env is passed", () => {
    // The test runner's own environment must not be the thing under test.
    const previous = process.env.NEXT_PUBLIC_DEMO_MODE;
    delete process.env.NEXT_PUBLIC_DEMO_MODE;
    try {
      assert.equal(isDemoMode({ search: "" }), false);
      assert.equal(isDemoMode(), false);
    } finally {
      if (previous !== undefined) process.env.NEXT_PUBLIC_DEMO_MODE = previous;
    }
  });
});

describe("demo fixtures", () => {
  it("names the badge and read-only copy clearly", () => {
    assert.equal(DEMO_BADGE_TEXT, "DEMO MODE — Static Fixture Data");
    assert.ok(DEMO_READ_ONLY_TEXT.includes("read-only"));
    assert.ok(DEMO_READ_ONLY_TEXT.includes("?demo=true"));
  });

  it("offers valid contract addresses for the demo guard and protocol", () => {
    assert.equal(looksLikeContractAddress(DEMO_GUARD), true);
    assert.equal(looksLikeContractAddress(DEMO_PROTOCOL), true);
    assert.notEqual(DEMO_GUARD, DEMO_PROTOCOL);
  });

  it("populates DEMO_INSTANCE with deterministic metadata for the active network", () => {
    assert.equal(DEMO_INSTANCE.guard, DEMO_GUARD);
    assert.equal(DEMO_INSTANCE.network, NETWORK.name);
    assert.equal(DEMO_INSTANCE.addedAt, KNOWN_INSTANCE_ADDED_AT);
    assert.ok(DEMO_INSTANCE.label.length > 0);
    assert.ok(DEMO_INSTANCE.provenance.length > 0);
  });

  it("populates a healthy, actively-spending snapshot", () => {
    const snapshot = demoSnapshot(NOW);
    const { status, policy, window, identity } = snapshot;

    assert.equal(snapshot.guard, DEMO_GUARD);
    assert.equal(snapshot.fetchedAt, new Date(NOW).toISOString());

    assert.ok(status.ok && policy.ok && window.ok && identity.ok);
    if (!(status.ok && policy.ok && window.ok && identity.ok)) return;

    const nowSecs = BigInt(Math.floor(NOW / 1000));
    assert.equal(status.value.now, nowSecs);
    assert.equal(status.value.has_policy, true);
    assert.equal(status.value.admin_frozen, false);
    assert.equal(status.value.heartbeat_expired, false);
    assert.ok(status.value.last_heartbeat <= status.value.now);

    assert.ok(policy.value !== null);
    if (policy.value === null) return;
    assert.ok(policy.value.per_tx_cap > 0n);
    assert.ok(policy.value.window_cap > policy.value.per_tx_cap);
    assert.equal(policy.value.window_secs, 86_400n);
    assert.equal(policy.value.allow_any_recipient, false);
    assert.equal(policy.value.paused, false);
    assert.ok(policy.value.dms_grace_secs > 0n);

    // Heartbeat must sit comfortably inside the DMS grace window.
    assert.ok(status.value.now - status.value.last_heartbeat < policy.value.dms_grace_secs);

    // Assets, protocols, and recipients must be well-formed addresses.
    assert.ok(policy.value.assets.length > 0);
    assert.ok(policy.value.assets.every((asset) => looksLikeContractAddress(asset)));
    assert.ok(policy.value.protocols.some((rule) => rule.contract === DEMO_PROTOCOL));
    const swapRule = policy.value.protocols.find((rule) => rule.contract === DEMO_PROTOCOL);
    assert.deepEqual(swapRule?.fns, ["swap"]);

    assert.ok(policy.value.recipients.length >= 2);
    assert.equal(new Set(policy.value.recipients).size, policy.value.recipients.length);
    assert.ok(policy.value.recipients.every((addr) => ACCOUNT_ADDRESS_RE.test(addr)));

    // The active execution window must be open at the fixture's own clock.
    assert.ok(policy.value.active_from < status.value.now);
    assert.ok(policy.value.active_until > status.value.now);

    // The rolling window is internally consistent: entries sum to the total,
    // all fall within the rolling window, and the total is under the cap.
    assert.ok(window.value !== null);
    if (window.value === null) return;
    assert.ok(window.value.entries.length > 0);
    const summed = window.value.entries.reduce((total, entry) => total + entry.amount, 0n);
    assert.equal(summed, window.value.total);
    assert.ok(window.value.total > 0n);
    assert.ok(window.value.total < policy.value.window_cap);
    for (const entry of window.value.entries) {
      assert.ok(entry.amount > 0n);
      assert.ok(entry.ts >= status.value.now - policy.value.window_secs);
      assert.ok(entry.ts <= status.value.now);
    }

    // The fixture claims the pinned Phase 1 artifact, which is what the console
    // would report for a real deploy of it.
    assert.equal(identity.value.reportedWasmHash, PHASE1_ARTIFACT.wasmHash);
    assert.equal(identity.value.fetchedSha256, PHASE1_ARTIFACT.wasmHash);
    assert.equal(identity.value.bytes, PHASE1_ARTIFACT.wasmBytes);
    assert.equal(identity.value.match, true);
  });

  it("is deterministic for a fixed clock and handles boundary timestamps", () => {
    assert.deepEqual(demoSnapshot(NOW), demoSnapshot(NOW));

    // Fractional milliseconds are floored to whole seconds.
    const fractional = demoSnapshot(NOW + 999);
    assert.ok(fractional.status.ok);
    if (fractional.status.ok) {
      assert.equal(fractional.status.value.now, BigInt(Math.floor(NOW / 1000)));
    }

    // Epoch zero produces a valid snapshot without throwing.
    const epoch = demoSnapshot(0);
    assert.equal(epoch.fetchedAt, "1970-01-01T00:00:00.000Z");
    assert.ok(epoch.status.ok);
    if (epoch.status.ok) {
      assert.equal(epoch.status.value.now, 0n);
    }
  });

  it("uses the current clock when demoSnapshot is called without arguments", () => {
    const before = Date.now();
    const snapshot = demoSnapshot();
    const after = Date.now();
    const fetchedMs = Date.parse(snapshot.fetchedAt);
    assert.ok(fetchedMs >= before && fetchedMs <= after);
  });
});

describe("synthetic demo telemetry", () => {
  it("seeds a newest-first feed for the demo guard with default count 6", () => {
    const events = demoEvents(NOW);
    assert.equal(events.length, 6);
    for (const event of events) {
      assert.equal(event.contractId, DEMO_GUARD);
    }
    // Ledger-bearing rows descend with age, so the top row is the most recent.
    const ledgers = events
      .map((event) => event.ledger)
      .filter((ledger): ledger is number => ledger !== null);
    for (let index = 1; index < ledgers.length; index += 1) {
      assert.ok(ledgers[index - 1]! > ledgers[index]!, "feed must be newest first");
    }
    assert.ok(ledgers.every((ledger) => ledger > DEMO_BASE_LEDGER));

    // Heartbeat / allowed rows carry timestamps spaced 6 seconds apart.
    const ledgerTimes = events
      .filter((event) => event.ledgerClosedAt !== null)
      .map((event) => Date.parse(event.ledgerClosedAt!));
    for (let index = 1; index < ledgerTimes.length; index += 1) {
      assert.ok(ledgerTimes[index - 1]! > ledgerTimes[index]!);
    }
  });

  it("handles empty, negative, and single-item demoEvents counts", () => {
    assert.deepEqual(demoEvents(NOW, 0), []);
    assert.deepEqual(demoEvents(NOW, -3), []);

    const single = demoEvents(NOW, 1);
    assert.equal(single.length, 1);
    assert.equal(single[0]!.ledger, DEMO_BASE_LEDGER + 1);
    assert.equal(single[0]!.ledgerClosedAt, new Date(NOW).toISOString());
  });

  it("only ever sources a blocked decision from diagnostics, and allowed decisions from the ledger", () => {
    for (let sequence = 0; sequence < 12; sequence += 1) {
      const event = syntheticDemoEvent(sequence, NOW);
      if (event.decision?.result === "blocked") {
        assert.equal(event.source, "diagnostic");
        assert.equal(event.stream, "diagnostic");
        assert.equal(event.topic, GUARD_EVENT_TOPICS.authChecked);
        assert.equal(event.transactionHash, null);
        assert.equal(event.ledger, null);
        assert.equal(event.ledgerClosedAt, null);
        assert.ok(
          event.decision.reason !== null && EXPECTED_BLOCKED_REASONS.has(event.decision.reason),
          `unexpected blocked reason: ${String(event.decision.reason)}`,
        );
      } else {
        assert.equal(event.source, "ledger");
        assert.equal(event.stream, "committed");
        assert.equal(event.ledger, DEMO_BASE_LEDGER + sequence);
        assert.equal(event.ledgerClosedAt, new Date(NOW).toISOString());
        if (event.kind === "auth_checked") {
          assert.equal(event.topic, GUARD_EVENT_TOPICS.authChecked);
          assert.equal(event.decision?.result, "allowed");
          assert.equal(event.decision?.reason, null);
          assert.ok(event.transactionHash !== null && TX_HASH_RE.test(event.transactionHash));
        } else {
          assert.equal(event.kind, "heartbeat");
          assert.equal(event.topic, GUARD_EVENT_TOPICS.heartbeat);
          assert.equal(event.transactionHash, null);
          assert.equal(event.decision, null);
          assert.deepEqual(event.data, { at: Math.floor(NOW / 1000) });
        }
      }
    }
  });

  it("cycles through allowed, blocked, and heartbeat events and all refusal reasons", () => {
    const seenKinds = new Set<string>();
    const seenReasons = new Set<string>();
    for (let sequence = 0; sequence < 12; sequence += 1) {
      const event = syntheticDemoEvent(sequence, NOW);
      seenKinds.add(event.kind === "auth_checked" ? `${event.decision?.result}` : event.kind);
      if (event.decision?.result === "blocked" && event.decision.reason !== null) {
        seenReasons.add(event.decision.reason);
      }
    }
    assert.ok(seenKinds.has("allowed"));
    assert.ok(seenKinds.has("blocked"));
    assert.ok(seenKinds.has("heartbeat"));
    assert.deepEqual(seenReasons, EXPECTED_BLOCKED_REASONS);
  });

  it("handles negative and large wrapping sequence numbers without undefined fields", () => {
    for (const sequence of [-6, -2, -1, 0xffff, 0xffff + 1]) {
      const event = syntheticDemoEvent(sequence, NOW);
      assert.equal(event.contractId, DEMO_GUARD);
      assert.ok(event.id.length > 0);
      if (event.decision?.result === "blocked") {
        assert.ok(
          event.decision.reason !== null && EXPECTED_BLOCKED_REASONS.has(event.decision.reason),
          `negative/large seq ${sequence} produced invalid reason: ${String(event.decision.reason)}`,
        );
      }
      if (event.transactionHash !== null) {
        assert.match(event.transactionHash, TX_HASH_RE);
      }
    }
  });

  it("produces deterministic, non-colliding IDs across sequences", () => {
    const blockedIds = new Set<string>();
    for (const sequence of [2, 6, 10, 14]) {
      const first = syntheticDemoEvent(sequence, NOW);
      const second = syntheticDemoEvent(sequence, NOW);
      assert.equal(first.id, second.id);
      blockedIds.add(first.id);
    }
    assert.equal(blockedIds.size, 4);
  });
});

describe("DEMO_PROTOCOL_SPEC", () => {
  it("embeds a valid WASM contractspecv0 section parseable by parseContractSpec", () => {
    assert.ok(DEMO_PROTOCOL_SPEC instanceof Uint8Array);
    assert.ok(DEMO_PROTOCOL_SPEC.length > 8);
    // `\0asm` magic and version 1 little-endian header.
    assert.deepEqual(
      Array.from(DEMO_PROTOCOL_SPEC.subarray(0, 8)),
      [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
    );

    const parsed = parseContractSpec(DEMO_PROTOCOL_SPEC);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;

    const names = parsed.functions.map((fn) => fn.name);
    assert.deepEqual(names, ["swap", "deposit", "withdraw", "heartbeat"]);

    const swap = parsed.functions[0]!;
    assert.deepEqual(
      swap.inputs.map((input) => input.name),
      ["trader", "amount_in", "min_out"],
    );
    assert.ok(swap.output !== null);
  });
});
