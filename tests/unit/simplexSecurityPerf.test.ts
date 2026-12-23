/**
 * Security and hot-path regressions for the simplex001 batch:
 * #780 webhook SSRF validation, #779 input sanitizer hardening,
 * #776 chain ledger-key cache, #773 authorization-summary caches.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { rpc } from "@stellar/stellar-sdk";
import { isBlockedWebhookHost, validateWebhookUrl } from "../../lib/guard/webhookDispatcher.ts";
import {
  redactDiagnostics,
  sanitizeAddressInput,
  validateLabel,
} from "../../lib/guard/inputSanitizer.ts";
import {
  chainReadCacheStatsForTest,
  readContractStorage,
  readPersistentEntry,
  resetChainReadCachesForTest,
} from "../../lib/guard/chain.ts";
import {
  authorizationFieldLabel,
  authorizationId,
  authorizationSummaryLookupStatsForTest,
  missingAuthorizationFields,
  resetAuthorizationSummaryCachesForTest,
  summarizeAuthorizationContext,
  type AuthorizationContext,
} from "../../lib/guard/authorizationSummary.ts";

const GUARD = "CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44";
const SECRET = `S${"A".repeat(55)}`;

test("webhook URLs refuse loopback, private, link-local and metadata hosts (#780)", () => {
  const blocked = [
    "https://localhost/hook",
    "https://foo.localhost/hook",
    "https://127.0.0.1/hook",
    "https://127.1/hook",
    "https://0.0.0.0/hook",
    "https://10.0.0.5/hook",
    "https://100.64.0.1/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://172.16.0.1/hook",
    "https://192.168.1.10/hook",
    "https://[::1]/hook",
    "https://[::]/hook",
    "https://[fd00::1]/hook",
    "https://[fe80::1]/hook",
    "https://[::ffff:127.0.0.1]/hook",
    "https://[::ffff:7f00:1]/hook",
    "https://metadata.google.internal/computeMetadata/v1/",
    "https://metadata/hook",
    "https://instance-data/latest",
  ];
  for (const url of blocked) {
    const error = validateWebhookUrl(url);
    assert.ok(error !== null, `${url} must be refused`);
    assert.match(error, /public webhook host/i, url);
    assert.doesNotMatch(error, /169\.254|127\.0\.0\.1|localhost/i, "no host echo in refusal");
  }
  assert.equal(isBlockedWebhookHost("localhost"), true);
  assert.equal(isBlockedWebhookHost("hooks.example.com"), false);

  // Public endpoints remain valid; plain-http localhost remains the explicit local-test exemption.
  assert.equal(validateWebhookUrl("https://hooks.example.com/guard"), null);
  assert.equal(validateWebhookUrl("http://localhost:3000/hook"), null);
  assert.equal(validateWebhookUrl("http://127.0.0.1:8080/hook"), null);
  assert.equal(validateWebhookUrl("http://[::1]:8080/hook"), null);
  assert.match(validateWebhookUrl("http://hooks.example.com/hook") ?? "", /https/);
});

test("webhook validation still refuses embedded credentials and secret query params (#780)", () => {
  assert.match(
    validateWebhookUrl("https://user:pass@169.254.169.254/x") ?? "",
    /must not carry credentials/,
  );
  const secretParam = validateWebhookUrl("https://hooks.example.com/x?token=abc123");
  assert.match(secretParam ?? "", /secret-bearing query parameter/);
  assert.doesNotMatch(secretParam ?? "", /abc123/);
});

test("sanitizeAddressInput strips control/invisible characters before screening (#779)", () => {
  // A seed split by a zero-width joiner is normalized back into a seed and caught.
  assert.equal(sanitizeAddressInput(`S${"A".repeat(20)}\u200B${"A".repeat(35)}`), "");
  // Bidi overrides / controls are never part of an address and are removed.
  assert.equal(
    sanitizeAddressInput(`GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ\u202E`),
    "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ",
  );
  assert.equal(
    sanitizeAddressInput("  GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ  ").length,
    60,
    "ordinary whitespace is left untouched",
  );
});

test("redactDiagnostics covers expanded credential shapes without leaking secrets (#779)", () => {
  const cases: Array<[string, string[]]> = [
    [`key: ${SECRET}`, [SECRET]],
    ["https://user:supersecret@hooks.example.com/x", ["supersecret"]],
    ["ftp://user:ftpsecret@files.example.com/x", ["ftpsecret"]],
    ["https://hooks.example.com/x?access_token=abc123&client_secret=shh456", ["abc123", "shh456"]],
    ["Authorization: Basic dXNlcjpwYXNz", ["dXNlcjpwYXNz"]],
    ['{"private_key":"rawkeyvalue","access_token":"tok123"}', ["rawkeyvalue", "tok123"]],
    ["X-Api-Key: header-secret-value", ["header-secret-value"]],
    ["Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig", ["eyJhbGciOiJIUzI1NiJ9"]],
  ];
  for (const [input, secrets] of cases) {
    const output = redactDiagnostics(input);
    assert.match(output, /\[REDACTED\]/, input);
    for (const secret of secrets) {
      assert.equal(
        output.includes(secret),
        false,
        `${secret} must not survive redaction of ${input}`,
      );
    }
  }
});

test("labels still reject control and format characters and accept normalized whitespace (#779)", () => {
  assert.equal(validateLabel("Vault\u0000Promo").ok, false);
  assert.equal(validateLabel("Vault\u202EPromo").ok, false);
  assert.equal(validateLabel("Vault\nPromo").ok, true);
});

test("chain caches immutable ledger keys across repeated reads (#776)", async () => {
  resetChainReadCachesForTest();
  const storageCalls: number[] = [];
  const server = {
    getLedgerEntries: async (...keys: unknown[]) => {
      storageCalls.push(keys.length);
      return { entries: [], latestLedger: 1 };
    },
  } as unknown as rpc.Server;

  const first = await readContractStorage(server, GUARD);
  assert.equal(first.ok, true);
  assert.equal(chainReadCacheStatsForTest().storageKeyMisses, 1);
  assert.equal(chainReadCacheStatsForTest().storageKeyHits, 0);

  const second = await readContractStorage(server, GUARD);
  assert.equal(second.ok, true);
  assert.equal(storageCalls.length, 2);
  assert.equal(storageCalls[1], storageCalls[0], "same key set requested");
  assert.equal(chainReadCacheStatsForTest().storageKeyMisses, 1);
  assert.equal(chainReadCacheStatsForTest().storageKeyHits, 1);

  const window1 = await readPersistentEntry(server, GUARD, "Window");
  const window2 = await readPersistentEntry(server, GUARD, "Window");
  assert.equal(window1.ok, true);
  assert.equal(window2.ok, true);
  assert.equal(chainReadCacheStatsForTest().persistentKeyMisses, 1);
  assert.equal(chainReadCacheStatsForTest().persistentKeyHits, 1);

  await readPersistentEntry(server, GUARD, "Admin");
  assert.equal(chainReadCacheStatsForTest().persistentKeyMisses, 2);
});

test("authorization summary caches ids, missing fields and summaries per context (#773)", () => {
  resetAuthorizationSummaryCachesForTest();
  const context: AuthorizationContext = {
    operation: "set_policy",
    guard: GUARD,
    networkPassphrase: "Test SDF Network ; September 2015",
    admin: "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ",
  };

  const id1 = authorizationId(context);
  const id2 = authorizationId(context);
  assert.equal(id1, id2);
  assert.match(id1, /^authorization\|set_policy\|/);

  assert.deepEqual(missingAuthorizationFields(context), []);
  assert.deepEqual(missingAuthorizationFields(context), []);

  const summary1 = summarizeAuthorizationContext(context);
  const summary2 = summarizeAuthorizationContext(context);
  assert.equal(summary1, summary2, "the same context reuses the derived summary");
  assert.equal(summary1.lines.length, 4);
  assert.equal(authorizationFieldLabel("guard"), "Guard contract");

  assert.deepEqual(authorizationSummaryLookupStatsForTest(), {
    idHits: 2, // second authorizationId call, plus the summary's cached id lookup
    missingHits: 1,
    summaryHits: 1,
    transactionHits: 0,
  });

  // A fresh context object with the same values still produces the same id/fields.
  const copy = { ...context };
  assert.equal(authorizationId(copy), id1);
  assert.deepEqual(missingAuthorizationFields({ ...context, admin: "  " }), ["admin"]);
});
