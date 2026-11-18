/**
 * Filters for remove-unused / fix-io-names:
 * which defining repos + selectors to audit (HTML search still uses full roots).
 */

/** Parse selector/component lists: comma, space, semicolon, ["a","b"]. */
export function parseFlexibleNameList(
  values: string[] | undefined | null
): string[] {
  if (!values || values.length === 0) {
    return [];
  }
  const names: string[] = [];
  for (const value of values) {
    let text = value.trim();
    if (text.startsWith("[") && text.endsWith("]")) {
      text = text.slice(1, -1);
    }
    for (const part of text.split(/[,;\s]+/)) {
      const cleaned = part
        .trim()
        .replace(/^\[|\]$/g, "")
        .replace(/^['"]|['"]$/g, "")
        .replace(/^<|>$/g, "");
      if (cleaned) {
        names.push(cleaned);
      }
    }
  }
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const name of names) {
    const key = name.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      ordered.push(name);
    }
  }
  return ordered;
}

/** Same as parseFlexibleNameList — repo basenames (exact, case-insensitive). */
export function parseRepositoryList(
  values: string[] | undefined | null
): string[] {
  return parseFlexibleNameList(values);
}

export function parseComponentSelectorList(
  values: string[] | undefined | null
): string[] {
  return parseFlexibleNameList(values);
}

export function normalizeSelectorKey(selector: string): string {
  return selector.replace(/^<|>$/g, "").trim().toLowerCase();
}

/**
 * Resolve requested repo basenames against discovered names.
 * Exact case-insensitive match only. Throws if any request unmatched.
 */
export function resolveRepositoryFilter(
  requested: string[],
  discoveredRepoNames: string[]
): { resolved: string[]; missing: string[] } {
  if (!requested.length) {
    return { resolved: [], missing: [] };
  }
  const byLower = new Map<string, string>();
  for (const name of discoveredRepoNames) {
    byLower.set(name.toLowerCase(), name);
  }
  const resolved: string[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const req of requested) {
    const hit = byLower.get(req.toLowerCase());
    if (!hit) {
      missing.push(req);
      continue;
    }
    if (!seen.has(hit.toLowerCase())) {
      seen.add(hit.toLowerCase());
      resolved.push(hit);
    }
  }
  return { resolved, missing };
}

export function matchesRepositoryFilter(
  repoName: string,
  filter: string[] | undefined | null
): boolean {
  if (!filter || !filter.length) {
    return true;
  }
  const key = repoName.toLowerCase();
  return filter.some((f) => f.toLowerCase() === key);
}

export function matchesComponentFilter(
  selector: string | null | undefined,
  filter: string[] | undefined | null
): boolean {
  if (!filter || !filter.length) {
    return true;
  }
  if (!selector) {
    return false;
  }
  const key = normalizeSelectorKey(selector);
  return filter.some((f) => normalizeSelectorKey(f) === key);
}
