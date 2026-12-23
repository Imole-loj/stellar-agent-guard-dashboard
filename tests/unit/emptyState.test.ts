import assert from "node:assert/strict";
import { before, test } from "node:test";
import type { ReactElement } from "react";
import { installDom, loadReact, type Act } from "./domHarness.ts";
import { EmptyState } from "../../components/bits.tsx";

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

async function mount(element: ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root: ReturnType<typeof createRoot> | undefined;
  await act(async () => {
    root = createRoot(container);
    root.render(element);
  });
  return {
    container,
    unmount: async () => {
      await act(async () => {
        root?.unmount();
      });
      container.remove();
    },
  };
}

test("EmptyState renders a title, hint, details and a recovery action", async () => {
  const rendered = await mount(
    react.createElement(EmptyState, {
      title: "No guards registered",
      hint: "Register a guard to monitor it.",
      details: react.createElement("p", null, "Fleet membership is browser-local."),
      action: react.createElement("button", { type: "button" }, "Register Guard"),
      className: "fleet-empty",
      testId: "empty-state",
    }),
  );
  try {
    const root = rendered.container.querySelector('[data-testid="empty-state"]');
    assert.ok(root, "the test id is forwarded to the root element");
    assert.ok(root.classList.contains("empty-state"));
    assert.ok(root.classList.contains("fleet-empty"));
    assert.equal(root.querySelector("strong")?.textContent, "No guards registered");
    assert.match(root.textContent ?? "", /Register a guard to monitor it\./);
    assert.match(root.textContent ?? "", /Fleet membership is browser-local\./);
    assert.equal(root.querySelector(".empty-state-action button")?.textContent, "Register Guard");
  } finally {
    await rendered.unmount();
  }
});

test("EmptyState omits the action wrapper when there is no recovery control", async () => {
  const rendered = await mount(
    react.createElement(EmptyState, {
      title: "No events yet",
      hint: "Events appear here as they settle.",
    }),
  );
  try {
    const root = rendered.container.querySelector(".empty-state");
    assert.ok(root);
    assert.equal(root.querySelector(".empty-state-action"), null);
    assert.equal(root.textContent, "No events yetEvents appear here as they settle.");
  } finally {
    await rendered.unmount();
  }
});
