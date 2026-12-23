export interface CommandAction {
  id: string;
  name: string;
  description?: string;
  action: () => void;
  category: "Navigation" | "Guard" | "Actions" | "Docs";
}

/** Lowercase and remove whitespace once, so a command list can be matched repeatedly. */
export function normalizeCommandText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, "");
}

/**
 * Subsequence match over already-normalized strings. An empty normalized query
 * does not match, matching fuzzyMatch's behaviour for a query of only spaces.
 */
export function fuzzyMatchNormalized(normalizedQuery: string, normalizedText: string): boolean {
  if (!normalizedQuery) return false;
  let qIdx = 0;
  for (let i = 0; i < normalizedText.length; i++) {
    if (normalizedText[i] === normalizedQuery[qIdx]) {
      qIdx++;
      if (qIdx === normalizedQuery.length) return true;
    }
  }
  return false;
}

export function fuzzyMatch(query: string, text: string): boolean {
  if (!query) return true;
  return fuzzyMatchNormalized(normalizeCommandText(query), normalizeCommandText(text));
}
