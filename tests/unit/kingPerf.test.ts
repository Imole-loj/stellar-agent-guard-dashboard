/**
 * Hot-path regressions for the king-daveed performance batch (#768, #767,
 * #766, #764).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, test } from "node:test";
import { installDom, loadReact, type Act } from "./domHarness.ts";
import {
  ADDRESS_BOOK_STORAGE_KEY,
  addressBookLookupStatsForTest,
  lookupLabel,
  resetAddressBookLookupCacheForTest,
  saveContact,
} from "../../lib/guard/addressBook.ts";
import { CsvImportPreview } from "../../components/CsvImportExport.tsx";
import { ConfigureNetworkContext } from "../../components/ConfigureNetworkContext.tsx";
import type { AssetCapImportPreview } from "../../lib/guard/assetCapsCsv.ts";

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

const ACCOUNT = "GDQAPKMAI3WA6H4TDLAWUM6BCQOB22SCQIQWQMLWAHTDRWOVYCXRCVTK";
const OTHER = "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ";

function memoryStorage(): {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  data: Map<string, string>;
} {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

test("lookupLabel caches the parsed book per raw storage value and invalidates on writes (#768)", () => {
  const storage = memoryStorage();
  saveContact({ address: ACCOUNT, label: "Treasury" }, storage);
  resetAddressBookLookupCacheForTest();

  assert.equal(lookupLabel(ACCOUNT, storage), "Treasury");
  assert.deepEqual(addressBookLookupStatsForTest(), { hits: 0, misses: 1 });

  // Unchanged storage: served from the address map, no re-parse.
  assert.equal(lookupLabel(ACCOUNT, storage), "Treasury");
  assert.equal(lookupLabel(OTHER, storage), null);
  assert.deepEqual(addressBookLookupStatsForTest(), { hits: 2, misses: 1 });

  // A normal save changes the stored payload, so the next lookup refreshes.
  saveContact({ address: OTHER, label: "Cold Wallet" }, storage);
  assert.equal(lookupLabel(OTHER, storage), "Cold Wallet");
  assert.deepEqual(addressBookLookupStatsForTest(), { hits: 2, misses: 2 });
  assert.equal(lookupLabel(ACCOUNT, storage), "Treasury");
  assert.deepEqual(addressBookLookupStatsForTest(), { hits: 3, misses: 2 });

  // A direct storage write (another tab / test) is also detected by raw compare.
  const raw = storage.getItem(ADDRESS_BOOK_STORAGE_KEY);
  assert.ok(raw);
  storage.setItem(ADDRESS_BOOK_STORAGE_KEY, raw.replace("Cold Wallet", "Ops Cold Wallet"));
  assert.equal(lookupLabel(OTHER, storage), "Ops Cold Wallet");
  assert.deepEqual(addressBookLookupStatsForTest(), { hits: 3, misses: 3 });

  // Empty lookups and missing storage do not touch the cache.
  assert.equal(lookupLabel("   ", storage), null);
  assert.equal(lookupLabel(ACCOUNT, null), null);
  assert.deepEqual(addressBookLookupStatsForTest(), { hits: 3, misses: 3 });
});

function previewFixture(): AssetCapImportPreview {
  const row = {
    assetContractAddress: "CAAAQ6XS5H4NXQ6M6Q3H4P6M6Q3H4P6M6Q3H4P6M6Q3H4P6M6Q3H4P6M",
    maxCapStroops: "5000000",
    symbol: "USDC",
  };
  return {
    format: "csv",
    accepted: [{ rowNumber: 2, row, change: "added", before: null }],
    rejected: [{ rowNumber: 3, raw: "bad,row", errors: ["Cap must be a whole number."] }],
    duplicateAssets: [
      {
        rowNumber: 4,
        assetContractAddress: row.assetContractAddress,
        firstRowNumber: 2,
      },
    ],
    mergedRows: [row],
    changes: { [row.assetContractAddress]: "added" },
    totals: { accepted: 1, rejected: 1, added: 1, updated: 0, unchanged: 0, duplicates: 1 },
  };
}

test("CsvImportPreview memoises the modal and isolates its row lists (#766)", async () => {
  const memoType = (CsvImportPreview as unknown as { $$typeof?: symbol }).$$typeof;
  assert.equal(memoType, Symbol.for("react.memo"));
  const source = readFileSync("components/CsvImportExport.tsx", "utf8");
  assert.match(source, /const AcceptedRows = memo\(/);
  assert.match(source, /const RejectedRows = memo\(/);
  assert.match(source, /const duplicateSummary = useMemo\(/);
  assert.match(source, /const applyLabel = useMemo\(/);

  const container = document.createElement("div");
  document.body.appendChild(container);
  let root: ReturnType<typeof createRoot> | undefined;
  const preview = previewFixture();
  await act(async () => {
    root = createRoot(container);
    root.render(
      react.createElement(CsvImportPreview, {
        preview,
        onApply: () => {},
        onCancel: () => {},
      }),
    );
  });
  try {
    assert.match(container.textContent ?? "", /Review asset-cap import/);
    assert.match(container.textContent ?? "", /New asset/);
    assert.match(container.textContent ?? "", /Cap must be a whole number/);
    assert.match(container.textContent ?? "", /Duplicate assets are rejected/);
    assert.match(container.textContent ?? "", /Apply 1 accepted row/);
  } finally {
    await act(async () => root?.unmount());
    container.remove();
  }
});

test("ConfigureNetworkContext is memoised and derives values with useMemo (#764)", () => {
  const memoType = (ConfigureNetworkContext as unknown as { $$typeof?: symbol }).$$typeof;
  assert.equal(memoType, Symbol.for("react.memo"));
  const source = readFileSync("components/ConfigureNetworkContext.tsx", "utf8");
  assert.match(source, /const safeRpcUrl = useMemo\(/);
  assert.match(source, /const healthAssessment = useMemo\(/);
  assert.match(source, /const historySamples = useMemo\(/);
  assert.match(source, /const handleProbe = useCallback\(/);
  assert.match(source, /const handleRehearseFailover = useCallback\(/);
  assert.equal((source.match(/rpcHostname\(rpcUrl\)/g) ?? []).length, 1, "hostname parsed once");
});

test("DashboardGrid memoises derived layout data and uses set/map preview lookups (#767)", () => {
  const source = readFileSync("components/DashboardGrid.tsx", "utf8");
  assert.match(source, /const availableIds = useMemo\(/);
  assert.match(source, /const visiblePlacements = useMemo\(/);
  assert.match(source, /const preview = useMemo\(/);
  assert.match(source, /const currentIds = new Set\(/);
  assert.match(source, /const targetCollapsed = new Map<PanelId, boolean>\(/);
  assert.equal(
    (source.match(/layout\.order\.filter\(\(placement\) => byId\.has\(placement\.id\)\)/g) ?? [])
      .length,
    1,
    "the visible placement list is filtered once, in the memo",
  );
});
