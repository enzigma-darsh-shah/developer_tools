"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const dist = path.join(__dirname, "..", "dist");
const bin = path.join(dist, "angular_io_tool.js");

function load(mod) {
  return require(path.join(dist, mod));
}

const ICON_TS = `import { Component, Input } from '@angular/core';

@Component({
    selector: 'abx-icon',
    template: ''
})
export class AbxIcon {
    @Input() name: string;
    @Input() size: string;
}
`;

// Mirrors abx-file: $COMPONENT_NAME selector const + setter/getter parentId.
const FILE_TS = `import { Component, Input } from '@angular/core';

const $COMPONENT_NAME: string = 'abx-file';

@Component({
    selector: $COMPONENT_NAME,
    template: ''
})
export class AbxFile extends AbxComponent {
    public componentName: string = $COMPONENT_NAME;

    @Input() label: string;

    // Getter and setter for parent record id
    private _parentId: string;

    @Input()
    set parentId(value: string) {
        if (this._parentId === value) return;
        this._parentId = value;
    }

    get parentId(): string | undefined {
        const parentId = this._parentId;
        return parentId;
    }

    load() {
        const api = getObjectApiName(this.parentId);
        return { recordId: this.parentId, api };
    }
}
`;

const PLAIN_TS = `import { Component, Input } from '@angular/core';

@Component({
    selector: 'abx-plain',
    template: ''
})
export class AbxPlain {
    @Input() size: number;
    @Input() keep: string;

    init() {
        this.size = 1;
        this.keep = 'x';
    }
}
`;

function makeFixture(prefix) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repo = path.join(tmp, "repo-a");
  fs.mkdirSync(repo, { recursive: true });
  const init = spawnSync("git", ["init", "-q"], { cwd: repo, encoding: "utf8" });
  assert.strictEqual(init.status, 0, init.stderr);
  const dir = path.join(repo, "src");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "abx-icon.ts"), ICON_TS);
  fs.writeFileSync(path.join(dir, "abx-file.ts"), FILE_TS);
  fs.writeFileSync(path.join(dir, "abx-plain.ts"), PLAIN_TS);
  return {
    tmp,
    repo,
    dir,
    home: path.join(tmp, "home"),
    runs: path.join(tmp, "runs"),
    logs: path.join(tmp, "logs"),
    impact: path.join(tmp, "impact.csv"),
  };
}

function runCli(fx, args) {
  fs.mkdirSync(fx.home, { recursive: true });
  const result = spawnSync(
    process.execPath,
    [
      bin,
      ...args,
      "--roots",
      fx.repo,
      "--runs-dir",
      fx.runs,
      "--logs-dir",
      fx.logs,
      "--impact-log",
      fx.impact,
      "--no-log",
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: fx.home,
        USERPROFILE: fx.home,
        NGPILOT_GITHUB_USER: "tester",
        NO_COLOR: "1",
      },
    }
  );
  const out = `${result.stdout}\n${result.stderr}`;
  assert.strictEqual(result.status, 0, out);
  return out;
}

function read(p) {
  return fs.readFileSync(p, "utf8");
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1;
}

function testSourceLevel() {
  const { removeIoMemberFromSource, planIoRemovals } = load("component_io.js");

  const acc = removeIoMemberFromSource(FILE_TS, "input", "parentId", "parentId");
  assert.ok(!("error" in acc), "error" in acc ? acc.error : "");
  assert.strictEqual(acc.mode, "decorator-only");
  assert.ok(!/@Input\(\)\s*\n\s*set parentId/.test(acc.source));
  assert.ok(/\n    set parentId\(value: string\)/.test(acc.source));
  assert.ok(acc.source.includes("get parentId()"));
  assert.ok(acc.source.includes("private _parentId: string;"));
  assert.ok(acc.source.includes("this._parentId = value;"));
  assert.strictEqual(countOccurrences(acc.source, "this.parentId"), 2);
  assert.ok(acc.source.includes("@Input() label: string;"));

  // Decorator inline with the setter is stripped in place.
  const inline = removeIoMemberFromSource(
    "class A { @Input() set foo(v) { this._foo = v; } get foo() { return this._foo; } }\n",
    "input",
    "foo",
    "foo"
  );
  assert.ok(!("error" in inline));
  assert.ok(inline.source.startsWith("class A { set foo(v)"));

  // Plain field keeps full removal incl. safe this.x = ... statement.
  const plain = removeIoMemberFromSource(PLAIN_TS, "input", "size", "size");
  assert.ok(!("error" in plain));
  assert.strictEqual(plain.mode, "full");
  assert.ok(!plain.source.includes("@Input() size"));
  assert.ok(!plain.source.includes("this.size = 1"));
  assert.ok(plain.source.includes("this.keep = 'x'"));
  assert.ok(plain.source.includes("@Input() keep: string;"));

  // Complex-usage warnings carry exact line/column in the FINAL source, even
  // after the declaration and safe statements above them were removed.
  const CX = [
    "class A {",
    "  @Input() size: number;",
    "  @Input() other: number;",
    "  ngOnInit() {",
    "    this.size = 1;",
    "  }",
    "  get big() { return this.size || 0; }",
    "}",
    "",
  ].join("\n");
  const cx = planIoRemovals(CX, [{ kind: "input", name: "size" }]);
  const loc = cx.steps[0].complexLocations;
  assert.strictEqual(loc.length, 1, JSON.stringify(cx.steps[0]));
  const finalLines = cx.after.split("\n");
  assert.ok(finalLines[loc[0].line - 1].includes("this.size ||"), cx.after);
  assert.strictEqual(
    finalLines[loc[0].line - 1].slice(loc[0].column - 1, loc[0].column + 8),
    "this.size"
  );
  assert.strictEqual(cx.steps[0].line, 2);

  const planned = planIoRemovals(ICON_TS, [{ kind: "input", name: "parentId" }]);
  assert.strictEqual(planned.after, ICON_TS);
  assert.strictEqual(planned.steps[0].status, "missing");
  assert.deepStrictEqual(planned.steps[0].declaredInputs, ["name", "size"]);
  console.log("OK: source-level setter/getter vs plain removal + missing plan");
}

function testMissingMemberWarningAndAccurateDryRun() {
  const fx = makeFixture("ngpilot-def-missing-");
  const iconPath = path.join(fx.dir, "abx-icon.ts");

  const dry = runCli(fx, ["remove", "--selector", "abx-icon", "--inputs", "parentId"]);
  assert.ok(dry.includes("is not declared on <abx-icon>"), dry);
  assert.ok(dry.includes("Declared inputs: name, size"), dry);
  assert.ok(!/\[would update\]/.test(dry), dry);
  assert.strictEqual(read(iconPath), ICON_TS);

  const applied = runCli(fx, [
    "remove",
    "--selector",
    "abx-icon",
    "--inputs",
    "parentId",
    "--apply",
  ]);
  assert.ok(applied.includes("is not declared on <abx-icon>"), applied);
  assert.ok(!/\[updated\]/.test(applied), applied);
  assert.strictEqual(read(iconPath), ICON_TS);
  console.log("OK: missing-member warning + accurate dry-run (no false TS claim)");
}

function testDryRunClaimsChangeWhenMemberExists() {
  const fx = makeFixture("ngpilot-def-dry-");
  const plainPath = path.join(fx.dir, "abx-plain.ts");
  const dry = runCli(fx, ["remove", "--selector", "abx-plain", "--inputs", "size"]);
  assert.ok(/\[would update\].*abx-plain\.ts/.test(dry), dry);
  assert.ok(/abx-plain\.ts:\d+:\d+\s+remove @Input 'size'/.test(dry), dry);
  assert.ok(dry.includes("Repositories affected (1)"), dry);
  assert.strictEqual(read(plainPath), PLAIN_TS, "dry-run must not write");
  console.log("OK: dry-run claims a .ts change only when the member exists");
}

function testTsOnlyChangeRun() {
  const fx = makeFixture("ngpilot-def-tsrun-");
  const plainPath = path.join(fx.dir, "abx-plain.ts");
  const out = runCli(fx, [
    "remove",
    "--selector",
    "abx-plain",
    "--inputs",
    "size",
    "--apply",
  ]);
  assert.ok(/\[updated\].*abx-plain\.ts/.test(out), out);
  assert.ok(/abx-plain\.ts:\d+:\d+\s+remove @Input 'size'/.test(out), out);
  // Impact section lists only the JSON/CSV paths; nothing TS-related follows it.
  const afterImpact = out.slice(out.indexOf("Impact log:"));
  assert.ok(!/abx-plain\.ts/.test(afterImpact.replace(/.*impact.*\n/gi, "")), out);
  assert.ok(read(fx.impact).includes("abx-plain.ts"), "TS change must be an impact row");
  const after = read(plainPath);
  assert.ok(!after.includes("@Input() size"));
  assert.ok(!after.includes("this.size = 1"));
  assert.ok(after.includes("@Input() keep: string;"));

  const runFiles = fs.readdirSync(fx.runs).filter((f) => f.endsWith(".json") && f !== "index.json");
  assert.strictEqual(runFiles.length, 1, `runs: ${runFiles.join(",")}`);
  const run = read(path.join(fx.runs, runFiles[0]));
  assert.ok(run.includes("abx-plain.ts"));
  assert.ok(!run.includes("abx-icon.ts"));
  assert.ok(!run.includes("abx-file.ts"));
  assert.ok(!/\.html/.test(run), "change-run must contain only the .ts file");
  console.log("OK: TS-only change-run created when there are 0 HTML hits");
}

function testSetterGetterAndComponentNameSelector() {
  const fx = makeFixture("ngpilot-def-setter-");
  const filePath = path.join(fx.dir, "abx-file.ts");

  const dry = runCli(fx, ["remove", "--selector", "abx-file", "--inputs", "parentId"]);
  assert.ok(dry.includes("remove only the @Input 'parentId' decorator"), dry);
  assert.ok(/\[would update\].*abx-file\.ts/.test(dry), dry);
  assert.strictEqual(read(filePath), FILE_TS);

  const out = runCli(fx, [
    "remove",
    "--selector",
    "abx-file",
    "--inputs",
    "parentId",
    "--apply",
  ]);
  assert.ok(out.includes("getter/setter"), out);
  const after = read(filePath);
  assert.ok(!/@Input\(\)\s*\n\s*set parentId/.test(after), after);
  assert.ok(/set parentId\(value: string\)/.test(after), after);
  assert.ok(after.includes("get parentId(): string | undefined"), after);
  assert.ok(after.includes("private _parentId: string;"), after);
  assert.ok(after.includes("this._parentId = value;"), after);
  assert.ok(after.includes("getObjectApiName(this.parentId)"), after);
  assert.ok(after.includes("recordId: this.parentId"), after);
  assert.ok(after.includes("@Input() label: string;"), after);
  assert.ok(after.includes("const $COMPONENT_NAME: string = 'abx-file';"), after);
  console.log("OK: setter+getter keeps accessors/backing field/reads; $COMPONENT_NAME selector");
}

function testComponentNameSelectorLookup() {
  const fx = makeFixture("ngpilot-def-const-");
  const { findComponentsBySelector } = load("component_io.js");
  const found = findComponentsBySelector([fx.repo], "<ABX-FILE>");
  assert.strictEqual(found.length, 1);
  assert.strictEqual(found[0].className, "AbxFile");
  assert.strictEqual(found[0].selector, "abx-file");
  console.log("OK: $COMPONENT_NAME selector found through ripgrep narrowing");
}

function testLookupCountGuard() {
  const fx = makeFixture("ngpilot-def-perf-");
  // ~500 unrelated .ts files across nested dirs, in the same repo.
  for (let d = 0; d < 25; d++) {
    const sub = path.join(fx.repo, "lib", `dir${d}`);
    fs.mkdirSync(sub, { recursive: true });
    for (let f = 0; f < 20; f++) {
      fs.writeFileSync(
        path.join(sub, `c${f}.ts`),
        `import { Component } from '@angular/core';\n@Component({ selector: 'other-${d}-${f}', template: '' })\nexport class C${d}x${f} {}\n`
      );
    }
  }
  const { findComponentsBySelector, componentLookupStats } = load("component_io.js");
  const { gitTopLevelStats, resetGitTopLevelCache } = load("git/local.js");
  resetGitTopLevelCache();
  const scansBefore = componentLookupStats.scans;

  const start = Date.now();
  const found = findComponentsBySelector([fx.repo], "abx-file");
  const elapsed = Date.now() - start;

  assert.strictEqual(found.length, 1);
  assert.strictEqual(componentLookupStats.scans - scansBefore, 1);
  const repoProbes = gitTopLevelStats.spawns + gitTopLevelStats.fsResolves;
  assert.ok(repoProbes <= 1, `expected <=1 repo resolution, got ${repoProbes}`);
  assert.ok(elapsed < 15000, `lookup took ${elapsed}ms`);

  // Parsing many files of one repo must not spawn git per file.
  const { parseComponentFile } = load("component_io.js");
  resetGitTopLevelCache();
  for (let i = 0; i < 100; i++) {
    parseComponentFile(path.join(fx.repo, "lib", "dir0", `c${i % 20}.ts`), [fx.repo]);
  }
  assert.strictEqual(gitTopLevelStats.spawns, 0);
  assert.ok(gitTopLevelStats.fsResolves <= 1);

  // CLI: dry-run performs exactly one component lookup and prints progress.
  const dry = runCli(fx, ["remove", "--selector", "abx-plain", "--inputs", "size"]);
  assert.strictEqual(countOccurrences(dry, "Locating defining component"), 1, dry);
  const applied = runCli(fx, [
    "remove",
    "--selector",
    "abx-plain",
    "--inputs",
    "size",
    "--apply",
  ]);
  assert.strictEqual(countOccurrences(applied, "Locating defining component"), 1, applied);
  console.log(`OK: lookup guard (<=1 repo probe, 1 scan, ${elapsed}ms)`);
}

testSourceLevel();
testMissingMemberWarningAndAccurateDryRun();
testDryRunClaimsChangeWhenMemberExists();
testTsOnlyChangeRun();
testSetterGetterAndComponentNameSelector();
testComponentNameSelectorLookup();
testLookupCountGuard();
console.log("All defining-component edit tests passed.");
