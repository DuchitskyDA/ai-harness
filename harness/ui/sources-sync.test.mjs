// Тесты sources-sync.mjs: node --test harness/ui/sources-sync.test.mjs
// harness-9w7o.13: исключение из лёгких тестов — подпроцесс git во временном репозитории (сц. 1–4, 9):
// критерий требует настоящих коммитов (diff -z, распознавание переименования, cat-file). Сети нет: origin нет, fetch — только заглушка exec.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { bpmnPaths } from "./bpmn.mjs";
import { UiError } from "./project.mjs";
import { cli, missingBpmnPaths, parseNameStatus } from "./sources-sync.mjs";
import { git, makeProjectsDir, makeRepo } from "./testkit.mjs";

const BPMN = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "bpmn-small.bpmn"), "utf8");
const commit = (root, msg) =>
  git(root, "-c", "user.name=t", "-c", "user.email=t-fixture", "-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", msg);
const put = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

const rule = ({ id, file, at, quote }) => ({
  id, refs: [], feature: "Объекты", role: "initiator", action: "а", result: "р", stage: 1, status: "sourced",
  sources: [{ kind: "md", path: file, at, quote }],
});
const R1 = rule({ id: "R-001", file: "docs/a.md", at: 2, quote: "точка потребления" });
const R2 = rule({ id: "R-002", file: "docs/b.md", at: 1, quote: "склад" });
const R3 = rule({ id: "R-003", file: "docs/keep.md", at: 1, quote: "постоянно" });

/** Репозиторий источников C1 -> C2 -> C3 и каталог проекта demo. */
function setup(rules, extra = {}) {
  const repo = makeRepo({ remote: null, frontDir: "docs" });
  const { root } = repo;
  put(root, "docs/a.md", "заголовок\nточка потребления\n");
  put(root, "docs/b.md", "склад\n");
  put(root, "docs/keep.md", "постоянно\n");
  put(root, "docs/p.bpmn", BPMN);
  git(root, "add", "-A");
  commit(root, "c1");
  const c1 = git(root, "rev-parse", "HEAD");
  put(root, "docs/a.md", "заголовок\nточка учёта\n");
  git(root, "mv", "docs/b.md", "docs/c.md");
  put(root, "docs/встречи/новая.txt", "встреча\n");
  git(root, "add", "-A");
  commit(root, "c2");
  const c2 = git(root, "rev-parse", "HEAD");
  git(root, "rm", "-q", "docs/p.bpmn");
  commit(root, "c3");
  const c3 = git(root, "rev-parse", "HEAD");
  const projectJson = `${JSON.stringify({
    name: "demo", match: { remotes: ["example.invalid/demo"] }, frontDir: "docs", designDoc: "DESIGN.md", css: { entry: "src/index.css" },
    verify: { sources: { repo: root, commit: c1 } },
  }, null, 2)}\n`;
  const files = {
    "demo/project.json": projectJson,
    "demo/rules.json": `${JSON.stringify({ version: 1, project: "demo", rules }, null, 2)}\n`,
    ...extra,
  };
  const projects = makeProjectsDir({}, files);
  const out = [];
  const run = async (...argv) => {
    out.length = 0;
    const code = await cli(["--project", "demo", ...argv], { cwd: root, projectsDir: projects.dir, write: (s) => out.push(s) });
    return { code, text: out.join("") };
  };
  const read = () => fs.readFileSync(path.join(projects.dir, "demo", "project.json"), "utf8");
  return { repo, root, c1, c2, c3, projectJson, projects, run, read, cleanup: () => (projects.cleanup(), repo.cleanup()) };
}

test("sync_lists_changes", async () => {
  const s = setup([R1, R2, R3]);
  try {
    const { code, text } = await s.run("--no-fetch", "--to", s.c2);
    assert.equal(code, 1);
    assert.equal(text, [
      `Источники ${s.root}: ${s.c1.slice(0, 12)}..${s.c2.slice(0, 12)}`,
      "M docs/a.md — правил: 1",
      "R docs/b.md -> docs/c.md — правил: 1",
      "A docs/встречи/новая.txt — новый, правил нет",
      "Источник изменился: R-001 источник 1 (docs/a.md:2): цитата не найдена",
      "Источник изменился: R-002 источник 1 (docs/b.md:1): файла нет на коммите источников",
      "Файлов: 3, правил с изменённым источником: 2, новых файлов без правил: 2",
      "",
    ].join("\n"));
  } finally {
    s.cleanup();
  }
});

test("sync_no_changes_exit_0", async () => {
  const s = setup([R1, R2, R3]);
  try {
    const { code, text } = await s.run("--no-fetch", "--to", s.c1);
    assert.equal(code, 0);
    assert.equal(text, `Источники ${s.root}: изменений нет (${s.c1.slice(0, 12)})\n`);
    assert.equal(s.read(), s.projectJson);
  } finally {
    s.cleanup();
  }
});

test("apply_blocked_by_changed_rules", async () => {
  const s = setup([R1, R2, R3]);
  try {
    const { code, text } = await s.run("--no-fetch", "--apply", "--to", s.c2);
    assert.equal(code, 1);
    assert.match(text, /Коммит не сдвинут: правил с изменённым источником — 2\n$/);
    assert.equal(s.read(), s.projectJson);
  } finally {
    s.cleanup();
  }
});

test("apply_moves_commit", async () => {
  const s = setup([R3]);
  try {
    const { code, text } = await s.run("--no-fetch", "--apply", "--to", s.c2);
    assert.equal(code, 0);
    assert.match(text, new RegExp(`Коммит источников сдвинут: ${s.c1.slice(0, 12)} -> ${s.c2.slice(0, 12)} \\(`));
    assert.equal(s.read(), s.projectJson.replace(s.c1, s.c2));
    const again = await s.run("--no-fetch", "--to", s.c2);
    assert.equal(again.code, 0);
    assert.equal(again.text, `Источники ${s.root}: изменений нет (${s.c2.slice(0, 12)})\n`);
  } finally {
    s.cleanup();
  }
});

test("fetch_failure_exit_1", async () => {
  const s = setup([R3]);
  try {
    const calls = [];
    const exec = (cmd, args) => {
      calls.push(args);
      throw new Error("сеть");
    };
    await assert.rejects(
      () => cli(["--project", "demo"], { cwd: s.root, projectsDir: s.projects.dir, write: () => {}, exec }),
      (err) => err instanceof UiError && err.code === 1 && err.message === `git fetch в ${s.root} не удался`,
    );
    assert.deepEqual(calls[0], ["-C", s.root, "fetch", "--quiet", "origin"]);
  } finally {
    s.cleanup();
  }
});

test("usage_and_no_verify", async () => {
  const s = setup([R3]);
  try {
    const ctx = { cwd: s.root, projectsDir: s.projects.dir, write: () => {} };
    await Promise.all(
      [["--bogus"], ["--to"]].map((argv) =>
        assert.rejects(() => cli(["--project", "demo", ...argv], ctx), (err) => err instanceof UiError && err.code === 2 && err.message.startsWith("Использование:")),
      ),
    );
    const noVerify = { ...JSON.parse(s.projectJson), verify: undefined };
    fs.writeFileSync(path.join(s.projects.dir, "demo", "project.json"), JSON.stringify(noVerify));
    await assert.rejects(() => cli(["--project", "demo", "--no-fetch"], ctx), (err) => err.code === 2 && /нет verify/.test(err.message));
  } finally {
    s.cleanup();
  }
});

test("parse_name_status", () => {
  const text = "M\0docs/a.md\0R100\0docs/b.md\0docs/c.md\0A\0docs/встречи/новая.txt\0";
  assert.deepEqual(parseNameStatus(text), [
    { status: "M", path: "docs/a.md", from: null },
    { status: "R", path: "docs/c.md", from: "docs/b.md" },
    { status: "A", path: "docs/встречи/новая.txt", from: null },
  ]);
});

test("apply_blocked_by_lost_bpmn_path", async () => {
  const [proc] = bpmnPaths(BPMN);
  const key = proc.paths[0].key;
  const entry = { file: "docs/p.bpmn", process: proc.id, key, stage: 1, status: "covered", rules: [] };
  const s = setup([R3], { "demo/bpmn-paths.json": JSON.stringify({ version: 1, paths: [entry] }) });
  try {
    const { code, text } = await s.run("--no-fetch", "--apply", "--to", s.c3);
    assert.equal(code, 1);
    assert.ok(text.includes(`Путь BPMN пропал: docs/p.bpmn ${proc.id} ${key}\n`), text);
    assert.match(text, /Коммит не сдвинут: путей BPMN пропало — 1\n$/);
    assert.equal(s.read(), s.projectJson);
  } finally {
    s.cleanup();
  }
});

test("missing_bpmn_paths", () => {
  const [proc] = bpmnPaths(BPMN);
  const entries = proc.paths.map((p) => ({ file: "docs/p.bpmn", process: proc.id, key: p.key }));
  const modified = [{ status: "M", path: "docs/p.bpmn", from: null }];
  assert.deepEqual(missingBpmnPaths(entries, modified, () => BPMN), []);
  assert.equal(missingBpmnPaths(entries, modified, () => null).length, entries.length);
  assert.deepEqual(missingBpmnPaths(entries, [{ status: "M", path: "docs/a.md", from: null }], () => null), []);
});
