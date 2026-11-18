import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { defaultRunsDir, ensureDir, resolveRunsDir } from "./paths";

export interface RunFileChange {
  absolutePath: string;
  relativePath: string;
  before: string;
  after: string;
}

export interface RunRepoChange {
  repoRoot: string;
  repoName: string;
  remoteUrl: string | null;
  files: RunFileChange[];
}

export interface ChangeRun {
  hash: string;
  createdAt: string;
  command: "rename" | "remove";
  selector: string;
  renameMap?: Record<string, string>;
  inputs: string[];
  outputs: string[];
  roots: string[];
  repos: RunRepoChange[];
  /** Filled after commit command succeeds (partial OK). */
  commit?: {
    branchName: string;
    targetBranch: string;
    title: string;
    body: string;
    results: Array<{
      repoName: string;
      repoRoot: string;
      commitSha?: string;
      error?: string;
    }>;
  };
}

let runsDirOverride: string | null = null;

/** Configure the change-runs directory for this process (from CLI/env/config). */
export function setRunsDir(dir: string): void {
  runsDirOverride = path.resolve(dir);
}

export function getRunsDir(): string {
  if (runsDirOverride) {
    return runsDirOverride;
  }
  return resolveRunsDir().dir || defaultRunsDir();
}

export function getRunsIndexPath(): string {
  return path.join(getRunsDir(), "index.json");
}

export function ensureRunsDir(): void {
  ensureDir(getRunsDir());
}

export function getChangeRunPath(hash: string): string {
  return path.join(getRunsDir(), `${hash}.json`);
}

function runPath(hash: string): string {
  return getChangeRunPath(hash);
}

export function generateRunHash(payload: Omit<ChangeRun, "hash">): string {
  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify(payload))
    .digest("hex");
  return digest.slice(0, 16);
}

export function saveChangeRun(run: ChangeRun): string {
  ensureRunsDir();
  const file = runPath(run.hash);
  fs.writeFileSync(file, JSON.stringify(run, null, 2), "utf8");

  const indexPath = getRunsIndexPath();
  let index: Array<{
    hash: string;
    createdAt: string;
    command: string;
    selector: string;
  }> = [];
  if (fs.existsSync(indexPath)) {
    try {
      index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    } catch {
      index = [];
    }
  }
  index = index.filter((entry) => entry.hash !== run.hash);
  index.unshift({
    hash: run.hash,
    createdAt: run.createdAt,
    command: run.command,
    selector: run.selector,
  });
  fs.writeFileSync(indexPath, JSON.stringify(index, null, 2), "utf8");
  return file;
}

export function loadChangeRun(hash: string): ChangeRun {
  const exact = runPath(hash);
  if (fs.existsSync(exact)) {
    return JSON.parse(fs.readFileSync(exact, "utf8")) as ChangeRun;
  }
  ensureRunsDir();
  const dir = getRunsDir();
  const matches = fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(hash) && name.endsWith(".json"));
  if (matches.length === 1) {
    return JSON.parse(
      fs.readFileSync(path.join(dir, matches[0]), "utf8")
    ) as ChangeRun;
  }
  if (matches.length > 1) {
    throw new Error(
      `Ambiguous run hash prefix '${hash}'. Matches: ${matches
        .map((m) => m.replace(/\.json$/, ""))
        .join(", ")}`
    );
  }
  throw new Error(`No change run found for hash '${hash}'. Look in ${dir}`);
}

export function updateChangeRun(run: ChangeRun): void {
  saveChangeRun(run);
}

/**
 * Append or replace file snapshots on an existing change-run (e.g. TS edits
 * after HTML apply). Preserves the original hash / metadata.
 */
export function appendFilesToChangeRun(
  hash: string,
  files: RunFileChange[],
  repoHint?: { repoRoot: string; repoName: string; remoteUrl?: string | null }
): void {
  if (!files.length) {
    return;
  }
  const run = loadChangeRun(hash);
  for (const file of files) {
    const repoRoot =
      repoHint?.repoRoot ||
      path.dirname(file.absolutePath);
    let repo = run.repos.find(
      (r) =>
        path.resolve(r.repoRoot).toLowerCase() ===
        path.resolve(repoRoot).toLowerCase()
    );
    if (!repo) {
      repo = {
        repoRoot: repoHint?.repoRoot || repoRoot,
        repoName:
          repoHint?.repoName || path.basename(repoHint?.repoRoot || repoRoot),
        remoteUrl: repoHint?.remoteUrl ?? null,
        files: [],
      };
      run.repos.push(repo);
    }
    const abs = path.resolve(file.absolutePath);
    const existing = repo.files.findIndex(
      (f) => path.resolve(f.absolutePath).toLowerCase() === abs.toLowerCase()
    );
    const entry: RunFileChange = {
      absolutePath: abs,
      relativePath: file.relativePath,
      before: file.before,
      after: file.after,
    };
    if (existing >= 0) {
      // Keep earliest before; latest after
      entry.before = repo.files[existing].before;
      repo.files[existing] = entry;
    } else {
      repo.files.push(entry);
    }
  }
  updateChangeRun(run);
}

/**
 * Create a change-run that only contains the given file snapshots
 * (used when HTML had no hits but TS still changed).
 */
export function createChangeRunForFiles(
  meta: {
    command: "rename" | "remove";
    selector: string;
    roots: string[];
    inputs: string[];
    outputs: string[];
    renameMap?: Record<string, string>;
  },
  repos: RunRepoChange[]
): ChangeRun {
  const partial: Omit<ChangeRun, "hash"> = {
    createdAt: new Date().toISOString(),
    command: meta.command,
    selector: meta.selector,
    renameMap: meta.renameMap,
    inputs: meta.inputs,
    outputs: meta.outputs,
    roots: meta.roots,
    repos,
  };
  const hash = generateRunHash(partial);
  const run: ChangeRun = { hash, ...partial };
  saveChangeRun(run);
  return run;
}
