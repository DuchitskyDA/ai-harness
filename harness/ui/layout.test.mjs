// Тесты layout.mjs: node --test "harness/ui/*.test.mjs"
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";

import { RESERVED, UI_LOCAL, ensureUiLocal, excludeLine, parseRoute, shotPlan, uiLocalPaths } from "./layout.mjs";
import { UiError, loadProject, validateProject } from "./project.mjs";
import { FIXTURE_PROJECTS, git, makeRepo } from "./testkit.mjs";

const exclude = (repo) => path.join(repo.root, ".git", "info", "exclude");
const lineCount = (text, line) => text.split(/\r?\n/).filter((l) => l.trimEnd() === line).length;

let repo; // с worktree
before(() => {
  repo = makeRepo({ worktree: true });
});
after(() => repo?.cleanup());

test("excludeLine: пять форм frontDir", () => {
  assert.equal(excludeLine("frontend"), "/frontend/.ui-local/");
  assert.equal(excludeLine("apps\\web"), "/apps/web/.ui-local/");
  assert.equal(excludeLine("./frontend/"), "/frontend/.ui-local/");
  assert.equal(excludeLine("."), "/.ui-local/");
  assert.equal(excludeLine(""), "/.ui-local/");
  assert.throws(() => excludeLine("../x"), (err) => err instanceof UiError && err.code === 2);
});

test("ensureUiLocal: строка ставится один раз", () => {
  const r = makeRepo();
  try {
    const project = loadProject({ projectsDir: FIXTURE_PROJECTS, cwd: r.root });
    const first = ensureUiLocal(project);
    assert.equal(first.line, "/app/.ui-local/");
    assert.equal(first.added, true);
    assert.equal(first.dir, project.uiLocal);
    assert.equal(first.excludeFile, exclude(r));
    assert.ok(fs.statSync(project.uiLocal).isDirectory());

    const before = fs.readFileSync(first.excludeFile, "utf8");
    const second = ensureUiLocal(project);
    assert.equal(second.added, false);
    assert.equal(fs.readFileSync(first.excludeFile, "utf8"), before);
    assert.equal(lineCount(before, "/app/.ui-local/"), 1);
  } finally {
    r.cleanup();
  }
});

test("ensureUiLocal: check-ignore из дополнительного worktree видит исключение, git status пуст", () => {
  const project = loadProject({ projectsDir: FIXTURE_PROJECTS, cwd: repo.worktree });
  const probe = "app/.ui-local/x.tsx";
  const checkIgnore = () => spawnSync("git", ["-C", repo.worktree, "check-ignore", "-q", probe], { windowsHide: true });

  assert.equal(checkIgnore().status, 1, "до ensureUiLocal путь не исключён");
  ensureUiLocal(project);
  fs.writeFileSync(path.join(project.uiLocal, "x.tsx"), "export default () => null;\n");
  assert.equal(checkIgnore().status, 0, "после — исключён");
  assert.equal(git(repo.worktree, "status", "--porcelain"), "");
});

test("ensureUiLocal: из worktree пишет в общий exclude основного репо", () => {
  const project = loadProject({ projectsDir: FIXTURE_PROJECTS, cwd: repo.worktree });
  const result = ensureUiLocal(project);
  assert.equal(path.resolve(result.excludeFile), path.resolve(exclude(repo)));
  assert.equal(lineCount(fs.readFileSync(exclude(repo), "utf8"), "/app/.ui-local/"), 1);
  // в служебном каталоге самого worktree своего exclude нет
  const wtGitDir = path.resolve(repo.worktree, git(repo.worktree, "rev-parse", "--git-dir"));
  assert.equal(fs.existsSync(path.join(wtGitDir, "info", "exclude")), false);
});

test("ensureUiLocal: файл без перевода строки в конце и отсутствующий info/", () => {
  const r = makeRepo();
  try {
    const project = loadProject({ projectsDir: FIXTURE_PROJECTS, cwd: r.root });
    const info = path.join(r.root, ".git", "info");

    fs.rmSync(info, { recursive: true, force: true });
    const created = ensureUiLocal(project);
    assert.equal(created.added, true);
    assert.equal(fs.readFileSync(exclude(r), "utf8"), "/app/.ui-local/\n");

    fs.writeFileSync(exclude(r), "# мой комментарий");
    ensureUiLocal(project);
    assert.equal(fs.readFileSync(exclude(r), "utf8"), "# мой комментарий\n/app/.ui-local/\n");

    // строка уже есть в файле с CRLF — не дублируется
    fs.writeFileSync(exclude(r), "/app/.ui-local/\r\n");
    assert.equal(ensureUiLocal(project).added, false);
    assert.equal(fs.readFileSync(exclude(r), "utf8"), "/app/.ui-local/\r\n");
  } finally {
    r.cleanup();
  }
});

test("parseRoute: auth зарезервирован под сессии стендов", () => {
  assert.ok(RESERVED.includes("auth"));
  assert.throws(() => parseRoute("auth/login"), (err) => err instanceof UiError && err.code === 2 && /зарезервирована/.test(err.message));
});

test("parseRoute: верный маршрут и семь отказов с кодом 2", () => {
  assert.deepEqual(parseRoute("users/final"), { feature: "users", variant: "final", slug: "users-final" });
  assert.deepEqual(parseRoute("a-1/b-2"), { feature: "a-1", variant: "b-2", slug: "a-1-b-2" });
  const notRefused = (routes) =>
    routes.filter((route) => {
      try {
        parseRoute(route);
        return true;
      } catch (err) {
        return !(err instanceof UiError && err.code === 2);
      }
    });
  assert.deepEqual(notRefused(["/users/final", "C:/Program Files/Git/users/final", "users\\final", "users", "a/b/c", "shots/a", "Users/A"]), [], "должны отклоняться");
  assert.deepEqual(notRefused(RESERVED.map((reserved) => `${reserved}/a`)), [], "зарезервированные должны отклоняться");
  assert.throws(() => parseRoute(""), (err) => err instanceof UiError && err.code === 2);
});

test("shotPlan: порядок пресетов и состояния на первом пресете", () => {
  const raw = JSON.parse(fs.readFileSync(path.join(FIXTURE_PROJECTS, "my-app", "project.json"), "utf8"));
  const project = validateProject(raw, path.join(FIXTURE_PROJECTS, "my-app"));
  assert.deepEqual(shotPlan(project).map((s) => s.file), ["1440-light.png", "1440-dark.png", "400-light.png"]);
  assert.deepEqual(shotPlan(project, { states: true }).map((s) => s.file), [
    "1440-light.png", "1440-dark.png", "400-light.png",
    "1440-light-empty.png", "1440-light-loading.png", "1440-light-error.png",
  ]);
  const plan = shotPlan(project, { states: true });
  assert.deepEqual(plan[1], { file: "1440-dark.png", preset: "1440-dark", state: null, width: 1440, height: 900, theme: "dark" });
  assert.deepEqual(plan[5], { file: "1440-light-error.png", preset: "1440-light", state: "error", width: 1440, height: 900, theme: "light" });

  const custom = { shots: { presets: [{ name: "p", width: 10, height: 20, theme: "dark" }], states: ["a"] } };
  assert.deepEqual(shotPlan(custom, { states: true }).map((s) => [s.file, s.theme, s.state]), [
    ["p.png", "dark", null],
    ["p-a.png", "dark", "a"],
  ]);
});

test("uiLocalPaths: всё под <frontRoot>/.ui-local", () => {
  const project = loadProject({ projectsDir: FIXTURE_PROJECTS, cwd: repo.root });
  const paths = uiLocalPaths(project);
  const root = path.join(project.frontRoot, UI_LOCAL);
  assert.deepEqual(paths, {
    root,
    shots: path.join(root, "shots"),
    compare: path.join(root, "compare"),
    service: path.join(root, "_ui"),
    indexHtml: path.join(root, "index.html"),
    viteCache: path.join(root, "_ui", "vite-cache"),
  });
  assert.deepEqual(Object.values(paths).filter((p) => p !== root && !p.startsWith(root + path.sep)), []);
});
