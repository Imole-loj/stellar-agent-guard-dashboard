/**
 * Security hardening for the registry, memory wiper, offline detection and
 * observer mode (issues #784, #786, #787, #789).
 *
 * Each suite exercises the abuse case the issue names, not only the happy path:
 * malformed addresses and imports never reach RPC, registered secret buffers
 * verify as zeroed without logging, offline views never echo endpoint secrets,
 * and observer mode refuses at the signing boundary rather than only in the UI.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it, mock } from "node:test";
import { KNOWN_INSTANCES } from "../../lib/guard/instance.ts";
import {
  addGuard,
  isValidGuardAddress,
  normalizeGuardAddress,
  planBulkCleanup,
  previewRegistryMerge,
  verifyGuardIsLive,
  type GuardAddressCheck,
} from "../../lib/guard/registry.ts";
import { memoryWiper } from "../../lib/guard/memoryWiper.ts";
import { evaluateOffline, safeOfflineEndpoint } from "../../lib/guard/online.ts";
import {
  ObserverWriteBlockedError,
  WRITE_DISABLED_HINT,
  assertWriteAllowed,
  signingAllowed,
} from "../../lib/guard/observerMode.ts";

const GUARD = KNOWN_INSTANCES[0]!.guard;
const OTHER_GUARD = KNOWN_INSTANCES[1]!.guard;
const OPERATOR = {
  address: "GD5S5O2MZ6FSMFH6QILG37KSQNRVR3RPSWBTTV4JOUJ7J6TWLLL5LAVS",
  networkPassphrase: "Test SDF Network ; September 2015",
};

function fakeServerThatMustNotBeCalled(): unknown {
  return new Proxy(
    {},
    {
      get() {
        throw new Error("RPC server must not be touched for invalid input");
      },
    },
  );
}

describe("guard address validation (#789)", () => {
  it("accepts a checksummed C… address and returns the canonical value", () => {
    const checked = normalizeGuardAddress(`  ${GUARD}  `);
    assert.equal(checked.ok, true);
    assert.equal(checked.ok && checked.address, GUARD);
    assert.equal(isValidGuardAddress(GUARD), true);
  });

  it("refuses non-strings, overlong input, internal or control characters, and bad checksums", () => {
    const badInputs: unknown[] = [
      null,
      undefined,
      42,
      {},
      [],
      "",
      "not-a-contract",
      `${GUARD}\u200b`,
      `${GUARD}\n`,
      `${GUARD}\u0000`,
      `${GUARD} ${GUARD}`,
      `${GUARD.slice(0, 20)} ${GUARD.slice(21)}`,
      `${GUARD}A`,
      `${GUARD.slice(0, -1)}A`,
    ];
    for (const input of badInputs) {
      const checked: GuardAddressCheck = normalizeGuardAddress(input);
      assert.equal(checked.ok, false, `expected rejection for ${JSON.stringify(input)}`);
      assert.equal(isValidGuardAddress(input as string), false);
    }
    assert.equal(normalizeGuardAddress("C" + "A".repeat(500)).ok, false);
  });

  it("rejects invalid addresses and labels before touching the RPC server", async () => {
    const server = fakeServerThatMustNotBeCalled();
    const result = await addGuard({
      server: server as never,
      address: `${GUARD}\u0007`,
      label: "Treasury",
    });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.kind, "invalid");

    const badLabel = await addGuard({
      server: server as never,
      address: GUARD,
      label: "Treasury\u200B",
    });
    assert.equal(badLabel.ok, false);
    assert.equal(badLabel.ok === false && badLabel.kind, "invalid");

    const nonString = await addGuard({
      server: server as never,
      address: 123 as unknown as string,
      label: "Treasury",
    });
    assert.equal(nonString.ok, false);
    assert.equal(nonString.ok === false && nonString.kind, "invalid");

    const live = await verifyGuardIsLive(server as never, "bad");
    assert.equal(live.ok, false);
    assert.match(live.ok === false ? live.error : "", /valid Soroban contract address/);
  });

  it("rejects malicious imported records and never echoes the rejected address", () => {
    const secretLike = `S${"A".repeat(55)}`;
    const preview = previewRegistryMerge(
      [
        {
          guard: GUARD,
          label: "Existing",
          network: "testnet",
          addedAt: "2026-01-01T00:00:00.000Z",
          provenance: "saved",
        },
      ],
      [
        { guard: secretLike, label: "Evil", network: "testnet" },
        { guard: OTHER_GUARD, label: "Hidden\u200B", network: "testnet" },
        { guard: OTHER_GUARD, label: "Ok", network: "testnet\u0007" },
        { guard: { toString: () => GUARD }, label: "Obj", network: "testnet" },
        { guard: OTHER_GUARD, label: 7, network: "testnet" },
      ],
      "testnet",
    );
    assert.equal(preview.additions.length, 0);
    assert.equal(preview.invalid.length, 5);
    assert.equal(JSON.stringify(preview.invalid).includes(secretLike), false);
  });

  it("still merges valid imports after hardening", () => {
    const preview = previewRegistryMerge(
      [],
      [{ guard: OTHER_GUARD, label: "Treasury" }],
      "testnet",
    );
    assert.equal(preview.ok, true);
    assert.deepEqual(preview.additions, [
      { guard: OTHER_GUARD, label: "Treasury", network: "testnet" },
    ]);
    assert.equal(preview.invalid.length, 0);
  });

  it("bulk cleanup tolerates non-string selection entries", () => {
    const instances = [
      {
        guard: GUARD,
        label: "Known",
        network: "testnet",
        addedAt: "2026-01-01T00:00:00.000Z",
        provenance: "known",
      },
    ];
    const plan = planBulkCleanup({
      instances,
      selected: [null as unknown as string, 3 as unknown as string, "   "],
    });
    assert.equal(plan.ok, false);
  });
});

describe("memory wiper verification (#787)", () => {
  it("zeroes registered buffers and reports verification", () => {
    const buffer = new Uint8Array([1, 2, 3, 4, 255]);
    const unregister = memoryWiper.registerBuffer(buffer);
    const report = memoryWiper.wipe();
    assert.deepEqual([...buffer], [0, 0, 0, 0, 0]);
    assert.equal(report.buffersCleared, 1);
    assert.equal(report.buffersVerified, true);
    unregister();
  });

  it("contains callback and storage failures and never logs secrets", () => {
    const log = mock.method(console, "log", () => {});
    const error = mock.method(console, "error", () => {});
    const ran = mock.fn();
    memoryWiper.registerBuffer(new Uint8Array([9, 9, 9]));
    const unregisterThrower = memoryWiper.add(() => {
      throw new Error(
        "callback failed with SA7Q2XQZ4YQJ4Q7Q2XQZ4YQJ4Q7Q2XQZ4YQJ4Q7Q2XQZ4YQJ4Q7Q2XQ",
      );
    });
    const unregisterAfter = memoryWiper.add(ran);
    global.window = {
      sessionStorage: {
        clear: () => {
          throw new Error("storage denied");
        },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    } as never;

    const report = memoryWiper.wipe();
    assert.equal(ran.mock.callCount(), 1, "later callbacks still run");
    assert.equal(report.failedCallbacks, 1);
    assert.equal(report.sessionStorageCleared, false);
    assert.equal(report.buffersVerified, true);
    assert.equal(log.mock.callCount(), 0);
    assert.equal(error.mock.callCount(), 0);

    unregisterThrower();
    unregisterAfter();
    delete (global as { window?: unknown }).window;
    log.mock.restore();
    error.mock.restore();
  });

  it("refuses non-buffer registrations", () => {
    assert.throws(() => memoryWiper.registerBuffer([1, 2, 3] as never), TypeError);
  });
});

describe("offline detection does not leak endpoints (#786)", () => {
  it("reduces endpoints to scheme, host and port only", () => {
    assert.equal(
      safeOfflineEndpoint(
        "https://user:pass@rpc.example.org:8443/secret/path?api_key=TOPSECRET#frag",
      ),
      "https://rpc.example.org:8443",
    );
    assert.equal(
      safeOfflineEndpoint("http://localhost:8000/soroban/rpc?token=x"),
      "http://localhost:8000",
    );
    assert.equal(safeOfflineEndpoint("javascript:alert(1)"), "the configured endpoint");
    assert.equal(safeOfflineEndpoint("not a url"), "the configured endpoint");
    assert.equal(safeOfflineEndpoint(""), "the configured endpoint");
  });

  it("never echoes credentials, paths or query secrets in the offline view", () => {
    const view = evaluateOffline({
      online: true,
      liveReadFailed: true,
      endpoint: "https://admin:hunter2@rpc.example.org/private/key?token=SHOULD_NOT_LEAK",
    });
    const serialized = JSON.stringify(view);
    assert.equal(serialized.includes("hunter2"), false);
    assert.equal(serialized.includes("/private/key"), false);
    assert.equal(serialized.includes("SHOULD_NOT_LEAK"), false);
    assert.equal(view.detail.includes("https://rpc.example.org"), true);
    assert.match(view.detail, /passive/);
    assert.equal(view.writesDisabled, true);
  });

  it("keeps the existing message unchanged when no endpoint is given", () => {
    const view = evaluateOffline({ online: false, liveReadFailed: false });
    assert.match(view.detail, /There is no network connection/);
    assert.equal(view.detail.includes("passive"), false);
  });

  it("does not perform network probes for connectivity", () => {
    const source = readFileSync("lib/guard/online.ts", "utf8");
    assert.equal(/\bfetch\s*\(/.test(source), false);
    assert.equal(/XMLHttpRequest/.test(source), false);
  });
});

describe("observer mode cannot reach a signer (#784)", () => {
  it("throws a typed refusal when no wallet is connected", () => {
    for (const wallet of [null, undefined, {}, { address: "" }, { address: null }]) {
      assert.throws(
        () => assertWriteAllowed(wallet),
        (error: unknown) =>
          error instanceof ObserverWriteBlockedError &&
          error.code === "OBSERVER_WRITE_BLOCKED" &&
          error.message.includes(WRITE_DISABLED_HINT),
      );
    }
    assert.equal(signingAllowed(null).allowed, false);
  });

  it("returns the connected admin address for a real session", () => {
    assert.equal(assertWriteAllowed(OPERATOR), OPERATOR.address);
    assert.equal(assertWriteAllowed(OPERATOR, "freeze"), OPERATOR.address);
    assert.equal(signingAllowed(OPERATOR).allowed, true);
  });

  it("names the refused action without leaking anything else", () => {
    assert.throws(
      () => assertWriteAllowed(null, "freezing the guard"),
      /freezing the guard cannot be signed/,
    );
  });

  it("guards the GuardProvider signer through assertWriteAllowed", () => {
    const source = readFileSync("components/GuardProvider.tsx", "utf8");
    assert.match(
      source,
      /import \{[^}]*assertWriteAllowed[^}]*\} from "\.\.\/lib\/guard\/observerMode\.ts"/,
    );
    assert.match(source, /const address = assertWriteAllowed\(wallet\);/);
    assert.equal(/freighterSigner\(wallet\.address/.test(source), false);
  });
});
