import { spawnSync } from "child_process";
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
  /** True when the decorated member is a `get` accessor. */
  isGetter?: boolean;
  /** Inclusive start offset of the `@Input(...)`/`@Output(...)` text itself. */
  decoratorStart?: number;
  /** Exclusive end offset of the decorator text (after its argument list). */
  decoratorEnd?: number;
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

    const decoratorEnd =
      decorStart + match[0].length + (afterAt.length - parsed.rest.length);

    const setter = source.slice(cursor).match(/^set\s+(?=[A-Za-z_$])/);
    const getter = source.slice(cursor).match(/^get\s+(?=[A-Za-z_$])/);
    let isSetter = false;
    let isGetter = false;
    if (setter) {
      isSetter = true;
      cursor = skipTrivia(source, cursor + setter[0].length);
    } else if (getter) {
      isGetter = true;
      cursor = skipTrivia(source, cursor + getter[0].length);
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
      isGetter,
      decoratorStart: decorStart,
      decoratorEnd,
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

/** 1-based line and column for a character offset. */
export function lineColAt(
  source: string,
  index: number
): { line: number; column: number } {
  const safe = Math.max(0, Math.min(index, source.length));
  const lineStart = source.lastIndexOf("\n", safe - 1) + 1;
  return { line: lineNumberAt(source, safe), column: safe - lineStart + 1 };
}

/** A `this.prop` usage left in place because it was too complex to delete. */
export interface ComplexUsageLocation {
  prop: string;
  line: number;
  column: number;
  snippet: string;
}

/** Locate complex `this.prop` usages in `source` (exact line/column). */
export function findComplexUsageLocations(
  source: string,
  prop: string
): ComplexUsageLocation[] {
  return findThisPropertyUsages(source, prop)
    .filter((u) => u.kind === "complex")
    .map((u) => ({
      prop,
      ...lineColAt(source, u.start),
      snippet: u.snippet,
    }));
}

export function describeComplexUsage(loc: ComplexUsageLocation): string {
  return `left complex usage of this.${loc.prop}: ${loc.snippet}`;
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
): { source: string; removed: number; warnings: string[]; complexCount: number } {
  const usages = findThisPropertyUsages(source, propertyName);
  // Complex usages are reported (with exact positions) against the final
  // source by the caller, so no positional text is produced here.
  const warnings: string[] = [];
  const deletable = usages.filter(
    (u) =>
      u.kind === "assignment-stmt" ||
      u.kind === "call-stmt" ||
      u.kind === "member-access"
  );
  const complexCount = usages.filter((u) => u.kind === "complex").length;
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
  return { source: next, removed, warnings, complexCount };
}

export interface IoMemberEditResult {
  source: string;
  warnings: string[];
  /** True when the declaration itself was changed. */
  declarationChanged: boolean;
  usagesChanged: number;
  /**
   * "full": declaration (and safe this. statements) removed.
   * "decorator-only": getter/setter member kept; only the decorator removed.
   */
  mode?: "full" | "decorator-only";
  /** Informational lines (not problems). */
  notes?: string[];
  /** Count of `this.prop` usages left because they were too complex to delete. */
  complexUsages?: number;
  /** Exact positions (in the returned `source`) of the usages left in place. */
  complexLocations?: ComplexUsageLocation[];
  /** 1-based position of the edited member's decorator in the ORIGINAL source. */
  declLine?: number;
  declColumn?: number;
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True when the member is a getter/setter (or has a get/set pair in source). */
export function isAccessorMember(source: string, member: IoMember): boolean {
  if (member.isSetter || member.isGetter) {
    return true;
  }
  if (!member.propertyName) {
    return false;
  }
  return new RegExp(
    `\\b(?:get|set)\\s+${escapeRe(member.propertyName)}\\s*\\(`
  ).test(source);
}

/** Remove just the `@Input(...)`/`@Output(...)` text, keeping the member. */
function removeDecoratorOnly(source: string, member: IoMember): string {
  const decStart = member.decoratorStart;
  const decEnd = member.decoratorEnd;
  if (decStart == null || decEnd == null) {
    return source;
  }
  const lineStart = source.lastIndexOf("\n", decStart - 1) + 1;
  let lineEnd = source.indexOf("\n", decEnd);
  if (lineEnd < 0) {
    lineEnd = source.length;
  }
  const before = source.slice(lineStart, decStart);
  const after = source.slice(decEnd, lineEnd);
  if (before.trim() === "" && after.trim() === "") {
    // Decorator on its own line: drop the whole line.
    return source.slice(0, lineStart) + source.slice(Math.min(lineEnd + 1, source.length));
  }
  let end = decEnd;
  while (end < source.length && (source[end] === " " || source[end] === "\t")) {
    end += 1;
  }
  return source.slice(0, decStart) + source.slice(end);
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
  const prop = target.propertyName || propertyName || publicName;
  const decl = lineColAt(source, target.decoratorStart ?? target.start);

  // Getter/setter members carry real logic and are read internally: drop only
  // the decorator so the API is removed but the component keeps working.
  if (isAccessorMember(source, target)) {
    const stripped = removeDecoratorOnly(source, target);
    const reads = findThisPropertyUsages(stripped, prop).length;
    return {
      source: stripped,
      warnings: [],
      declarationChanged: stripped !== source,
      usagesChanged: 0,
      mode: "decorator-only",
      complexUsages: 0,
      complexLocations: [],
      declLine: decl.line,
      declColumn: decl.column,
      notes: [
        `'${prop}' is a getter/setter: removed only the @${
          kind === "input" ? "Input" : "Output"
        } decorator; kept the accessor(s), backing field and ${reads} internal this.${prop} reference(s).`,
      ],
    };
  }

  let next = source.slice(0, target.start) + source.slice(target.end);
  next = next.replace(/\n{3,}/g, "\n\n");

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
    mode: "full",
    notes: [],
    complexUsages: cleaned.complexCount,
    complexLocations: findComplexUsageLocations(cleaned.source, prop),
    declLine: decl.line,
    declColumn: decl.column,
  };
}

export interface IoRemovalJob {
  kind: IoKind;
  name: string;
}

export interface IoRemovalStep {
  job: IoRemovalJob;
  status: "removed" | "decorator-only" | "missing" | "error";
  member?: IoMember;
  usagesChanged: number;
  complexUsages: number;
  warnings: string[];
  notes: string[];
  error?: string;
  /** For status "missing": what the component actually declares. */
  declaredInputs?: string[];
  declaredOutputs?: string[];
  /** Base class name when the class extends something. */
  extendsName?: string;
  /** 1-based position of the member's decorator in the ORIGINAL source. */
  line?: number;
  column?: number;
  /** Usages left in place; positions refer to the FINAL planned source. */
  complexLocations?: ComplexUsageLocation[];
}

export function extractExtendsName(source: string): string | null {
  const m = source.match(
    /class\s+[A-Za-z_$][\w$]*(?:<[^>{]*>)?\s+extends\s+([A-Za-z_$][\w$.]*)/
  );
  return m ? m[1] : null;
}

export function declaredIoNames(source: string, kind: IoKind): string[] {
  return [
    ...new Set(
      parseIoMembers(source)
        .filter((m) => m.kind === kind && m.publicName)
        .map((m) => m.publicName)
    ),
  ];
}

/**
 * Apply a list of removals to `source` in memory (no disk writes) and report
 * what would happen per job. Used for both dry-run previews and real applies
 * so the two can never disagree.
 */
export function planIoRemovals(
  source: string,
  jobs: IoRemovalJob[]
): { after: string; steps: IoRemovalStep[] } {
  let current = source;
  const steps: IoRemovalStep[] = [];
  const originalMembers = parseIoMembers(source);
  for (const job of jobs) {
    const members = parseIoMembers(current);
    const target =
      members.find((m) => m.kind === job.kind && m.publicName === job.name) ||
      members.find((m) => m.publicName === job.name);
    if (!target) {
      steps.push({
        job,
        status: "missing",
        usagesChanged: 0,
        complexUsages: 0,
        warnings: [],
        notes: [],
        declaredInputs: declaredIoNames(current, "input"),
        declaredOutputs: declaredIoNames(current, "output"),
        extendsName: extractExtendsName(current) || undefined,
      });
      continue;
    }
    const result = removeIoMemberFromSource(
      current,
      target.kind,
      target.publicName,
      target.propertyName
    );
    if ("error" in result) {
      steps.push({
        job,
        status: "error",
        member: target,
        usagesChanged: 0,
        complexUsages: 0,
        warnings: [],
        notes: [],
        error: result.error,
      });
      continue;
    }
    current = result.source;
    const origin =
      originalMembers.find(
        (m) => m.kind === target.kind && m.publicName === target.publicName
      ) || target;
    const originPos =
      origin === target
        ? { line: result.declLine, column: result.declColumn }
        : lineColAt(source, origin.decoratorStart ?? origin.start);
    steps.push({
      job,
      status: result.mode === "decorator-only" ? "decorator-only" : "removed",
      line: originPos.line,
      column: originPos.column,
      member: target,
      usagesChanged: result.usagesChanged,
      complexUsages: result.complexUsages ?? 0,
      warnings: result.warnings,
      notes: result.notes ?? [],
    });
  }
  // Resolve leftover-usage positions against the final text so line/column
  // are exact even after earlier removals shifted the file.
  for (const step of steps) {
    if (step.status === "removed" && step.member) {
      step.complexLocations = findComplexUsageLocations(
        current,
        step.member.propertyName || step.job.name
      );
    }
  }
  return { after: current, steps };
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
    declLine: lineColAt(source, member.decoratorStart ?? member.start).line,
    declColumn: lineColAt(source, member.decoratorStart ?? member.start).column,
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

/** Counters for tests / diagnostics. */
export const componentLookupStats = { scans: 0 };

/**
 * Use ripgrep to list .ts files containing the selector text (the selector
 * string also appears in a same-file `const NAME = 'selector'`). Returns null
 * when ripgrep is missing or errors so callers can fall back.
 */
function narrowTsFilesWithRipgrep(
  roots: string[],
  wanted: string,
  skipDirs: Set<string>
): string[] | null {
  const existing = roots
    .map((r) => path.resolve(r))
    .filter((r) => fs.existsSync(r));
  if (!existing.length) {
    return [];
  }
  const args = [
    "--files-with-matches",
    "--fixed-strings",
    "--ignore-case",
    "--no-ignore",
    "--hidden",
    "--no-messages",
    "--glob",
    "*.ts",
    "--glob",
    "!*.d.ts",
    "--glob",
    "!*.spec.ts",
  ];
  for (const name of skipDirs) {
    args.push("--glob", `!**/${name}/**`);
  }
  const files: string[] = [];
  for (const root of existing) {
    // Run from inside each root so skip-dir globs never match the root's own
    // ancestors (e.g. a root that lives under /tmp).
    const isFile = fs.statSync(root).isFile();
    const cwd = isFile ? path.dirname(root) : root;
    const target = isFile ? path.basename(root) : ".";
    const result = spawnSync("rg", [...args, "-e", wanted, "--", target], {
      cwd,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      timeout: 5 * 60 * 1000,
    });
    if (result.error || (result.status !== 0 && result.status !== 1)) {
      return null;
    }
    for (const line of (result.stdout || "").split(/\r?\n/)) {
      const rel = line.trim();
      if (rel) {
        files.push(path.resolve(cwd, rel));
      }
    }
  }
  return [...new Set(files)].sort((a, b) =>
    a.toLowerCase().localeCompare(b.toLowerCase())
  );
}

/** Find @Component files under roots whose selector matches (case-insensitive). */
export function findComponentsBySelector(
  roots: string[],
  selector: string,
  skipDirNames: Set<string> = DEFAULT_SKIP,
  opts: { onProgress?: (message: string) => void } = {}
): ParsedComponentFile[] {
  const wanted = selector.replace(/^<|>$/g, "").trim().toLowerCase();
  if (!wanted) {
    return [];
  }
  componentLookupStats.scans += 1;
  const progress = opts.onProgress || (() => undefined);
  progress(`Locating defining component for <${wanted}>...`);

  let files = narrowTsFilesWithRipgrep(roots, wanted, skipDirNames);
  if (files) {
    progress(`  ripgrep narrowed candidates to ${files.length} file(s).`);
  } else {
    const all = listTsFilesUnderRoots(roots, skipDirNames);
    progress(
      `  ripgrep unavailable; scanning ${all.length} .ts file(s) for the selector text...`
    );
    files = all.filter((file) => {
      try {
        return fs.readFileSync(file, "utf8").toLowerCase().includes(wanted);
      } catch {
        return false;
      }
    });
    progress(`  ${files.length} candidate file(s) contain the selector text.`);
  }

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
