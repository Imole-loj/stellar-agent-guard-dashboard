import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  AUDIT_EVENT_FIELDS,
  AUDIT_FIELDS_ARE_COMPLETE,
  AUDIT_HEADER_FIELDS,
  AUDIT_LOG_SCHEMA,
  NDJSON_MIME,
  auditLogFilename,
  isFilterActive,
  ndjsonLine,
  telemetryToAuditLog,
  toAuditRecord,
  toJsonSafe,
  toNdjson,
  type NdjsonExportParams,
} from "../../lib/guard/exportFormats.ts";
import type { TelemetryEvent } from "../../lib/guard/telemetry.ts";
import { EMPTY_TELEMETRY_FILTER, type TelemetryFilter } from "../../lib/guard/telemetryExport.ts";
import { withIdentity } from "../mocks/eventFixtures.ts";

const GUARD = "CAYJZT4XH5SWDXNR7MZJCCUBIDAT2KZDDUTZ7OZQEMKCPJGD4P3X4CU7";
const TX = "ab".repeat(32);
const SEED = `S${"A".repeat(55)}`;
const EXPORTED_AT = new Date("2026-01-02T03:04:05.678Z");

function event(overrides: Partial<TelemetryEvent> = {}): TelemetryEvent {
  return withIdentity({
    kind: "heartbeat",
    topic: "event_heartbeat",
    source: "ledger",
    contractId: GUARD,
    ledger: 100,
    ledgerClosedAt: "2026-01-02T03:04:05Z",
    transactionHash: TX,
    decision: null,
    data: {},
    ...overrides,
  });
}

function lines(ndjson: string): string[] {
  assert.ok(ndjson.endsWith("\n"), "every NDJSON record is newline-terminated");
  return ndjson.slice(0, -1).split("\n");
}

function log(overrides: Partial<NdjsonExportParams> = {}): string {
  return telemetryToAuditLog({
    events: [],
    bufferedCount: 0,
    guard: GUARD,
    network: "testnet",
    filter: EMPTY_TELEMETRY_FILTER,
    latestLedger: null,
    demo: false,
    exportedAt: EXPORTED_AT,
    ...overrides,
  });
}

describe("export format constants", () => {
  test("schema id and mime type are stable", () => {
    assert.equal(AUDIT_LOG_SCHEMA, "stellar-agent-guard/telemetry-audit@1");
    assert.equal(NDJSON_MIME, "application/x-ndjson");
  });

  test("the declared field lists stay in sync with the records", () => {
    assert.equal(AUDIT_FIELDS_ARE_COMPLETE, true);
    assert.deepEqual(Object.keys(toAuditRecord(event())), [...AUDIT_EVENT_FIELDS]);
    const header = JSON.parse(lines(log())[0]!) as Record<string, unknown>;
    assert.deepEqual(Object.keys(header), [...AUDIT_HEADER_FIELDS]);
  });
});

describe("toJsonSafe", () => {
  test("nullish values become null and primitives pass through", () => {
    assert.equal(toJsonSafe(null), null);
    assert.equal(toJsonSafe(undefined), null);
    assert.equal(toJsonSafe("text"), "text");
    assert.equal(toJsonSafe(""), "");
    assert.equal(toJsonSafe(true), true);
    assert.equal(toJsonSafe(false), false);
    assert.equal(toJsonSafe(0), 0);
    assert.equal(toJsonSafe(1.5), 1.5);
    assert.ok(Object.is(toJsonSafe(-0), -0));
  });

  test("bigints and non-finite or unsafe numbers become exact decimal text", () => {
    assert.equal(toJsonSafe(0n), "0");
    assert.equal(toJsonSafe(-1n), "-1");
    assert.equal(toJsonSafe(18_446_744_073_709_551_615n), "18446744073709551615");
    assert.equal(toJsonSafe(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
    assert.equal(toJsonSafe(Number.MAX_SAFE_INTEGER + 1), "9007199254740992");
    assert.equal(toJsonSafe(Number.NaN), "NaN");
    assert.equal(toJsonSafe(Number.POSITIVE_INFINITY), "Infinity");
    assert.equal(toJsonSafe(Number.NEGATIVE_INFINITY), "-Infinity");
  });

  test("bytes, dates and symbols render without throwing", () => {
    assert.deepEqual(toJsonSafe(new Uint8Array([])), { hex: "" });
    assert.deepEqual(toJsonSafe(new Uint8Array([0, 15, 255])), { hex: "000fff" });
    assert.equal(toJsonSafe(new Date("2026-01-02T03:04:05.678Z")), "2026-01-02T03:04:05.678Z");
    assert.equal(toJsonSafe(Symbol("tag")), "Symbol(tag)");
  });

  test("maps, arrays and nested objects keep their shape", () => {
    assert.deepEqual(
      toJsonSafe(
        new Map<unknown, unknown>([
          [1n, "one"],
          ["k", 2n],
        ]),
      ),
      {
        "1": "one",
        k: "2",
      },
    );
    assert.deepEqual(toJsonSafe(["a", 1n, null, undefined, { n: 2n }]), [
      "a",
      "1",
      null,
      null,
      { n: "2" },
    ]);
    assert.deepEqual(toJsonSafe({ outer: { inner: [3n, new Uint8Array([1])] } }), {
      outer: { inner: ["3", { hex: "01" }] },
    });
  });

  test("objects with their own toString are stored as their canonical string", () => {
    class Canonical {
      toString(): string {
        return "GCANONICAL";
      }
    }
    assert.equal(toJsonSafe(new Canonical()), "GCANONICAL");
    assert.deepEqual(toJsonSafe({ value: new Canonical() }), { value: "GCANONICAL" });
  });
});

describe("NDJSON serializers", () => {
  test("no records produce an empty file rather than a blank line", () => {
    assert.equal(toNdjson([]), "");
  });

  test("each record is one newline-terminated line in input order", () => {
    const records = [{ a: 1 }, null, [true, false]];
    const out = toNdjson(records);
    assert.equal(out, '{"a":1}\nnull\n[true,false]\n');
    assert.deepEqual(
      lines(out).map((line) => JSON.parse(line)),
      records,
    );
  });

  test("line separators and control characters cannot split a record", () => {
    const value = `a${String.fromCharCode(0x2028)}b${String.fromCharCode(0x2029)}c\n\t"d"`;
    const line = ndjsonLine({ value });
    assert.equal(line.includes("\n"), false);
    assert.equal(line.includes("\r"), false);
    assert.equal(line.includes(String.fromCharCode(0x2028)), false);
    assert.equal(line.includes(String.fromCharCode(0x2029)), false);
    assert.equal(JSON.parse(line).value, value);
  });

  test("json-safe records keep exact bigint text", () => {
    const line = ndjsonLine(toJsonSafe({ amount: 18_446_744_073_709_551_615n }));
    assert.equal(line, '{"amount":"18446744073709551615"}');
  });
});

describe("toAuditRecord", () => {
  test("a minimal event uses typed nulls instead of invented values", () => {
    const base = event({
      ledger: null,
      ledgerClosedAt: null,
      transactionHash: null,
      decision: null,
      data: null,
    });
    const record = toAuditRecord({ ...base, observedAt: null });
    assert.equal(record.record, "guard_event");
    assert.equal(record.kind, "heartbeat");
    assert.equal(record.verdict, null);
    assert.equal(record.reason, null);
    assert.equal(record.ledger, null);
    assert.equal(record.timestamp, null);
    assert.equal(record.timestampSource, null);
    assert.equal(record.ledgerClosedAt, null);
    assert.equal(record.observedAt, null);
    assert.equal(record.transactionHash, null);
    assert.equal(record.data, null);
    assert.equal(record.raw, null);
  });

  test("ledger zero and the safe-integer boundary are decimal strings", () => {
    assert.equal(toAuditRecord(event({ ledger: 0 })).ledger, "0");
    assert.equal(
      toAuditRecord(event({ ledger: Number.MAX_SAFE_INTEGER })).ledger,
      "9007199254740991",
    );
  });

  test("timestamp source prefers the ledger close and falls back to observation", () => {
    const byLedger = toAuditRecord(
      event({
        ledgerClosedAt: "2026-01-02T03:04:05.999Z",
        observedAt: "2026-01-02T03:05:00Z",
      }),
    );
    assert.equal(byLedger.timestamp, "2026-01-02T03:04:05Z");
    assert.equal(byLedger.timestampSource, "ledger_close");

    const byObservation = toAuditRecord(
      event({ ledgerClosedAt: null, observedAt: "2026-01-02T03:05:00.123Z" }),
    );
    assert.equal(byObservation.timestamp, "2026-01-02T03:05:00Z");
    assert.equal(byObservation.timestampSource, "observed");
  });

  test("secret-shaped data is redacted before it reaches the record", () => {
    const record = toAuditRecord(event({ data: { secretKey: SEED, note: "Bearer abc123" } }));
    assert.deepEqual(record.data, { secretKey: "[REDACTED]", note: "Bearer [REDACTED]" });
  });

  test("raw XDR arrays are copied so later mutations cannot change the record", () => {
    const topicXdr = ["one", "two"];
    const raw = {
      eventId: "id",
      topicXdr,
      valueXdr: null,
      diagnosticEventXdr: null,
      inSuccessfulContractCall: true,
    };
    const record = toAuditRecord(event({ raw }));
    topicXdr.push("three");
    assert.deepEqual(record.raw?.topicXdr, ["one", "two"]);
  });
});

describe("isFilterActive", () => {
  test("an empty or whitespace-only filter is not narrowing", () => {
    assert.equal(isFilterActive(EMPTY_TELEMETRY_FILTER), false);
    assert.equal(isFilterActive({ ...EMPTY_TELEMETRY_FILTER, contract: "   " }), false);
  });

  test("each narrowed dimension marks the export as filtered", () => {
    assert.equal(isFilterActive({ ...EMPTY_TELEMETRY_FILTER, verdict: "allowed" }), true);
    assert.equal(isFilterActive({ ...EMPTY_TELEMETRY_FILTER, verdict: "blocked" }), true);
    assert.equal(isFilterActive({ ...EMPTY_TELEMETRY_FILTER, topic: "event_heartbeat" }), true);
    assert.equal(isFilterActive({ ...EMPTY_TELEMETRY_FILTER, contract: "CAYJ" }), true);
    assert.equal(
      isFilterActive({ verdict: "blocked", topic: "event_auth_checked", contract: "CAYJ" }),
      true,
    );
  });
});

describe("telemetryToAuditLog", () => {
  test("an empty export still writes exactly one deterministic header line", () => {
    const rows = lines(log());
    assert.equal(rows.length, 1);
    assert.deepEqual(JSON.parse(rows[0]!), {
      record: "audit_header",
      schema: AUDIT_LOG_SCHEMA,
      exportedAt: "2026-01-02T03:04:05.678Z",
      guard: GUARD,
      network: "testnet",
      scope: "full",
      filter: { verdict: "all", topic: "all", contract: "" },
      eventCount: 0,
      bufferedCount: 0,
      latestLedger: null,
      demo: false,
    });
  });

  test("header and event keys follow the declared field lists", () => {
    const parsed = lines(log({ events: [event({ data: { n: 1n } })] })).map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
    assert.deepEqual(Object.keys(parsed[0]!), [...AUDIT_HEADER_FIELDS]);
    assert.deepEqual(Object.keys(parsed[1]!), [...AUDIT_EVENT_FIELDS]);
    assert.deepEqual(parsed[1]!.data, { n: "1" });
  });

  test("boundary counts and ledger zero are preserved", () => {
    const header = JSON.parse(
      lines(log({ events: [event(), event()], bufferedCount: 2, latestLedger: 0 }))[0]!,
    ) as Record<string, unknown>;
    assert.equal(header.eventCount, 2);
    assert.equal(header.bufferedCount, 2);
    assert.equal(header.latestLedger, "0");
  });

  test("a narrowing filter changes the scope and is trimmed in the header", () => {
    const filter: TelemetryFilter = { verdict: "blocked", topic: "all", contract: "  CAYJ  " };
    const header = JSON.parse(lines(log({ filter, demo: true }))[0]!) as Record<string, unknown>;
    assert.equal(header.scope, "filtered");
    assert.deepEqual(header.filter, { verdict: "blocked", topic: "all", contract: "CAYJ" });
    assert.equal(header.demo, true);
  });

  test("one line is written per event, preserving input order", () => {
    const parsed = lines(log({ events: [event({ ledger: 1 }), event({ ledger: 2 })] })).map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
    assert.equal(parsed.length, 3);
    assert.equal(parsed[1]!.ledger, "1");
    assert.equal(parsed[2]!.ledger, "2");
  });
});

describe("auditLogFilename", () => {
  const at = new Date("2026-01-02T03:04:05.678Z");

  test("drops milliseconds, replaces colons and keeps a full-scope name", () => {
    assert.equal(auditLogFilename(at), "guard-audit-log-2026-01-02T03-04-05Z.ndjson");
  });

  test("marks a filtered export", () => {
    assert.equal(
      auditLogFilename(at, "filtered"),
      "guard-audit-log-filtered-2026-01-02T03-04-05Z.ndjson",
    );
  });

  test("handles the epoch boundary and stays filesystem safe", () => {
    const name = auditLogFilename(new Date(0));
    assert.equal(name, "guard-audit-log-1970-01-01T00-00-00Z.ndjson");
    assert.ok(name.endsWith(".ndjson"));
    assert.equal(/[:/\\]/.test(name), false);
  });
});
