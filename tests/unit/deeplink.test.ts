import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  GUARD_QUERY_PARAM,
  configureHref,
  guardFromSearch,
  resolveGuardFromSearch,
  validateGuardParam,
} from "../../lib/guard/deeplink.ts";

/** Valid synthetic contract addresses (`C` + 55 base32 chars). */
const GUARD_A = "C" + "A".repeat(55);
const GUARD_B = "C" + "B".repeat(55);

describe("GUARD_QUERY_PARAM and configureHref", () => {
  it("exports the expected query parameter name", () => {
    assert.equal(GUARD_QUERY_PARAM, "guard");
  });

  it("builds a /configure deep link for a contract address", () => {
    assert.equal(configureHref(GUARD_A), `/configure?guard=${GUARD_A}`);
  });

  it("URI-encodes reserved characters and handles empty input", () => {
    assert.equal(configureHref("a&b=c+d?e f"), "/configure?guard=a%26b%3Dc%2Bd%3Fe%20f");
    assert.equal(configureHref(""), "/configure?guard=");
  });
});

describe("validateGuardParam", () => {
  it("returns absent for empty, unrelated, bare, or whitespace-only guard parameters", () => {
    for (const search of [
      "",
      "?",
      "?other=value",
      "?guard",
      "?guard=",
      "?guard=%20%20%20",
      "?guard=&guard=%20",
    ]) {
      assert.deepEqual(validateGuardParam(search), { status: "absent" }, `for ${search}`);
    }
  });

  it("returns valid for a well-formed contract address with or without leading ?", () => {
    assert.deepEqual(validateGuardParam(`?guard=${GUARD_A}`), { status: "valid", guard: GUARD_A });
    assert.deepEqual(validateGuardParam(`guard=${GUARD_A}`), { status: "valid", guard: GUARD_A });
    assert.deepEqual(validateGuardParam(`?demo=true&guard=${GUARD_A}&tab=policy`), {
      status: "valid",
      guard: GUARD_A,
    });
  });

  it("trims surrounding whitespace on the guard value", () => {
    assert.deepEqual(validateGuardParam(`?guard=%20${GUARD_A}%20`), {
      status: "valid",
      guard: GUARD_A,
    });
  });

  it("deduplicates identical repeated guard params and ignores empty duplicates", () => {
    assert.deepEqual(validateGuardParam(`?guard=${GUARD_A}&guard=${GUARD_A}`), {
      status: "valid",
      guard: GUARD_A,
    });
    assert.deepEqual(validateGuardParam(`?guard=&guard=${GUARD_A}&guard=%20`), {
      status: "valid",
      guard: GUARD_A,
    });
  });

  it("returns ambiguous when multiple distinct guard values are present", () => {
    assert.deepEqual(validateGuardParam(`?guard=${GUARD_A}&guard=${GUARD_B}`), {
      status: "ambiguous",
      values: [GUARD_A, GUARD_B],
    });
    assert.deepEqual(validateGuardParam(`?guard=${GUARD_A}&guard=${GUARD_B}&guard=${GUARD_A}`), {
      status: "ambiguous",
      values: [GUARD_A, GUARD_B],
    });
    assert.deepEqual(validateGuardParam(`?guard=${GUARD_A}&guard=invalid`), {
      status: "ambiguous",
      values: [GUARD_A, "invalid"],
    });
  });

  it("returns typed malformed errors with specific reasons for boundary and invalid lengths/chars", () => {
    const tooShort = "C" + "A".repeat(54); // 55 chars
    assert.deepEqual(validateGuardParam(`?guard=${tooShort}`), {
      status: "malformed",
      raw: tooShort,
      reason: "contract address too short",
    });

    const tooLong = "C" + "A".repeat(56); // 57 chars
    assert.deepEqual(validateGuardParam(`?guard=${tooLong}`), {
      status: "malformed",
      raw: tooLong,
      reason: "contract address too long",
    });

    const accountPrefix = "G" + "A".repeat(55); // 56 chars, wrong prefix
    assert.deepEqual(validateGuardParam(`?guard=${accountPrefix}`), {
      status: "malformed",
      raw: accountPrefix,
      reason: "contract address must start with 'C'",
    });

    const lowercasePrefix = "c" + "A".repeat(55); // 56 chars, lowercase 'c'
    assert.deepEqual(validateGuardParam(`?guard=${lowercasePrefix}`), {
      status: "malformed",
      raw: lowercasePrefix,
      reason: "contract address must start with 'C'",
    });

    for (const badChar of ["0", "1", "8", "9", "a", "-"]) {
      const invalidBase32 = "C" + "A".repeat(54) + badChar;
      assert.deepEqual(
        validateGuardParam(`?guard=${invalidBase32}`),
        {
          status: "malformed",
          raw: invalidBase32,
          reason: "invalid base32 encoding",
        },
        `expected invalid base32 for char ${JSON.stringify(badChar)}`,
      );
    }
  });

  it("returns conflicting when requested differs from currentGuard, and valid when equal or unset", () => {
    assert.deepEqual(validateGuardParam(`?guard=${GUARD_B}`, GUARD_A), {
      status: "conflicting",
      requested: GUARD_B,
      current: GUARD_A,
    });
    assert.deepEqual(validateGuardParam(`?guard=${GUARD_A}`, GUARD_A), {
      status: "valid",
      guard: GUARD_A,
    });
    assert.deepEqual(validateGuardParam(`?guard=${GUARD_A}`, ""), {
      status: "valid",
      guard: GUARD_A,
    });
    assert.deepEqual(validateGuardParam(`?guard=${GUARD_A}`, undefined), {
      status: "valid",
      guard: GUARD_A,
    });
  });

  it("checks malformation before conflict detection", () => {
    assert.deepEqual(validateGuardParam("?guard=SHORT", GUARD_A), {
      status: "malformed",
      raw: "SHORT",
      reason: "contract address too short",
    });
  });
});

describe("guardFromSearch", () => {
  it("returns the guard address for valid links", () => {
    assert.equal(guardFromSearch(`?guard=${GUARD_A}`), GUARD_A);
    assert.equal(guardFromSearch(`?guard=%20${GUARD_A}%20`), GUARD_A);
    assert.equal(guardFromSearch(`?guard=${GUARD_A}&guard=${GUARD_A}`), GUARD_A);
  });

  it("returns null for absent, malformed, or ambiguous links", () => {
    assert.equal(guardFromSearch(""), null);
    assert.equal(guardFromSearch("?other=1"), null);
    assert.equal(guardFromSearch("?guard=bad"), null);
    assert.equal(guardFromSearch(`?guard=${GUARD_A}&guard=${GUARD_B}`), null);
  });
});

describe("resolveGuardFromSearch", () => {
  const registry = [{ guard: GUARD_A }];

  it("returns null when the parameter is absent, malformed, or ambiguous", () => {
    assert.equal(resolveGuardFromSearch({ search: "", registry, current: GUARD_A }), null);
    assert.equal(
      resolveGuardFromSearch({ search: "?guard=bad", registry, current: GUARD_A }),
      null,
    );
    assert.equal(
      resolveGuardFromSearch({
        search: `?guard=${GUARD_A}&guard=${GUARD_B}`,
        registry,
        current: GUARD_A,
      }),
      null,
    );
  });

  it("returns null when the requested guard is already selected", () => {
    assert.equal(
      resolveGuardFromSearch({ search: `?guard=${GUARD_A}`, registry, current: GUARD_A }),
      null,
    );
    assert.equal(
      resolveGuardFromSearch({ search: `?guard=${GUARD_B}`, registry: [], current: GUARD_B }),
      null,
    );
  });

  it("adopts a known guard without adding it to the registry", () => {
    assert.deepEqual(
      resolveGuardFromSearch({
        search: `?guard=${GUARD_A}`,
        registry,
        current: GUARD_B,
      }),
      { guard: GUARD_A, addToRegistry: false },
    );
  });

  it("adopts an unknown guard and requests adding it to the registry", () => {
    assert.deepEqual(
      resolveGuardFromSearch({
        search: `?guard=${GUARD_B}`,
        registry,
        current: GUARD_A,
      }),
      { guard: GUARD_B, addToRegistry: true },
    );
    assert.deepEqual(
      resolveGuardFromSearch({
        search: `?guard=${GUARD_B}`,
        registry: [],
        current: "",
      }),
      { guard: GUARD_B, addToRegistry: true },
    );
  });
});
