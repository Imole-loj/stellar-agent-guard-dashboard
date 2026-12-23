/**
 * Render-cost regressions for issues #758, #759 and #760.
 *
 * The announcer subscribes to the queue head, so appending behind it does not
 * re-render. The authorization summary is memoised and derives its rows once
 * per authorization object, and the address book list uses a memoised row with
 * stable callbacks and memoised derived checks.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, test } from "node:test";
import { installDom, loadReact, sleep, type Act } from "./domHarness.ts";
import { AriaAnnouncer } from "../../components/AriaAnnouncer.tsx";
import { AuthorizationSummaryBlock } from "../../components/AuthorizationSummary.tsx";
import { announce, clearAnnouncements } from "../../lib/guard/useAnnounce.ts";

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

test("an announcement appended behind the head does not re-render the announcer (#759)", async () => {
  clearAnnouncements();
  const container = document.createElement("div");
  document.body.appendChild(container);
  let renders = 0;
  let root: ReturnType<typeof createRoot> | undefined;
  await act(async () => {
    root = createRoot(container);
    root.render(
      react.createElement(
        react.Profiler,
        { id: "announcer", onRender: () => (renders += 1) },
        react.createElement(AriaAnnouncer),
      ),
    );
  });
  try {
    await act(async () => {
      announce("first queued message");
      await sleep(0);
    });
    const afterHead = renders;
    assert.ok(afterHead >= 2, "the first message changed the head and rendered");

    await act(async () => {
      announce("second queued message");
      await sleep(0);
    });
    assert.equal(
      renders,
      afterHead,
      "the head object did not change, so appending behind it must not re-render",
    );
  } finally {
    await act(async () => root?.unmount());
    container.remove();
    clearAnnouncements();
  }
});

test("AuthorizationSummaryBlock is memoised and precomputes derived rows (#760)", () => {
  const memoType = (AuthorizationSummaryBlock as unknown as { $$typeof?: symbol }).$$typeof;
  assert.equal(memoType, Symbol.for("react.memo"));
  const source = readFileSync("components/AuthorizationSummary.tsx", "utf8");
  assert.match(source, /useMemo<SummaryRow\[\] \| null>/);
  assert.match(source, /const ROW_STYLE = /);
  assert.equal(/style=\{\{ gap: 8/.test(source), false, "row styles are hoisted constants");
});

test("AuthorizationSummaryBlock renders the four authorization facts from derived rows (#760)", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root: ReturnType<typeof createRoot> | undefined;
  const authorization = {
    operation: "set_policy",
    guard: "CAPADGEK457RHKN4RYVUMDJTFHDSG7R5HREQONKLYK7MFKC5WFENPP44",
    networkPassphrase: "Test SDF Network ; September 2015",
    admin: "GD5S5O2MZ6FSMFH6QILG37KSQNRVR3RPSWBTTV4JOUJ7J6TWLLL5LAVS",
  };
  await act(async () => {
    root = createRoot(container);
    root.render(
      react.createElement(AuthorizationSummaryBlock, { authorization, purpose: "this freeze" }),
    );
  });
  try {
    assert.equal(container.querySelectorAll(".auth-summary-fields > div").length, 4);
    assert.match(container.textContent ?? "", /set_policy\(\)/);
    assert.match(container.textContent ?? "", /this freeze/);
  } finally {
    await act(async () => root?.unmount());
    container.remove();
  }
});

test("AddressBookModal memoises rows, callbacks and derived checks (#758)", () => {
  const source = readFileSync("components/AddressBookModal.tsx", "utf8");
  assert.match(source, /const ContactRow = memo\(function ContactRow\(/);
  assert.match(source, /const edit = useCallback\(/);
  assert.match(source, /const remove = useCallback\(/);
  assert.match(source, /const addressInBook = useMemo\(/);
  assert.match(source, /const labelError = useMemo\(/);
  assert.match(source, /const previewHasIssues = useMemo\(/);
  assert.match(source, /<ContactRow/);
  assert.equal(
    /contacts\.map\(\(contact\) => \(\s*<div/.test(source),
    false,
    "contact rows are rendered through the memoised row component",
  );
});
