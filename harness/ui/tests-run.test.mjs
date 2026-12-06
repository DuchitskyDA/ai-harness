// tests-run и verify-kit (harness-9w7o.6). События node:test подаёт генератор через deps.runTests;
// настоящий run() — только в real_node_test_run на двух фикстурах.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { UiError } from "./project.mjs";
import { parseResults } from "./rules.mjs";
import { cli } from "./tests-run.mjs";
import { makeProjectsDir, makeRepo } from "./testkit.mjs";
import { artifactSlug, parseTestName, runVerified, testName } from "./verify-kit.mjs";

const UI_DIR = import.meta.dirname;
const MAP = fs.readFileSync(path.join(UI_DIR, "fixtures", "product-map.md"), "utf8");
const DEMO = {
  name: "demo",
  match: { dirs: ["demo"] },
  frontDir: "app",
  productMap: { from: "project", path: "product-map.md" },
  verify: { sources: { repo: "~/docs", commit: "a".repeat(40) } },
};
const HOME = "Главная › Главная после входа [R-001]";
const CARD = "Карточка позиции › Открытие карточки из каталога [R-002]";
const ITEM = "apps/web/src/pages/catalog/item.tsx";

const pass = (dir, name, { file = "home.verify.mjs", ...extra } = {}) => ({ type: "test:pass", data: { name, nesting: 0, file: path.join(dir, file), details: { duration_ms: 12.4 }, ...extra } });
const fail = (dir, name, { message, file = "card.verify.mjs" }) => ({
  type: "test:fail",
  data: { name, nesting: 0, file: path.join(dir, file), details: { duration_ms: 3.2, error: { message: "wrapper", cause: { message: `${message}\nстек` } } } },
});

/** Прогон cli на временном проекте. events(testsDir) -> события; changed — вывод git diff. */
async function exec({ events = () => [], changed = [], argv = ["--task", "b-1"], stand = { version: 1, stand: "local" }, decisions = null, files = ["home", "card"], realRun = false, task = "b-1", standTask = task } = {}) {
  const repo = makeRepo();
  const projectFiles = { "demo/product-map.md": MAP };
  if (decisions) projectFiles["demo/decisions.json"] = JSON.stringify({ version: 1, project: "demo", decisions });
  const pd = makeProjectsDir({ demo: DEMO }, projectFiles);
  try {
    const testsDir = path.join(pd.dir, "demo", "tests");
    fs.mkdirSync(testsDir, { recursive: true });
    for (const f of files) {
      const src = path.join(UI_DIR, "fixtures", "tests-run", `${f}.verify.mjs`);
      if (realRun) fs.copyFileSync(src, path.join(testsDir, `${f}.verify.mjs`));
      else fs.writeFileSync(path.join(testsDir, `${f}.verify.mjs`), "");
    }
    const uiDir = path.join(repo.root, "app", ".ui-local", task);
    const standDir = path.join(repo.root, "app", ".ui-local", standTask);
    fs.mkdirSync(uiDir, { recursive: true });
    fs.mkdirSync(standDir, { recursive: true });
    if (stand) fs.writeFileSync(path.join(standDir, "stand.json"), JSON.stringify(stand));
    const calls = [];
    const out = [];
    const deps = {
      write: (t) => out.push(t),
      changedFiles: (_root, base) => (calls.push({ diffBase: base }), changed),
    };
    if (!realRun) {
      deps.runTests = async function* (opts) {
        calls.push(opts);
        yield* events(testsDir);
      };
    }
    let code;
    let error;
    try {
      code = await cli([...argv, "--project", "demo"], { cwd: repo.root, projectsDir: pd.dir, deps });
    } catch (err) {
      assert.ok(err instanceof UiError, String(err?.stack));
      ({ code, message: error } = { code: err.code, message: err.message });
    }
    const verifyFile = path.join(uiDir, "verify.json");
    const written = fs.existsSync(verifyFile) ? parseResults(fs.readFileSync(verifyFile, "utf8")) : null;
    const text = out.join("");
    const artifacts = fs.existsSync(path.join(uiDir, "verify")) ? fs.readdirSync(path.join(uiDir, "verify")) : [];
    return { code, error, text, calls, written, artifacts, verifyFile, uiDir, standDir };
  } finally {
    repo.cleanup();
    pd.cleanup();
  }
}

test("select_by_diff", async () => {
  const r = await exec({ argv: ["--task", "b-1", "--base", "HEAD~1"], changed: [ITEM] });
  const opts = r.calls.find((c) => c.files);
  const hits = (name) => opts.testNamePatterns.some((p) => new RegExp(p).test(name));
  assert.equal(opts.files.length, 2);
  assert.ok(hits(CARD));
  assert.ok(!hits(HOME));
  assert.equal(r.calls[0].diffBase, "HEAD~1");
});

test("select_all_without_base", async () => {
  const r = await exec();
  const opts = r.calls.find((c) => c.files);
  assert.equal(opts.files.length, 2);
  assert.equal(opts.testNamePatterns, undefined);
});

test("no_touched_features", async () => {
  const r = await exec({ argv: ["--task", "b-1", "--base", "main"], changed: ["README.md"] });
  assert.equal(r.code, 0);
  assert.equal(r.calls.filter((c) => c.files).length, 0);
  assert.deepEqual(r.written.results, []);
  assert.ok(r.text.includes(`Задетых фич нет (база main) — ${r.verifyFile}`), r.text);
});

const GREEN_RED = (dir) => [pass(dir, HOME), fail(dir, CARD, { message: "ожидалась цена" })];

test("assert_without_message_keeps_values", async () => {
  const r = await exec({ events: (dir) => [fail(dir, CARD, { message: "Expected values to be strictly equal:\n\n400 !== 200\n" })] });
  assert.equal(r.written.results[0].error, "Expected values to be strictly equal: 400 !== 200");
});

test("red_result_paths", async () => {
  const r = await exec({ events: GREEN_RED });
  const slug = artifactSlug(CARD);
  const red = r.written.results.find((x) => x.status === "failed");
  assert.equal(r.code, 0);
  assert.deepEqual(red.scenario, { feature: "Карточка позиции", title: "Открытие карточки из каталога" });
  assert.equal(red.test, `card.verify.mjs > ${CARD}`);
  assert.deepEqual([red.shot, red.trace, red.review, red.error, red.rules], [`verify/${slug}.png`, `verify/${slug}.zip`, true, "ожидалась цена", ["R-002"]]);
  assert.ok(r.text.includes(`красный: card.verify.mjs > ${CARD} — ожидалась цена (на разборе)`), r.text);
});

test("decided_finding_exit_1", async () => {
  const decisions = [{ id: "D-001", date: "2026-10-13", kind: "finding", rule: "R-002", choice: "bug", test: `card.verify.mjs > ${CARD}` }];
  const r = await exec({ events: GREEN_RED, decisions });
  assert.equal(r.code, 1);
  assert.equal(r.written.results.find((x) => x.status === "failed").review, false);
  assert.ok(r.text.includes("(решение D-001: bug)"), r.text);
  assert.ok(r.text.includes("Тестов 2: зелёных 1, красных 1 (на разборе 0)"), r.text);
});

test("api_test_without_scenario", async () => {
  const name = "Главная › API: профиль без входа 401 [R-001]";
  const r = await exec({ events: (dir) => [fail(dir, name, { message: "ждали 401", file: "home.verify.mjs" })] });
  const red = r.written.results[0];
  assert.equal(r.code, 0);
  assert.equal(red.scenario, null);
  assert.equal(red.shot, null);
  assert.match(red.trace, /^verify\/t[0-9a-f]{12}\.zip$/);
});

test("filtered_file_not_in_results", async () => {
  // файл, где ни один тест не подошёл под шаблон, node:test отдаёт как test:pass с name = путь файла
  const r = await exec({ events: (dir) => [pass(dir, path.join(dir, "home.verify.mjs"))] });
  assert.equal(r.code, 0);
  assert.deepEqual(r.written.results, []);
});

test("explicit_skip_is_problem", async () => {
  const r = await exec({ events: (dir) => [pass(dir, HOME, { skip: true }), pass(dir, CARD, { file: "card.verify.mjs", todo: "позже" })] });
  assert.equal(r.code, 1);
  assert.deepEqual(r.written.results, []);
  assert.ok(r.text.includes(`тест ${HOME} пропущен (skip/todo) без согласия владельца`), r.text);
  assert.ok(r.text.includes(`тест ${CARD} пропущен (skip/todo) без согласия владельца`), r.text);
});

test("bad_names", async () => {
  const noRules = await exec({ events: (dir) => [pass(dir, "Просто тест")] });
  const topLevelFail = await exec({ events: (dir) => [fail(dir, "bad name", { message: "x" })] });
  assert.equal(noRules.code, 2);
  assert.ok(noRules.error.includes("без правил"), noRules.error);
  assert.equal(topLevelFail.code, 2);
  assert.ok(topLevelFail.error.includes("без правил"), topLevelFail.error);
});

test("import_failure_uses_stderr", async () => {
  const file = (dir) => path.join(dir, "card.verify.mjs");
  const stderr = (dir, message) => ({ type: "test:stderr", data: { file: file(dir), message } });
  const r = await exec({
    events: (dir) => [
      stderr(dir, "node:internal/modules/esm/resolve:275\n"),
      stderr(dir, "Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'nope.mjs'\n"),
      { type: "test:fail", data: { name: file(dir), nesting: 0, file: file(dir), details: { error: { message: "wrapper", cause: { message: "test failed" } } } } },
    ],
  });
  assert.equal(r.code, 1);
  assert.ok(r.text.includes("не выполнился: Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'nope.mjs'"), r.text);
});

test("grep_narrows_selection", async () => {
  const hitsFor = async (argv, changed) => {
    const opts = (await exec({ argv, changed })).calls.find((c) => c.files);
    return (name) => opts.testNamePatterns.some((p) => new RegExp(p).test(name));
  };
  const plain = await hitsFor(["--task", "b-1", "--grep", "Открытие"]);
  const withBase = await hitsFor(["--task", "b-1", "--base", "HEAD~1", "--grep", "Главная после"], [ITEM]);
  const badRegex = await hitsFor(["--task", "b-1", "--grep", "[R-002"]);
  assert.ok(plain(CARD) && !plain(HOME));
  assert.ok(!withBase(CARD) && !withBase(HOME));
  assert.ok(badRegex(CARD) && !badRegex(HOME));
});

test("stand_guards", async () => {
  const missing = await exec({ stand: null });
  const develop = await exec({ stand: { version: 1, stand: "develop" } });
  const noTests = await exec({ files: [] });
  assert.equal(missing.code, 1);
  assert.match(missing.error, /нет .*stand\.json: сначала stand up/);
  assert.equal(develop.code, 2);
  assert.match(develop.error, /tests-run: только стенд local, а в .*stand\.json — develop/);
  assert.equal(noTests.code, 2);
});

test("kit_names", () => {
  const name = testName({ feature: "Объекты", title: "Карточка", rules: ["R-001", "R-004"] });
  assert.equal(name, "Объекты › Карточка [R-001, R-004]");
  assert.deepEqual(parseTestName(name), { feature: "Объекты", title: "Карточка", rules: ["R-001", "R-004"] });
  assert.match(artifactSlug(name), /^t[0-9a-f]{12}$/);
  assert.equal(artifactSlug(name), artifactSlug(name));
  assert.throws(() => testName({ feature: "Объекты", title: "Карточка", rules: [] }), (e) => e instanceof UiError && e.code === 2);
});

/** Фейковый playwright и каталог задачи со stand.json. */
function kitEnv({ shotError = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kit-test-"));
  const state = { urls: { web: "http://web", api: "http://api", login: "http://login" }, roles: { admin: "/s/admin.json", initiator: "/s/i.json" }, role: "initiator" };
  fs.writeFileSync(path.join(dir, "stand.json"), JSON.stringify(state));
  const log = { contexts: [], shots: [], stops: [], closes: 0 };
  const browser = {
    newContext: async (options) => {
      log.contexts.push(options);
      return {
        tracing: { start: async () => {}, stop: async (a) => void log.stops.push(a) },
        newPage: async () => ({ screenshot: async (a) => (shotError ? Promise.reject(new Error(shotError)) : void log.shots.push(a)) }),
        request: { kind: "request" },
        close: async () => void log.closes++,
      };
    },
    close: async () => {},
  };
  const loadPlaywright = () => ({ chromium: { launch: async () => browser } });
  return { dir, log, loadPlaywright, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("kit_failure_artifacts", async () => {
  const env = kitEnv();
  try {
    const slug = artifactSlug(CARD);
    await assert.rejects(() => runVerified({ role: "admin" }, async () => { throw new Error("ожидалась цена"); }, { name: CARD, dir: env.dir, loadPlaywright: env.loadPlaywright }), /ожидалась цена/);
    assert.deepEqual(env.log.contexts[0], { storageState: "/s/admin.json", baseURL: "http://web", viewport: { width: 1440, height: 900 } });
    assert.deepEqual(env.log.shots, [{ path: path.join(env.dir, "verify", `${slug}.png`), fullPage: true }]);
    assert.deepEqual(env.log.stops, [{ path: path.join(env.dir, "verify", `${slug}.zip`) }]);
  } finally {
    env.cleanup();
  }
});

test("kit_snapshot_error_keeps_original", async () => {
  const env = kitEnv({ shotError: "нет пикселей" });
  try {
    const original = new Error("ожидалась цена");
    await assert.rejects(() => runVerified({ role: "admin" }, async () => { throw original; }, { name: CARD, dir: env.dir, loadPlaywright: env.loadPlaywright }), (e) => e === original);
    assert.equal(original.message.split("\n")[0], "ожидалась цена");
    assert.ok(original.message.includes("нет пикселей"), original.message);
    assert.equal(env.log.stops.length, 1);
  } finally {
    env.cleanup();
  }
});

test("kit_success_and_roles", async () => {
  const env = kitEnv();
  try {
    const opts = { name: CARD, dir: env.dir, loadPlaywright: env.loadPlaywright };
    await runVerified({ role: "admin" }, async ({ urls, request }) => assert.deepEqual([urls.web, request.kind], ["http://web", "request"]), opts);
    assert.deepEqual(env.log.stops, [undefined]);
    assert.deepEqual(env.log.shots, []);
    await assert.rejects(() => runVerified({ role: "ghost" }, async () => {}, opts), (e) => e instanceof UiError && e.code === 2 && e.message === "роль «ghost» не настроена; есть: admin, initiator");
  } finally {
    env.cleanup();
  }
});

test("child_task_uses_epic_stand", async () => {
  const r = await exec({ argv: ["--task", "b-1.2"], task: "b-1.2", standTask: "b-1", stand: { version: 1, stand: "local" } });
  const opts = r.calls.find((c) => c.files);
  assert.equal(r.code, 0);
  assert.equal(opts.verifyDir, r.uiDir);
  assert.equal(opts.standDir, r.standDir);
  assert.ok(r.text.includes("стенд эпика b-1"), r.text);
  assert.ok(r.written !== null && r.verifyFile.includes("b-1.2"));
});

test("kit_reads_stand_from_stand_dir", async () => {
  const env = kitEnv();
  try {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "kit-art-"));
    await runVerified({ role: "admin" }, async ({ urls }) => assert.equal(urls.web, "http://web"), { name: CARD, dir: other, standDir: env.dir, loadPlaywright: env.loadPlaywright });
    fs.rmSync(other, { recursive: true, force: true });
  } finally {
    env.cleanup();
  }
});

// Исключение из лёгких (harness-9w7o.6): настоящие подпроцессы node:test без браузера и сети, около 1 с.
// Причина: формат событий node:test — внешний контракт, фейк его расхождение не поймает.
test("real_node_test_run", async (t) => {
  // внутри `node --test` run() считает вызов рекурсивным и файлы не запускает
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => context !== undefined && (process.env.NODE_TEST_CONTEXT = context));
  const r = await exec({ realRun: true });
  const red = r.written.results.find((x) => x.status === "failed");
  assert.deepEqual(r.written.results.map((x) => x.status).sort(), ["failed", "passed"]);
  assert.equal(red.error, "ожидалась цена");
  assert.deepEqual(r.artifacts.sort(), [path.basename(red.shot), path.basename(red.trace)].sort());
  assert.ok(r.text.includes("Тестов 2: зелёных 1, красных 1"), r.text);
});
