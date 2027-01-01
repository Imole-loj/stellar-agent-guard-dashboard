import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { exportRFC4180, neutralizeFormulaCell, parseAddressList } from "../../lib/guard/csv.ts";

const VALID_G = "G" + "A".repeat(55);
const VALID_C = "C" + "A".repeat(55);

describe("parseAddressList", () => {
  it("returns an empty array for empty and whitespace-only input", () => {
    assert.deepEqual(parseAddressList(""), []);
    assert.deepEqual(parseAddressList("   \n\t\r\n  "), []);
  });

  it("parses simple G-addresses and C-contract addresses without optional metadata keys", () => {
    const gResults = parseAddressList(VALID_G);
    assert.deepEqual(gResults, [{ address: VALID_G, row: 1 }]);
    assert.equal("symbol" in gResults[0]!, false);
    assert.equal("description" in gResults[0]!, false);

    const cResults = parseAddressList(VALID_C);
    assert.deepEqual(cResults, [{ address: VALID_C, row: 1 }]);
  });

  it("treats valid G- and C-addresses as distinct entries", () => {
    const results = parseAddressList(`${VALID_G}\n${VALID_C}`);
    assert.equal(results.length, 2);
    assert.equal(results[0]?.error, undefined);
    assert.equal(results[1]?.error, undefined);
  });

  it("parses address,symbol,description CSV format including quoted and padded fields", () => {
    const csv = `  "${VALID_G}" , "XLM" , "Stellar Lumens"  `;
    const results = parseAddressList(csv);
    assert.deepEqual(results, [
      {
        address: VALID_G,
        symbol: "XLM",
        description: "Stellar Lumens",
        row: 1,
      },
    ]);
  });

  it("handles CRLF line endings and preserves 1-based row numbers across blank lines", () => {
    const csv = `\r\n${VALID_G}\r\n   \r\n${VALID_C}\r\n`;
    const results = parseAddressList(csv);
    assert.deepEqual(results, [
      { address: VALID_G, row: 2 },
      { address: VALID_C, row: 4 },
    ]);
  });

  it("deduplicates addresses with row-numbered error feedback and preserves metadata", () => {
    const results = parseAddressList(`${VALID_G},XLM,First\n${VALID_G},USDC,Second`);
    assert.equal(results.length, 2);
    assert.equal(results[0]?.error, undefined);
    assert.deepEqual(results[1], {
      address: VALID_G,
      symbol: "USDC",
      description: "Second",
      row: 2,
      error: `Row 2: duplicate address "${VALID_G}"`,
    });
  });

  it("reports typed row errors for boundary lengths, wrong prefixes, and invalid base32 chars", () => {
    const invalidInputs = [
      "INVALID",
      "G" + "A".repeat(54), // 55 chars (too short)
      "G" + "A".repeat(56), // 57 chars (too long)
      "S" + "A".repeat(55), // wrong prefix
      "g" + "A".repeat(55), // lowercase prefix
      "G" + "A".repeat(54) + "0", // invalid base32
      "G" + "A".repeat(54) + "1", // invalid base32
      "C" + "A".repeat(54) + "8", // invalid base32
      "C" + "A".repeat(54) + "9", // invalid base32
    ];

    for (const bad of invalidInputs) {
      const results = parseAddressList(bad);
      assert.equal(results.length, 1);
      assert.equal(results[0]?.error, `Row 1: invalid Stellar address "${bad}"`);
    }
  });

  it("preserves symbol and description on invalid rows and continues parsing later rows", () => {
    const results = parseAddressList(`BAD_ADDR,TOK,Broken\n${VALID_G}`);
    assert.deepEqual(results, [
      {
        address: "BAD_ADDR",
        symbol: "TOK",
        description: "Broken",
        row: 1,
        error: 'Row 1: invalid Stellar address "BAD_ADDR"',
      },
      {
        address: VALID_G,
        row: 2,
      },
    ]);
  });

  it("is deterministic across repeated calls", () => {
    const csv = `${VALID_G},XLM,One\nBAD\n${VALID_G}`;
    assert.deepEqual(parseAddressList(csv), parseAddressList(csv));
  });
});

describe("exportRFC4180", () => {
  it("handles empty, single, and multiple addresses with CRLF separators", () => {
    assert.equal(exportRFC4180([]), "");
    assert.equal(exportRFC4180([VALID_G]), `"${VALID_G}"`);
    assert.equal(exportRFC4180(["A", "B"]), '"A"\r\n"B"');
  });
});

describe("neutralizeFormulaCell", () => {
  it("escapes cells starting with =, +, -, or @ including leading whitespace", () => {
    assert.equal(neutralizeFormulaCell("=sum(A1)"), "'=sum(A1)");
    assert.equal(neutralizeFormulaCell("+5"), "'+5");
    assert.equal(neutralizeFormulaCell("-3"), "'-3");
    assert.equal(neutralizeFormulaCell("@cell"), "'@cell");
    assert.equal(neutralizeFormulaCell("  =  "), "'  =  ");
    assert.equal(neutralizeFormulaCell("\t+1"), "'\t+1");
    assert.equal(neutralizeFormulaCell(" -2"), "' -2");
    assert.equal(neutralizeFormulaCell(" @ref"), "' @ref");
  });

  it("leaves safe, empty, whitespace-only, already-prefixed, and mid-string symbols unchanged", () => {
    for (const safe of [
      "",
      "   ",
      "\t\n",
      "hello",
      "a=b",
      "foo-bar",
      "x+y",
      "user@example.com",
      "'=sum(A1)",
    ]) {
      assert.equal(neutralizeFormulaCell(safe), safe, `expected ${JSON.stringify(safe)} unchanged`);
    }
  });
});
