import * as fs from "fs";
import * as path from "path";
import { extractSelectorFromTs } from "./component_selector";
import { gitTopLevel } from "./git/local";

export type IoKind = "input" | "output";

export interface IoMember {
  kind: IoKind;
  /** Name used in templates / find / remove (alias if present). */
  publicName: string;
  /** TypeScript member name. */
  propertyName: string;
  isSetter: boolean;
  /** Inclusive start offset of decorator in source. */
  start: number;
  /** Exclusive end offset of the member declaration in source. */
  end: number;
  /** True when publicName could not be parsed automatically. */
  needsNamePrompt?: boolean;
  rawSnippet?: string;
}

export interface ParsedComponentFile {
  filePath: string;
  source: string;
  repoName: string;
  repoRoot: string;
  className: string;
  selector: string | null;
  members: IoMember[];
}

const DEFAULT_SKIP = new Set([
  ".git",
  ".angular",
  "node_modules",
  "dist",
  "coverage",
  "tmp",
  "out-tsc",
  ".idea",
  ".vscode",
  "__pycache__",
]);

function walkTsFiles(root: string, skipDirs: Set<string>, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) {
        continue;
      }
      walkTsFiles(full, skipDirs, out);
      continue;
    }
    if (
      entry.isFile() &&
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".d.ts") &&
      !entry.name.endsWith(".spec.ts")
    ) {
      out.push(full);
    }
  }
}

export function listTsFilesUnderRoots(
  roots: string[],
  skipDirs: Set<string> = DEFAULT_SKIP
): string[] {
  const files: string[] = [];
  for (const root of roots) {
    const abs = path.resolve(root);
    if (!fs.existsSync(abs)) {
      continue;
    }
    const stat = fs.statSync(abs);
    if (stat.isFile() && abs.endsWith(".ts")) {
      files.push(abs);
      continue;
    }
    if (stat.isDirectory()) {
      walkTsFiles(abs, skipDirs, files);
    }
  }
  return [...new Set(files)].sort((a, b) =>
    a.toLowerCase().localeCompare(b.toLowerCase())
  );
}

export function hasAngularComponent(source: string): boolean {
  return /@Component\s*\(/.test(source);
}

export function extractClassName(source: string): string {
  const match = source.match(
    /export\s+(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/
  );
  if (match) {
    return match[1];
  }
  const anyClass = source.match(/class\s+([A-Za-z_$][\w$]*)/);
  return anyClass ? anyClass[1] : path.basename(source, ".ts");
}

/**
 * Resolve @Component selector. Returns null when it cannot be determined
 * (caller should prompt).
 */
export function resolveComponentSelector(source: string): string | null {
  const extracted = extractSelectorFromTs(source);
  if (!extracted) {
    return null;
  }
  // Multiple selectors — ask user (do not auto-pick).
  if (extracted.includes(",")) {
    return null;
  }
  return extracted;
}

function skipTrivia(source: string, index: number): number {
  let i = index;
  while (i < source.length) {
    if (/\s/.test(source[i])) {
      i += 1;
      continue;
    }
    if (source.startsWith("//", i)) {
      const nl = source.indexOf("\n", i);
      i = nl < 0 ? source.length : nl + 1;
      continue;
    }
    if (source.startsWith("/*", i)) {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? source.length : end + 2;
      continue;
    }
    break;
  }
  return i;
}

function matchBalanced(
  source: string,
  openIndex: number,
  openCh: string,
  closeCh: string
): number {
  let depth = 0;
  let inQuote: string | null = null;
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i];
    if (inQuote) {
      if (ch === "\\" && i + 1 < source.length) {
        i += 1;
        continue;
      }
      if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inQuote = ch;
      continue;
    }
    if (ch === openCh) {
      depth += 1;
    } else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function endOfStatementOrBlock(source: string, start: number): number {
  let i = skipTrivia(source, start);
  // Optional parameter list for setters: set foo(...)
  if (source[i] === "(") {
    const close = matchBalanced(source, i, "(", ")");
    if (close < 0) {
      return start;
    }
    i = skipTrivia(source, close + 1);
  }
  if (source[i] === "{") {
    const close = matchBalanced(source, i, "{", "}");
    return close < 0 ? source.length : close + 1;
  }
  // Property / field until ; or newline before next decorator/member
  const semi = source.indexOf(";", i);
  if (semi >= 0) {
    return semi + 1;
  }
  const nl = source.indexOf("\n", i);
  return nl < 0 ? source.length : nl;
}

function parseAliasAndRest(
  afterDecorator: string
): { alias: string | null; rest: string } | null {
  const trimmed = afterDecorator.trimStart();
  // @Input() or @Output()
  if (trimmed.startsWith("()")) {
    return { alias: null, rest: trimmed.slice(2) };
  }
  // @Input('alias') or @Input("alias")
  const aliasMatch = trimmed.match(/^\(\s*(['"`])([^'"`]*)\1\s*\)/);
  if (aliasMatch) {
    return { alias: aliasMatch[2], rest: trimmed.slice(aliasMatch[0].length) };
  }
  // @Input({ ... }) — alias unknown; rest continues after closing paren
  if (trimmed.startsWith("(")) {
    const close = matchBalanced(trimmed, 0, "(", ")");
    if (close < 0) {
      return null;
    }
    return { alias: null, rest: trimmed.slice(close + 1) };
  }
  return null;
}

/**
 * Parse decorator @Input / @Output members. Members that cannot be named
 * get needsNamePrompt=true with a best-effort span.
 */
export function parseIoMembers(source: string): IoMember[] {
  const members: IoMember[] = [];
  const re = /@(Input|Output)\b/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const kind: IoKind = match[1] === "Input" ? "input" : "output";
    const decorStart = match.index;
    const afterAt = source.slice(decorStart + match[0].length);
    const parsed = parseAliasAndRest(afterAt);
    if (!parsed) {
      continue;
    }
    // Detect object-form @Input({...}) which we cannot auto-name.
    const rawAfter = afterAt.trimStart();
    const objectForm =
      rawAfter.startsWith("(") &&
      !rawAfter.startsWith("()") &&
      !/^\(\s*['"`]/.test(rawAfter);

    let cursor = skipTrivia(
      source,
      decorStart + match[0].length + (afterAt.length - parsed.rest.length)
    );
    // Skip access modifiers / readonly / abstract / declare / override
    while (true) {
      const mod = source.slice(cursor).match(
        /^(?:public|private|protected|readonly|abstract|declare|override)\b/
      );
      if (!mod) {
        break;
      }
      cursor = skipTrivia(source, cursor + mod[0].length);
    }

    const setter = source.slice(cursor).match(/^set\b/);
    let isSetter = false;
    if (setter) {
      isSetter = true;
      cursor = skipTrivia(source, cursor + setter[0].length);
    }

    const nameMatch = source.slice(cursor).match(/^([A-Za-z_$][\w$]*)/);
    let propertyName = "";
    let publicName = "";
    let needsNamePrompt = false;

    if (!nameMatch || objectForm) {
      needsNamePrompt = true;
      propertyName = nameMatch ? nameMatch[1] : "";
      publicName = parsed.alias || propertyName;
      if (!publicName) {
        needsNamePrompt = true;
      }
    } else {
      propertyName = nameMatch[1];
      publicName = parsed.alias || propertyName;
    }

    const nameEnd = nameMatch
      ? cursor + nameMatch[0].length
      : cursor;
    const end = endOfStatementOrBlock(source, nameEnd);
    const start = decorStart;
    // Include leading newline/indent for cleaner deletion when possible
    let adjStart = start;
    const lineStart = source.lastIndexOf("\n", start - 1) + 1;
    if (source.slice(lineStart, start).trim() === "") {
      adjStart = lineStart;
    }

    members.push({
      kind,
      publicName: publicName || "",
      propertyName: propertyName || "",
      isSetter,
      start: adjStart,
      end,
      needsNamePrompt: needsNamePrompt || !publicName,
      rawSnippet: source.slice(adjStart, end).trim(),
    });
  }
  return members;
}

export function repoInfoForFile(
  filePath: string,
  roots: string[]
): { repoName: string; repoRoot: string } {
  const abs = path.resolve(filePath);
  const gitRoot = gitTopLevel(path.dirname(abs));
  if (gitRoot) {
    return { repoName: path.basename(gitRoot), repoRoot: gitRoot };
  }
  for (const root of roots) {
    const resolved = path.resolve(root);
    const rel = path.relative(resolved, abs);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      const parts = rel.split(/[/\\]/).filter(Boolean);
      if (parts.length) {
        return {
          repoName: parts[0],
          repoRoot: path.join(resolved, parts[0]),
        };
      }
      return { repoName: path.basename(resolved), repoRoot: resolved };
    }
  }
  return {
    repoName: path.basename(path.dirname(abs)),
    repoRoot: path.dirname(abs),
  };
}

export function parseComponentFile(
  filePath: string,
  roots: string[]
): ParsedComponentFile | null {
  let source: string;
  try {
    source = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  if (!hasAngularComponent(source)) {
    return null;
  }
  const { repoName, repoRoot } = repoInfoForFile(filePath, roots);
  return {
    filePath: path.resolve(filePath),
    source,
    repoName,
    repoRoot,
    className: extractClassName(source),
    selector: resolveComponentSelector(source),
    members: parseIoMembers(source),
  };
}

export type ThisUsageKind =
  | "assignment-stmt"
  | "call-stmt"
  | "member-access"
  | "complex";

export interface ThisPropertyUsage {
  start: number;
  end: number;
  /** Inclusive statement span when classified as a deletable statement. */
  stmtStart?: number;
  stmtEnd?: number;
  kind: ThisUsageKind;
  line: number;
  snippet: string;
}

function lineNumberAt(source: string, index: number): number {
  return (source.slice(0, index).match(/\n/g) || []).length + 1;
}

function isInStringOrComment(source: string, index: number): boolean {
  let i = 0;
  while (i < index) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      const nl = source.indexOf("\n", i + 2);
      if (nl < 0 || nl >= index) {
        return true;
      }
      i = nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end < 0 || end + 2 > index) {
        return true;
      }
      i = end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (quote === "`" && source[i] === "$" && source[i + 1] === "{") {
          // Skip template expression roughly until matching }
          i += 2;
          let depth = 1;
          while (i < source.length && depth > 0) {
            if (source[i] === "{") {
              depth += 1;
            } else if (source[i] === "}") {
              depth -= 1;
            } else if (source[i] === "\\" ) {
              i += 1;
            }
            i += 1;
          }
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      if (i > index) {
        return true;
      }
      continue;
    }
    i += 1;
  }
  return false;
}

function statementBounds(
  source: string,
  matchStart: number
): { stmtStart: number; stmtEnd: number } {
  let stmtStart = source.lastIndexOf("\n", matchStart - 1) + 1;
  // Expand left past whitespace-only prefix already handled; keep indent
  let stmtEnd = matchStart;
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  while (stmtEnd < source.length) {
    const ch = source[stmtEnd];
    if (ch === "(") {
      depthParen += 1;
    } else if (ch === ")") {
      depthParen = Math.max(0, depthParen - 1);
    } else if (ch === "{") {
      depthBrace += 1;
    } else if (ch === "}") {
      if (depthBrace === 0 && depthParen === 0 && depthBracket === 0) {
        break;
      }
      depthBrace = Math.max(0, depthBrace - 1);
    } else if (ch === "[") {
      depthBracket += 1;
    } else if (ch === "]") {
      depthBracket = Math.max(0, depthBracket - 1);
    } else if (
      ch === ";" &&
      depthParen === 0 &&
      depthBrace === 0 &&
      depthBracket === 0
    ) {
      stmtEnd += 1;
      if (source[stmtEnd] === "\r") {
        stmtEnd += 1;
      }
      if (source[stmtEnd] === "\n") {
        stmtEnd += 1;
      }
      return { stmtStart, stmtEnd };
    } else if (
      ch === "\n" &&
      depthParen === 0 &&
      depthBrace === 0 &&
      depthBracket === 0
    ) {
      // ASI: end of line statement without semicolon
      stmtEnd += 1;
      return { stmtStart, stmtEnd };
    }
    stmtEnd += 1;
  }
  return { stmtStart, stmtEnd };
}

function classifyThisUsage(
  source: string,
  matchStart: number,
  propertyName: string
): ThisUsageKind {
  const { stmtStart, stmtEnd } = statementBounds(source, matchStart);
  const stmt = source.slice(stmtStart, stmtEnd).trim();
  const escaped = propertyName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // this.prop = ...;
  if (new RegExp(`^this\\.${escaped}\\s*=`).test(stmt)) {
    return "assignment-stmt";
  }
  // this.prop.emit(...); or this.prop.something(...);
  if (
    new RegExp(`^this\\.${escaped}(?:\\?\\.|!)?\\.[\\w$]+\\s*\\(`).test(stmt)
  ) {
    return "call-stmt";
  }
  // Pure this.prop; / void this.prop;
  if (new RegExp(`^(?:void\\s+)?this\\.${escaped}\\s*;?$`).test(stmt)) {
    return "member-access";
  }
  return "complex";
}

/**
 * Find `this.propertyName` usages outside strings/comments.
 */
export function findThisPropertyUsages(
  source: string,
  propertyName: string
): ThisPropertyUsage[] {
  if (!propertyName) {
    return [];
  }
  const escaped = propertyName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\bthis\\.${escaped}\\b`, "g");
  const out: ThisPropertyUsage[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (isInStringOrComment(source, start)) {
      continue;
    }
    const kind = classifyThisUsage(source, start, propertyName);
    const bounds = statementBounds(source, start);
    const snippet = source.slice(bounds.stmtStart, bounds.stmtEnd).trim();
    out.push({
      start,
      end,
      stmtStart: bounds.stmtStart,
      stmtEnd: bounds.stmtEnd,
      kind,
      line: lineNumberAt(source, start),
      snippet: snippet.length > 120 ? snippet.slice(0, 117) + "..." : snippet,
    });
  }
  return out;
}

function rewriteThisPropertyReferences(
  source: string,
  oldName: string,
  newName: string
): { source: string; count: number } {
  if (!oldName || oldName === newName) {
    return { source, count: 0 };
  }
  const escaped = oldName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\bthis\\.${escaped}\\b`, "g");
  let count = 0;
  const next = source.replace(re, (matched, offset: number) => {
    if (isInStringOrComment(source, offset)) {
      return matched;
    }
    count += 1;
    return `this.${newName}`;
  });
  return { source: next, count };
}

function removeSafeThisUsages(
  source: string,
  propertyName: string
): { source: string; removed: number; warnings: string[] } {
  const usages = findThisPropertyUsages(source, propertyName);
  const warnings: string[] = [];
  const deletable = usages.filter(
    (u) =>
      u.kind === "assignment-stmt" ||
      u.kind === "call-stmt" ||
      u.kind === "member-access"
  );
  for (const u of usages) {
    if (u.kind === "complex") {
      warnings.push(
        `Line ${u.line}: left complex usage of this.${propertyName}: ${u.snippet}`
      );
    }
  }
  // Delete from end to start so offsets stay valid
  const sorted = [...deletable].sort(
    (a, b) => (b.stmtStart ?? b.start) - (a.stmtStart ?? a.start)
  );
  let next = source;
  let removed = 0;
  for (const u of sorted) {
    if (u.stmtStart == null || u.stmtEnd == null) {
      continue;
    }
    next = next.slice(0, u.stmtStart) + next.slice(u.stmtEnd);
    removed += 1;
  }
  next = next.replace(/\n{3,}/g, "\n\n");
  return { source: next, removed, warnings };
}

export interface IoMemberEditResult {
  source: string;
  warnings: string[];
  /** True when the declaration itself was changed. */
  declarationChanged: boolean;
  usagesChanged: number;
}

/**
 * Remove one @Input/@Output member from component source by public API name
 * and kind, then best-effort delete safe `this.prop` statements.
 */
export function removeIoMemberFromSource(
  source: string,
  kind: IoKind,
  publicName: string,
  propertyName?: string
): IoMemberEditResult | { error: string } {
  const members = parseIoMembers(source).filter((m) => m.kind === kind);
  const matches = members.filter(
    (m) =>
      m.publicName === publicName ||
      (propertyName && m.propertyName === propertyName)
  );
  if (!matches.length) {
    return {
      error: `Could not find @${kind === "input" ? "Input" : "Output"} '${publicName}' in TypeScript source`,
    };
  }
  const exact = matches.filter((m) => m.publicName === publicName);
  const target = (exact.length ? exact : matches)[0];
  let next = source.slice(0, target.start) + source.slice(target.end);
  next = next.replace(/\n{3,}/g, "\n\n");

  const prop = target.propertyName || propertyName || publicName;
  const cleaned = removeSafeThisUsages(next, prop);
  const warnings = [...cleaned.warnings];
  if (prop.startsWith("_")) {
    // already backing
  } else {
    const backing = `_${prop}`;
    if (
      new RegExp(`\\b${backing.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(
        cleaned.source
      )
    ) {
      warnings.push(
        `Possible backing field '${backing}' left in file — review manually`
      );
    }
  }
  return {
    source: cleaned.source,
    warnings,
    declarationChanged: true,
    usagesChanged: cleaned.removed,
  };
}

export function applyIoMemberRemoval(
  filePath: string,
  kind: IoKind,
  publicName: string,
  propertyName?: string
):
  | { ok: true; before: string; after: string; warnings: string[] }
  | { ok: false; error: string } {
  let source: string;
  try {
    source = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    return { ok: false, error: String(err) };
  }
  const result = removeIoMemberFromSource(
    source,
    kind,
    publicName,
    propertyName
  );
  if ("error" in result) {
    return { ok: false, error: result.error };
  }
  try {
    fs.writeFileSync(filePath, result.source, "utf8");
    return {
      ok: true,
      before: source,
      after: result.source,
      warnings: result.warnings,
    };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

export interface IoRenameTarget {
  kind: IoKind;
  /** Current public API name (alias or property). */
  publicName: string;
  /** Current TypeScript property name. */
  propertyName: string;
  /** New public API name for templates. */
  newPublicName: string;
  /**
   * New TS property name. When omitted, uses newPublicName if property
   * previously matched publicName; otherwise keeps propertyName.
   */
  newPropertyName?: string;
}

/**
 * Rename @Input/@Output public API (alias) and/or property in component source.
 * Option C: HTML uses newPublicName; alias updated; property renamed when needed.
 * Same-file `this.oldProp` references are rewritten when the TS property changes.
 */
export function renameIoMemberInSource(
  source: string,
  target: IoRenameTarget
): IoMemberEditResult | { error: string } {
  const members = parseIoMembers(source).filter((m) => m.kind === target.kind);
  const matches = members.filter(
    (m) =>
      m.publicName === target.publicName ||
      m.propertyName === target.propertyName
  );
  if (!matches.length) {
    return {
      error: `Could not find @${target.kind === "input" ? "Input" : "Output"} '${target.publicName}' in TypeScript source`,
    };
  }
  const exact = matches.filter((m) => m.publicName === target.publicName);
  const member = (exact.length ? exact : matches)[0];
  const newProp =
    target.newPropertyName ??
    (member.propertyName === member.publicName
      ? target.newPublicName
      : member.propertyName);

  let chunk = source.slice(member.start, member.end);
  const decor = target.kind === "input" ? "Input" : "Output";

  // Normalize decorator to @Input('newPublic') or bare @Input() when names align
  const decorRe = new RegExp(`@${decor}\\s*(?:\\([^)]*\\))?`);
  if (newProp === target.newPublicName) {
    chunk = chunk.replace(decorRe, `@${decor}()`);
  } else {
    chunk = chunk.replace(
      decorRe,
      `@${decor}('${target.newPublicName}')`
    );
  }

  // Rename property / setter name (first identifier after decorator / set)
  const propRe = new RegExp(
    `(\\b(?:set\\s+)?)(${member.propertyName.replace(
      /[.*+?^${}()|[\]\\]/g,
      "\\$&"
    )})\\b`
  );
  let replacedProp = false;
  chunk = chunk.replace(propRe, (_m, prefix: string, _name: string) => {
    replacedProp = true;
    return `${prefix}${newProp}`;
  });
  if (!replacedProp && member.propertyName !== newProp) {
    return {
      error: `Could not rename TypeScript property '${member.propertyName}' to '${newProp}'`,
    };
  }

  let next = source.slice(0, member.start) + chunk + source.slice(member.end);
  let usagesChanged = 0;
  if (member.propertyName !== newProp) {
    const rewritten = rewriteThisPropertyReferences(
      next,
      member.propertyName,
      newProp
    );
    next = rewritten.source;
    usagesChanged = rewritten.count;
  }

  return {
    source: next,
    warnings: [],
    declarationChanged: true,
    usagesChanged,
  };
}

export function applyIoMemberRename(
  filePath: string,
  target: IoRenameTarget
):
  | { ok: true; before: string; after: string; warnings: string[] }
  | { ok: false; error: string } {
  let source: string;
  try {
    source = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    return { ok: false, error: String(err) };
  }
  const result = renameIoMemberInSource(source, target);
  if ("error" in result) {
    return { ok: false, error: result.error };
  }
  try {
    fs.writeFileSync(filePath, result.source, "utf8");
    return {
      ok: true,
      before: source,
      after: result.source,
      warnings: result.warnings,
    };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

/** Find @Component files under roots whose selector matches (case-insensitive). */
export function findComponentsBySelector(
  roots: string[],
  selector: string,
  skipDirNames: Set<string> = DEFAULT_SKIP
): ParsedComponentFile[] {
  const wanted = selector.replace(/^<|>$/g, "").trim().toLowerCase();
  if (!wanted) {
    return [];
  }
  const files = listTsFilesUnderRoots(roots, skipDirNames);
  const out: ParsedComponentFile[] = [];
  for (const file of files) {
    const parsed = parseComponentFile(file, roots);
    if (!parsed?.selector) {
      continue;
    }
    if (parsed.selector.replace(/^<|>$/g, "").trim().toLowerCase() === wanted) {
      out.push(parsed);
    }
  }
  return out;
}

/** True if another member already uses this public or property name. */
export function hasIoNameCollision(
  members: IoMember[],
  candidate: string,
  except?: { publicName: string; propertyName: string }
): boolean {
  for (const m of members) {
    if (
      except &&
      m.publicName === except.publicName &&
      m.propertyName === except.propertyName
    ) {
      continue;
    }
    if (m.publicName === candidate || m.propertyName === candidate) {
      return true;
    }
  }
  return false;
}
