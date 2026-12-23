import assert from "node:assert/strict";
import { test } from "node:test";
import { DOCS_BASE, HELP_DOCS, helpHref, type HelpDoc } from "../../lib/guard/helpLinks.ts";

const BASE = "https://github.com/Stellar-Agent-Guard/stellar-agent-guard-dashboard/blob/main";

test("DOCS_BASE points at the repository docs tree on main", () => {
  assert.equal(DOCS_BASE, BASE);
});

test("HELP_DOCS names every expected help document", () => {
  assert.deepEqual(Object.keys(HELP_DOCS).sort(), [
    "enforcementScope",
    "incidentRunbook",
    "keyboard",
    "overview",
  ]);
});

test("each help doc path is repository-relative and has no leading slash", () => {
  for (const doc of Object.values(HELP_DOCS)) {
    assert.ok(doc.startsWith("docs/"), `${doc} should be a docs/ path`);
    assert.ok(!doc.startsWith("/"), `${doc} should not be root-absolute`);
    assert.ok(doc.endsWith(".md"), `${doc} should point at a markdown document`);
  }
});

test("helpHref builds the absolute URL for each doc without an anchor", () => {
  const cases: Array<[HelpDoc, string]> = [
    ["keyboard", `${BASE}/docs/guides/keyboard-and-screen-reader.md`],
    ["overview", `${BASE}/docs/screens/overview.md`],
    ["enforcementScope", `${BASE}/docs/enforcement-scope.md`],
    ["incidentRunbook", `${BASE}/docs/runbooks/emergency-freeze.md`],
  ];
  for (const [doc, expected] of cases) {
    assert.equal(helpHref(doc), expected, `${doc} should resolve to its docs URL`);
  }
});

test("helpHref appends the anchor when one is provided", () => {
  const base = helpHref("keyboard");
  assert.equal(helpHref("keyboard", "shortcuts"), `${base}#shortcuts`);
  assert.equal(helpHref("overview", "status-panel"), `${helpHref("overview")}#status-panel`);
  assert.equal(
    helpHref("incidentRunbook", "freeze-procedure"),
    `${helpHref("incidentRunbook")}#freeze-procedure`,
  );
});

test("helpHref anchor is appended verbatim without encoding", () => {
  assert.equal(helpHref("enforcementScope", "scope"), `${helpHref("enforcementScope")}#scope`);
});

test("HelpDoc type covers every key of HELP_DOCS", () => {
  const allDocs: HelpDoc[] = ["keyboard", "overview", "enforcementScope", "incidentRunbook"];
  for (const doc of allDocs) {
    assert.ok(doc in HELP_DOCS, `${doc} should be a valid HelpDoc key`);
  }
});
