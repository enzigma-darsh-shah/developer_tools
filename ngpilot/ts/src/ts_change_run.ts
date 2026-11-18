import * as path from "path";
import { gitRemoteUrl, gitTopLevel, pathRelativeToRepo } from "./git/local";
import {
  appendFilesToChangeRun,
  createChangeRunForFiles,
  RunFileChange,
  RunRepoChange,
} from "./runs";

export interface TsChangeSnapshot {
  filePath: string;
  before: string;
  after: string;
}

/**
 * Record TypeScript file edits into an existing change-run hash, or create a
 * new run when HTML produced no hash (e.g. unused attr with 0 HTML hits).
 * Returns the change-run hash used.
 */
export function recordTsSnapshotsInChangeRun(
  snapshots: TsChangeSnapshot[],
  opts: {
    existingHash?: string;
    command: "rename" | "remove";
    selector: string;
    roots: string[];
    inputs: string[];
    outputs: string[];
    renameMap?: Record<string, string>;
  }
): string | undefined {
  const changed = snapshots.filter((s) => s.before !== s.after);
  if (!changed.length) {
    return opts.existingHash;
  }

  const byRepo = new Map<string, RunRepoChange>();
  const flatFiles: RunFileChange[] = [];

  for (const snap of changed) {
    const abs = path.resolve(snap.filePath);
    const repoRoot = gitTopLevel(path.dirname(abs)) || path.dirname(abs);
    const key = path.resolve(repoRoot).toLowerCase();
    let repo = byRepo.get(key);
    if (!repo) {
      repo = {
        repoRoot,
        repoName: path.basename(repoRoot),
        remoteUrl: gitRemoteUrl(repoRoot),
        files: [],
      };
      byRepo.set(key, repo);
    }
    const file: RunFileChange = {
      absolutePath: abs,
      relativePath: pathRelativeToRepo(repoRoot, abs),
      before: snap.before,
      after: snap.after,
    };
    repo.files.push(file);
    flatFiles.push(file);
  }

  if (opts.existingHash) {
    for (const repo of byRepo.values()) {
      appendFilesToChangeRun(opts.existingHash, repo.files, {
        repoRoot: repo.repoRoot,
        repoName: repo.repoName,
        remoteUrl: repo.remoteUrl,
      });
    }
    return opts.existingHash;
  }

  const run = createChangeRunForFiles(
    {
      command: opts.command,
      selector: opts.selector,
      roots: opts.roots,
      inputs: opts.inputs,
      outputs: opts.outputs,
      renameMap: opts.renameMap,
    },
    [...byRepo.values()]
  );
  return run.hash;
}
