import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, before, test } from "node:test";
import type { ReactElement } from "react";
import { installDom, loadReact, type Act } from "./domHarness.ts";
import { ToastContainer } from "../../components/ToastContainer.tsx";
import { HeaderRefreshStatus } from "../../components/HeaderRefreshStatus.tsx";
import { DashboardGrid } from "../../components/DashboardGrid.tsx";
import { toastStore } from "../../lib/guard/useToast.ts";
import { refreshSources } from "../../lib/guard/refreshStatus.ts";

installDom();
let react: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let act: Act;
before(async () => {
  ({ react, createRoot, act } = await loadReact());
});
afterEach(() => {
  toastStore.clear();
  for (const id of ["status", "telemetry", "fleet"] as const) refreshSources.retire(id);
  localStorage.clear();
});

async function mount(element: ReactElement) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  return {
    container,
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

test("error toasts without diagnostics show actionable guidance and preserve their message", async () => {
  toastStore.dispatch({
    kind: "error",
    title: "Refresh failed",
    detail: "RPC TIMEOUT after submission",
  });
  const view = await mount(react.createElement(ToastContainer));
  try {
    assert.match(view.container.textContent ?? "", /RPC TIMEOUT after submission/);
    const guidance = view.container.querySelector<HTMLElement>(".recovery-guidance");
    assert.equal(guidance?.dataset.category, "network_unavailable");
    assert.equal(
      guidance?.dataset.retry,
      "write-ambiguous",
      "missing context must never promise a safe write retry",
    );
    assert.ok(guidance?.querySelector("a[href]"));
    assert.equal(view.container.querySelector('[role="alert"]') !== null, true);
  } finally {
    await view.unmount();
  }
});

test("read errors retain read retry advice and accessible expandable diagnostics", async () => {
  toastStore.dispatch({
    kind: "error",
    title: "Read failed",
    error: { message: "RPC TIMEOUT", context: "read", status: 503 },
  });
  const view = await mount(react.createElement(ToastContainer));
  try {
    assert.equal(
      view.container.querySelector<HTMLElement>(".recovery-guidance")?.dataset.retry,
      "read-safe",
    );
    const toggle = view.container.querySelector<HTMLButtonElement>(".toast-details-toggle")!;
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    await act(async () => toggle.click());
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    const body = document.getElementById(toggle.getAttribute("aria-controls")!);
    assert.ok(body);
    assert.match(body.textContent ?? "", /RPC TIMEOUT/);
    assert.match(body.textContent ?? "", /status: 503/);
    await act(async () =>
      view.container.querySelector<HTMLButtonElement>(".toast-dismiss")!.click(),
    );
    assert.equal(view.container.querySelector('[role="alert"]'), null);
  } finally {
    await view.unmount();
  }
});

test("unknown toast failures keep their detail without invented recovery advice", async () => {
  toastStore.dispatch({
    kind: "error",
    title: "Operation failed",
    detail: "Widget returned an unrecognized result",
  });
  const view = await mount(react.createElement(ToastContainer));
  try {
    assert.match(view.container.textContent ?? "", /Widget returned an unrecognized result/);
    assert.equal(view.container.querySelector(".recovery-guidance"), null);
  } finally {
    await view.unmount();
  }
});

test("refresh placeholder yields to a real panel in the same reserved slot without a live announcement", async () => {
  const view = await mount(react.createElement(HeaderRefreshStatus));
  try {
    const slot = view.container.querySelector(".refresh-strip")!;
    const initial = renderToStaticMarkup(react.createElement(HeaderRefreshStatus));
    assert.match(initial, /Loading panel status/);
    assert.match(initial, /aria-hidden="true"/);
    assert.match(slot.textContent ?? "", /No active panel polling/);
    assert.equal(
      slot.querySelector(".skeleton"),
      null,
      "a settled empty source list must not look busy",
    );
    assert.equal(slot.querySelector('[aria-live], [role="status"]'), null);
    await act(async () =>
      refreshSources.publish({
        id: "status",
        intervalMs: 5000,
        watching: true,
        polling: true,
        lastSuccessAt: null,
        lastAttemptAt: null,
        lastFailureAt: null,
        error: null,
        deliveredInLastRound: 0,
        paused: false,
      }),
    );
    assert.equal(view.container.querySelector(".refresh-strip"), slot);
    assert.equal(slot.querySelector(".refresh-placeholder"), null);
    assert.ok(slot.querySelector(".refresh-row"));
  } finally {
    await view.unmount();
  }
});

test("narrow panel classes preserve keyboard reordering, collapse and long headings", async () => {
  const originalFrame = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  const frames: FrameRequestCallback[] = [];
  globalThis.requestAnimationFrame = (callback) => {
    frames.push(callback);
    return frames.length;
  };
  globalThis.cancelAnimationFrame = () => {};
  const title = "Long panel heading ".repeat(10);
  const view = await mount(
    react.createElement(DashboardGrid, {
      panels: [
        { id: "status", title, content: react.createElement("p", null, "Status contents") },
        {
          id: "telemetry",
          title: "Telemetry",
          content: react.createElement("p", null, "Telemetry contents"),
        },
      ],
    }),
  );
  try {
    assert.ok(
      view.container.querySelector(".dashboard-grid"),
      "responsive sizing also applies before preferences load",
    );
    await act(async () => {
      for (const frame of frames.splice(0)) frame(0);
    });
    assert.ok(view.container.querySelector(".dashboard-panel-heading"));
    assert.ok(view.container.querySelector(".dashboard-panel-controls"));
    assert.ok(view.container.querySelector(".dashboard-panel-body"));
    assert.equal(view.container.querySelector("h2")?.textContent, title);
    const move = view.container.querySelector<HTMLButtonElement>(
      '[aria-label="Move Telemetry earlier"]',
    )!;
    assert.equal(move.disabled, false);
    await act(async () => move.click());
    const first = view.container.querySelector("section")!;
    assert.equal(first.getAttribute("aria-labelledby"), "panel-title-telemetry");
    const collapse = [...first.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent === "Collapse",
    )!;
    await act(async () => collapse.click());
    assert.equal(
      first.querySelector('[aria-controls="panel-body-telemetry"]')?.getAttribute("aria-expanded"),
      "false",
    );
    assert.equal(first.querySelector("#panel-body-telemetry"), null);
    const css = readFileSync("app/globals.css", "utf8");
    assert.match(
      css,
      /@media \(max-width: 640px\)[\s\S]*\.dashboard-panel-controls button\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px/,
    );
    assert.match(css, /\.dashboard-panel-body pre\s*\{[^}]*overflow-x:\s*auto/);
    assert.match(css, /\.dashboard-layout-select\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%/);
  } finally {
    await view.unmount();
    globalThis.requestAnimationFrame = originalFrame;
    globalThis.cancelAnimationFrame = originalCancel;
  }
});
