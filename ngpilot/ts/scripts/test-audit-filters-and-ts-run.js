"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const dist = path.join(__dirname, "..", "dist");

function load(mod) {
  return require(path.join(dist, mod));
}

function testAuditFilters() {
  const {
    parseRepositoryList,
    parseComponentSelectorList,
    resolveRepositoryFilter,
    matchesComponentFilter,
  } = load("audit_filters.js");

  assert.deepStrictEqual(
    parseRepositoryList([
      "components-base-v1,components-layout-designer-v1",
    ]),
    ["components-base-v1", "components-layout-designer-v1"]
  );
  assert.deepStrictEqual(
    parseRepositoryList(["components-base-v1;components-layout-designer-v1"]),
    ["components-base-v1", "components-layout-designer-v1"]
  );
  assert.deepStrictEqual(
    parseComponentSelectorList(['["abx-icon", "abx-table"]']),
    ["abx-icon", "abx-table"]
  );
  assert.deepStrictEqual(
    parseComponentSelectorList(["abx-icon abx-table"]),
    ["abx-icon", "abx-table"]
  );
  assert.deepStrictEqual(
    parseComponentSelectorList(["<abx-icon>,abx-table"]),
    ["abx-icon", "abx-table"]
  );

  const resolved = resolveRepositoryFilter(
    ["components-base-v1", "MISSING"],
    ["components-base-v1", "components-layout-designer-v1"]
  );
  assert.deepStrictEqual(resolved.resolved, ["components-base-v1"]);
  assert.deepStrictEqual(resolved.missing, ["MISSING"]);

  assert.ok(matchesComponentFilter("abx-icon", ["abx-icon"]));
  assert.ok(matchesComponentFilter("<abx-icon>", ["abx-icon"]));
  assert.ok(!matchesComponentFilter("abx-table", ["abx-icon"]));
  console.log("OK: audit filter parsers");
}

function testTsChangeRunAppend() {
  const { setRunsDir, loadChangeRun, createChangeRunForFiles } = load("runs.js");
  const { recordTsSnapshotsInChangeRun } = load("ts_change_run.js");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ngpilot-ts-run-"));
  const runsDir = path.join(tmp, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  setRunsDir(runsDir);

  const tsPath = path.join(tmp, "icon.component.ts");
  const before = "export class X { @Input() size; }\n";
  const after = "export class X { }\n";
  fs.writeFileSync(tsPath, after, "utf8");

  const hash = recordTsSnapshotsInChangeRun(
    [{ filePath: tsPath, before, after }],
    {
      command: "remove",
      selector: "abx-icon",
      roots: [tmp],
      inputs: ["size"],
      outputs: [],
    }
  );
  assert.ok(hash);
  const run = loadChangeRun(hash);
  assert.ok(run.repos.length >= 1);
  const files = run.repos.flatMap((r) => r.files);
  assert.ok(files.some((f) => f.absolutePath.toLowerCase() === tsPath.toLowerCase()));
  assert.strictEqual(
    files.find((f) => f.absolutePath.toLowerCase() === tsPath.toLowerCase()).before,
    before
  );
  assert.strictEqual(
    files.find((f) => f.absolutePath.toLowerCase() === tsPath.toLowerCase()).after,
    after
  );

  // Append second edit onto same hash
  const before2 = after;
  const after2 = "export class X { /* cleaned */ }\n";
  const hash2 = recordTsSnapshotsInChangeRun(
    [{ filePath: tsPath, before: before2, after: after2 }],
    {
      existingHash: hash,
      command: "remove",
      selector: "abx-icon",
      roots: [tmp],
      inputs: ["size"],
      outputs: [],
    }
  );
  assert.strictEqual(hash2, hash);
  const run2 = loadChangeRun(hash);
  const entry = run2.repos
    .flatMap((r) => r.files)
    .find((f) => f.absolutePath.toLowerCase() === tsPath.toLowerCase());
  assert.strictEqual(entry.before, before); // earliest before kept
  assert.strictEqual(entry.after, after2);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log("OK: TS snapshots recorded in change-run");
}

function testHelpFlags() {
  const bin = path.join(dist, "angular_io_tool.js");
  for (const cmd of ["remove-unused", "fix-io-names"]) {
    const help = spawnSync(process.execPath, [bin, cmd, "--help"], {
      encoding: "utf8",
    });
    assert.strictEqual(help.status, 0, help.stderr);
    assert.ok(help.stdout.includes("repositories"));
    assert.ok(help.stdout.includes("components"));
  }
  console.log("OK: remove-unused / fix-io-names filter help");
}

function main() {
  testAuditFilters();
  testTsChangeRunAppend();
  testHelpFlags();
  console.log("\nAll audit-filter / ts-run tests passed.");
}

main();
