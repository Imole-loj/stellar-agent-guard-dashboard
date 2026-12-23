# Accessibility Expectations

This guide states what accessibility means for this console and what a contribution must preserve.
It matches the code and tests in this checkout. When you add or change a control, check it against
this page and update the page in the same change if the expectation itself changes.

**Related:** [Keyboard & Screen-Reader Guide](./keyboard-and-screen-reader.md) ·
[Contributing Widgets and Panels](./contributing-widgets.md) ·
[Adding a Dashboard Read Panel](./adding-a-read-panel.md)

## Standard and automated checks

- **Target:** WCAG 2.1 AA for every screen, panel, dialog and table.
- **Automated audit:** [`tests/unit/a11yAudit.test.ts`](../../tests/unit/a11yAudit.test.ts) runs
  axe-core against the primary panels (status, panic, deploy, policy form, setup, telemetry feed,
  telemetry chart, transaction history and transaction progress) and fails on a violation.
- **Lighthouse budget:** [`lighthouserc.json`](../../lighthouserc.json) sets the accessibility
  category minimum score to `0.95`.
- **Layout and landmarks:** [`tests/e2e/routeLandmarks.spec.ts`](../../tests/e2e/routeLandmarks.spec.ts)
  checks route landmarks and [`tests/e2e/responsive.spec.ts`](../../tests/e2e/responsive.spec.ts)
  checks the responsive layouts.
- Passing the automated checks is the minimum, not the whole review. A new interactive control also
  needs a keyboard path and a clear accessible name.

## Semantic controls and names

- Use native buttons (`<button type="button">`), links (`<a>` / Next `Link`) and form controls.
  Do not attach click handlers to bare `<div>` or `<span>` elements.
- Every form control has an associated label or an explicit `aria-label`. Invalid fields carry
  `aria-invalid` and point at their error text with `aria-describedby`.
- Keep the heading hierarchy: `<h2>` for panel titles, `<h3>` for subsections.
- The current tab in the primary navigation is exposed with `aria-current="page"`.
- Tables use real column headers (`<th scope="col">`). Below 720px wide, the fleet, telemetry and
  history tables stack each row into a card; the header row stays in the accessibility tree and
  each cell labels its value with `data-label`.

## Keyboard and focus

- All interactive elements use the global `:focus-visible` rule in
  [`app/globals.css`](../../app/globals.css). Do not remove the outline without a focus indicator
  of equal or higher contrast.
- No single-letter shortcuts are bound without a modifier, so screen-reader browse keys are never
  intercepted. Modifier shortcuts (undo/redo in the policy form) are scoped to the control that
  owns them.
- The full list of keys that work today is kept in
  [Keyboard & Screen-Reader Guide](./keyboard-and-screen-reader.md) and checked by
  [`tests/unit/keyboardGuide.test.ts`](../../tests/unit/keyboardGuide.test.ts).
- Dialogs use the shared focus contract in
  [`lib/guard/useModalFocus.ts`](../../lib/guard/useModalFocus.ts): focus moves into the dialog on
  open, Tab and Shift+Tab stay inside it, Escape closes the top dialog, and focus returns to the
  control that opened it. Stacked dialogs are covered by
  [`tests/unit/nestedDialogFocus.test.ts`](../../tests/unit/nestedDialogFocus.test.ts).
- At 200% browser zoom the console reflows to a single-column shell without horizontal clipping
  ([`tests/unit/zoomContract.test.ts`](../../tests/unit/zoomContract.test.ts)).

## Announcements and status regions

- Mounted once in the root layout, [`components/AriaAnnouncer.tsx`](../../components/AriaAnnouncer.tsx)
  provides one polite live region for routine results and one assertive live region for critical
  alerts. Announce through [`lib/guard/useAnnounce.ts`](../../lib/guard/useAnnounce.ts), never by
  creating ad-hoc live regions in a panel.
- Use `"polite"` for routine status changes and reserve `"assertive"` for critical outcomes such as
  a refused emergency freeze.
- Wallet-authorized writes report progress through
  [`components/TxProgressStatus.tsx`](../../components/TxProgressStatus.tsx) (fed by
  [`lib/guard/txProgress.ts`](../../lib/guard/txProgress.ts)) rather than calling `announce()` for
  each stage. Each stage is spoken once and every run ends with an outcome.
- Loading placeholders (`Skeleton`, `ReadSkeleton`) are hidden from screen readers
  (`aria-hidden="true"`); the surrounding region carries `aria-busy="true"` while its first read is
  pending.
- A failed read is announced as an error (`role="alert"`) through `ErrorBlock` / `Read`, never
  replaced with an empty state or a zero.

## Colour, contrast, motion and reflow

- State is never communicated by colour alone. Every colour token is paired with a word
  (`allowed`, `blocked`, `FROZEN`, `PAUSED`, `expired`).
- The dark, light and high-contrast themes come from the shared tokens in `app/globals.css`.
  `@media (prefers-contrast: more)` strengthens borders and text contrast.
- `@media (prefers-reduced-motion: reduce)` removes or shortens non-essential animation and
  transitions. Do not add an animation that ignores it.
- Content must remain readable at 200% zoom and in the stacked phone layout (below 720px), with no
  clipped controls.

## Empty states

Use the shared `EmptyState` component from [`components/bits.tsx`](../../components/bits.tsx) for
every data surface instead of writing a new paragraph. It gives each surface the same structure and
the same accessible wording:

| Prop        | Purpose                                                                               |
| ----------- | ------------------------------------------------------------------------------------- |
| `title`     | What is empty or did not match (required, rendered as the heading).                   |
| `hint`      | Why it is empty and what will make content appear (required).                         |
| `details`   | Optional longer explanation or documentation link.                                    |
| `action`    | Optional recovery control (clear filters, register a guard, open the configure page). |
| `className` | Optional extra class; `fleet-empty` is kept for the fleet table's existing styling.   |
| `testId`    | Optional `data-testid` for tests.                                                     |

Rules:

- An empty state is for a successful read that genuinely has nothing to show. A failed or pending
  read renders its error or skeleton instead (see [No Mock State](../concepts/no-mock-state.md)).
- State why the list is empty: no events from this guard yet, no events match the current filter, no
  transactions submitted from this console yet, no guards registered in this browser.
- Give the operator a recovery path when one exists: clear the filter, register a guard, or start
  watching the feed.
- The shared component is used by the fleet table, telemetry feed, telemetry chart and transaction
  history, and is covered by
  [`tests/unit/emptyState.test.ts`](../../tests/unit/emptyState.test.ts).
- The empty state must still make sense in the stacked phone layout and must not rely on colour.

## What to check in a pull request

1. `npm run typecheck`, `npm run lint`, `npm test` and `npm run build` pass.
2. The axe-core audit still passes for any panel you touched; add the panel to the audit if it is
   new.
3. Every new control is reachable and operable by keyboard, has an accessible name, and shows the
   shared focus ring.
4. Any asynchronous result uses `useAnnounce()` or `TxProgressStatus`; no ad-hoc live region is
   created.
5. Empty, loading and error states are distinct and use `EmptyState` / `ErrorBlock` as appropriate.
6. The change holds at 200% zoom and in the phone layout, and respects reduced motion and
   high-contrast mode.
7. If behaviour changed, update [Keyboard & Screen-Reader Guide](./keyboard-and-screen-reader.md)
   and its tests in the same change.
