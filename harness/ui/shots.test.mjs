// Тесты shots.mjs: node --test "harness/ui/*.test.mjs". Живой браузер и playwright-core не нужны:
// runShots идёт на фейках (deps), браузерные функции — на заглушке DOM в vm, пакет playwright-core — на
// фейковом каталоге во временной папке.
import { IPV4_LOOPBACK } from "./common.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";

import {
  DIALOG_SELECTOR,
  MAX_HEIGHT,
  PLAYWRIGHT_VERSION,
  READY_TIMEOUT_MS,
  USAGE,
  cli,
  dialogGrowth,
  finishAnimations,
  fitDialogs,
  loadPlaywright,
  measureDialogs,
  parseArgs,
  planShots,
  report,
  run,
  runShots,
  waitFrames,
} from "./shots.mjs";
import { UiError, loadProject } from "./project.mjs";
import { FIXTURE_PROJECTS, makeProjectsDir, makeRepo } from "./testkit.mjs";

const UI_DIR = import.meta.dirname;

/** Репозиторий + проект (по умолчанию my-app); очистка после теста. */
function projectFixture(t, { name = "my-app", projects = null } = {}) {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const pd = projects ? makeProjectsDir(projects) : null;
  if (pd) t.after(pd.cleanup);
  const project = loadProject({ cwd: repo.root, name, projectsDir: pd?.dir ?? FIXTURE_PROJECTS });
  return { repo, project, projectsDir: pd?.dir ?? FIXTURE_PROJECTS };
}

const uiError = (code, pattern) => (err) => {
  assert.ok(err instanceof UiError, String(err));
  assert.equal(err.code, code, err.message);
  if (pattern) assert.match(err.message, pattern);
  return true;
};

const rejectsUi = (promise, code, pattern) => assert.rejects(promise, uiError(code, pattern));

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ui-pw-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

/** Фейковый каталог с пакетом ui: <base>/node_modules/playwright-core (по спеке; оба входа отдают chromium). */
function makeFakePackage(t, version) {
  const base = tempDir(t);
  const mod = path.join(base, "node_modules", "playwright-core");
  fs.mkdirSync(mod, { recursive: true });
  fs.writeFileSync(
    path.join(mod, "package.json"),
    JSON.stringify({
      name: "playwright-core",
      version,
      exports: { ".": { import: "./index.mjs", require: "./index.js", default: "./index.js" } },
    }),
  );
  fs.writeFileSync(path.join(mod, "index.js"), 'exports.chromium = { tag: "cjs" };\n');
  fs.writeFileSync(path.join(mod, "index.mjs"), 'export const chromium = { tag: "esm" };\n');
  return { base, mod };
}

/** Фейковый Playwright с записью вызовов (объекты — по спеке). */
function fakePlaywright(opts = {}) {
  const log = { launches: 0, contexts: [], contextCloses: 0, browserCloses: 0, gotos: [], waits: [], screenshots: [], viewports: [] };
  const handlers = {};
  const page = {
    on: (event, handler) => { handlers[event] = handler; },
    goto: async (url, options) => {
      log.gotos.push([url, options]);
      for (const message of opts.pageErrors ?? []) handlers.pageerror?.(new Error(message));
      if (opts.gotoError) throw opts.gotoError;
    },
    waitForSelector: async (selector, options) => {
      log.waits.push([selector, options]);
      const err = opts.waitFail?.(log.waits.length);
      if (err) throw err;
    },
    locator: () => ({
      count: async () => (opts.missing ? 1 : 0),
      first: () => ({ innerText: async () => opts.missingText ?? "Макет не найден: users/final" }),
    }),
    evaluate: async (fn) => (fn === measureDialogs ? (opts.measure ?? []) : undefined),
    setViewportSize: async (size) => { log.viewports.push(size); },
    screenshot: async (options) => {
      log.screenshots.push(options);
      fs.writeFileSync(options.path, "png");
    },
  };
  const browser = {
    newContext: async (options) => {
      log.contexts.push(options);
      return { newPage: async () => page, close: async () => { log.contextCloses++; } };
    },
    close: async () => {
      log.browserCloses++;
      if (opts.browserCloseError) throw opts.browserCloseError;
    },
  };
  const pw = { chromium: { launch: async () => {
    log.launches++;
    if (opts.launchError) throw opts.launchError;
    return browser;
  } } };
  return { pw, log };
}

/** deps для runShots: порядок вызовов — в order, счётчики сервера — в server. */
function makeDeps({ pw, serverUrl = `http://${IPV4_LOOPBACK}:5173/`, stopError = null, fetchImpl = null, loadImpl = null } = {}) {
  const order = [];
  const warns = [];
  const server = { starts: 0, stops: 0 };
  const deps = {
    loadPlaywright: loadImpl ?? (async () => (order.push("loadPlaywright"), pw)),
    startServer: async () => {
      order.push("startServer");
      server.starts++;
      return {
        url: serverUrl,
        stop: async () => {
          server.stops++;
          if (stopError) throw stopError;
        },
      };
    },
    fetch: async (...args) => {
      order.push("fetch");
      return fetchImpl ? fetchImpl(...args) : { status: 200 };
    },
    warn: (message) => warns.push(message),
  };
  return { deps, order, warns, server };
}

function shotsFixture(browserOptions, serverOptions) {
  const { pw, log } = fakePlaywright(browserOptions);
  return { log, ...makeDeps({ ...serverOptions, pw }) };
}

const FIXTURE_TABLE = [
  ["1440-light.png", 1440, 900, "light", null, `http://${IPV4_LOOPBACK}:5173/users/final?theme=light`],
  ["1440-dark.png", 1440, 900, "dark", null, `http://${IPV4_LOOPBACK}:5173/users/final?theme=dark`],
  ["400-light.png", 400, 860, "light", null, `http://${IPV4_LOOPBACK}:5173/users/final?theme=light`],
];
const FIXTURE_STATES_TABLE = [
  ["1440-light-empty.png", 1440, 900, "light", "empty", `http://${IPV4_LOOPBACK}:5173/users/final?theme=light&state=empty`],
  ["1440-light-loading.png", 1440, 900, "light", "loading", `http://${IPV4_LOOPBACK}:5173/users/final?theme=light&state=loading`],
  ["1440-light-error.png", 1440, 900, "light", "error", `http://${IPV4_LOOPBACK}:5173/users/final?theme=light&state=error`],
];
const rows = (plan) => plan.map((p) => [p.file, p.width, p.height, p.theme, p.state, p.url]);

const MINE = {
  mine: {
    name: "mine",
    match: { remotes: ["example.invalid/harness/ui-fixture"] },
    frontDir: "app",
    readySelector: "#root > *",
    shots: { presets: [{ name: "m", width: 375, height: 700, theme: "dark" }], states: ["empty"] },
  },
};

test("PLAYWRIGHT_VERSION совпадает с версией зависимости", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(UI_DIR, "package.json"), "utf8"));
  assert.equal(PLAYWRIGHT_VERSION, pkg.dependencies["playwright-core"]);
  assert.equal(PLAYWRIGHT_VERSION, "1.62.1");
});

test("план my-app: без --states три снимка, с --states ещё три состояния первого пресета", async (t) => {
  const { project } = projectFixture(t);
  const baseUrl = `http://${IPV4_LOOPBACK}:5173/`;
  assert.deepEqual(rows(planShots(project, { route: "users/final", baseUrl })), FIXTURE_TABLE);
  assert.deepEqual(
    rows(planShots(project, { route: "users/final", states: true, baseUrl })),
    [...FIXTURE_TABLE, ...FIXTURE_STATES_TABLE],
  );
  // preset — из shotPlan
  assert.deepEqual(planShots(project, { route: "users/final", baseUrl }).map((p) => p.preset), ["1440-light", "1440-dark", "400-light"]);
});

test("план: набор, состояния и readySelector берутся из project.json; тема — только в ?theme", async (t) => {
  const { project } = projectFixture(t, { name: "mine", projects: MINE });
  assert.equal(project.readySelector, "#root > *");
  const plan = planShots(project, { route: "users/final", states: true, baseUrl: `http://${IPV4_LOOPBACK}:5173/` });
  assert.deepEqual(rows(plan), [
    ["m.png", 375, 700, "dark", null, `http://${IPV4_LOOPBACK}:5173/users/final?theme=dark`],
    ["m-empty.png", 375, 700, "dark", "empty", `http://${IPV4_LOOPBACK}:5173/users/final?theme=dark&state=empty`],
  ]);
});

test("план: baseUrl без слэша и с несколькими слэшами; base-путь сохраняется", async (t) => {
  const { project } = projectFixture(t);
  const first = (baseUrl) => planShots(project, { route: "users/final", baseUrl })[0].url;
  assert.equal(first(`http://${IPV4_LOOPBACK}:5173/ui`), `http://${IPV4_LOOPBACK}:5173/ui/users/final?theme=light`);
  assert.equal(first(`http://${IPV4_LOOPBACK}:5173/ui///`), `http://${IPV4_LOOPBACK}:5173/ui/users/final?theme=light`);
  assert.equal(first(`http://${IPV4_LOOPBACK}:5173`), `http://${IPV4_LOOPBACK}:5173/users/final?theme=light`);
  assert.throws(() => planShots(project, { route: "/users/final", baseUrl: "http://x/" }), (e) => e instanceof UiError && e.code === 2);
  assert.throws(() => planShots(project, { route: "users/final" }), (e) => e instanceof UiError && e.code === 2);
});

test("parseArgs: хорошие формы", () => {
  assert.deepEqual(parseArgs(["users/final"]), { route: "users/final", states: false, url: null });
  assert.deepEqual(parseArgs(["users/final", "--states"]), { route: "users/final", states: true, url: null });
  assert.deepEqual(parseArgs(["--states", "users/final", "--url", `http://${IPV4_LOOPBACK}:5173`]), {
    route: "users/final",
    states: true,
    url: `http://${IPV4_LOOPBACK}:5173/`,
  });
  assert.equal(parseArgs(["users/final", `--url=http://${IPV4_LOOPBACK}:5173//`]).url, `http://${IPV4_LOOPBACK}:5173/`);
  assert.equal(parseArgs(["users/final", "--url", "https://host.example/ui/"]).url, "https://host.example/ui/");
  assert.equal(parseArgs(["users/final", "--url=HTTP://H:1/ui"]).url, "HTTP://H:1/ui/");
  assert.equal(parseArgs(["  users/final "]).route, "users/final");
});

const USAGE_ERRORS = [
  ["--bogus"],
  ["users/final", "--bogus"],
  ["users/final", "-x"],
  ["users/final", "--states=1"],
  ["users/final", "other/one"],
  [],
  ["--states"],
  ["users/final", "--url"],
  ["users/final", "--url="],
  ["users/final", "--url", "--states"],
  ["users/final", "--url", `${IPV4_LOOPBACK}:5173`],
  ["users/final", "--url=localhost:5173"],
  ["users/final", "--url", "ftp://host/"],
  ["users/final", "--url", "http://"],
];

test("parseArgs: ошибочные флаги и форма вызова — код 2 со справкой", () => {
  for (const argv of USAGE_ERRORS) assert.throws(() => parseArgs(argv), uiError(2, /Использование/), JSON.stringify(argv));
});

const INVALID_ROUTES = [
  "/users/final", "C:/Program Files/Git/users/final", "users\\final", "users", "shots/a", "users/final/x", "Users/final",
];

test("плохой маршрут: parseArgs и CLI возвращают ошибку маршрута без справки", async () => {
  const cwd = os.tmpdir();
  for (const route of INVALID_ROUTES) {
    assert.throws(() => parseArgs([route]), (err) => {
      uiError(2)(err);
      assert.ok(!err.message.includes(USAGE), route);
      return true;
    });
    await rejectsUi(cli([route, "--states"], { cwd, projectsDir: FIXTURE_PROJECTS }), 2, /маршрут/i);
  }
  await rejectsUi(cli(["/users/final"], { cwd, projectsDir: FIXTURE_PROJECTS }), 2, /ведущего слэша/);
});

test("cli: разбор --project и аргументов shots предшествует загрузке проекта", async () => {
  const cwd = os.tmpdir();
  for (const argv of [...USAGE_ERRORS, ["users/final", "--project"], ["users/final", "--project", "a", "--project", "b"]]) {
    await rejectsUi(cli(argv, { cwd, projectsDir: FIXTURE_PROJECTS }), 2);
  }
});

test("cli: --project с неизвестным именем — код 2", async (t) => {
  const { repo } = projectFixture(t);
  await rejectsUi(cli(["users/final", "--project", "nosuch"], { cwd: repo.root, projectsDir: FIXTURE_PROJECTS }), 2, /nosuch/);
});

test("loadPlaywright: без локального пакета код 2 и подсказка", (t) => {
  const empty = tempDir(t);
  const parent = makeFakePackage(t, PLAYWRIGHT_VERSION);
  const child = path.join(parent.base, "pkg");
  fs.mkdirSync(child);
  for (const dir of [empty, child]) {
    assert.throws(() => loadPlaywright(dir), (err) => {
      uiError(2, /install\.py --apply/)(err);
      assert.ok(err.message.includes(`playwright-core не установлен в ${path.join(dir, "node_modules")}`));
      assert.doesNotMatch(err.message, /\n/);
      return true;
    });
  }
});

test("loadPlaywright: нужная версия загружается через require", (t) => {
  const { base } = makeFakePackage(t, PLAYWRIGHT_VERSION);
  assert.deepEqual({ ...loadPlaywright(base).chromium }, { tag: "cjs" });
});

test("loadPlaywright: несовместимая версия и сбой загрузки", (t) => {
  const wrong = makeFakePackage(t, "1.61.1");
  assert.throws(() => loadPlaywright(wrong.base), (err) => {
    uiError(2, /install\.py --apply/)(err);
    assert.ok(err.message.includes("1.61.1") && err.message.includes(PLAYWRIGHT_VERSION));
    return true;
  });
  const broken = makeFakePackage(t, PLAYWRIGHT_VERSION);
  fs.writeFileSync(path.join(broken.mod, "index.js"), 'throw new Error("boom\\nвторая строка");\n');
  assert.throws(() => loadPlaywright(broken.base), (err) => {
    uiError(2, /boom/)(err);
    assert.doesNotMatch(err.message, /вторая строка/);
    return true;
  });
});

test("dialogGrowth: случаи из спеки", () => {
  const d = (top, bottom, overflow) => ({ top, bottom, overflow });
  assert.equal(dialogGrowth([], 900), 0);
  assert.equal(dialogGrowth([d(45, 855, 771)], 900), 771);
  assert.equal(dialogGrowth([d(-340.5, 1240.5, 0)], 900), 681);
  assert.equal(dialogGrowth([d(110, 1691, 0)], 1801), 0);
  assert.equal(dialogGrowth([d(10, 890, 1)], 900), 0);
  assert.equal(dialogGrowth([d(0, 900, 20), d(-5, 905, 0)], 900), 20);
  // округление вверх и граница погрешности
  assert.equal(dialogGrowth([d(0, 900, 1.2)], 900), 2);
  assert.equal(dialogGrowth([d(0, 900.4, 0)], 900), 0);
  assert.equal(dialogGrowth([d(0, 902.1, 0)], 900), 3);
});

/** Фейковый page: измерения из очереди (кончилась — повторяется последнее), вызовы setViewportSize пишутся. */
function fitPage(queue) {
  const sizes = [];
  const evaluated = [];
  let i = 0;
  const page = {
    sizes,
    evaluated,
    evaluate: async (fn, arg) => {
      evaluated.push(fn);
      if (fn !== measureDialogs) return undefined;
      assert.equal(arg, DIALOG_SELECTOR);
      const item = queue[Math.min(i, queue.length - 1)];
      i++;
      return item.map(([top, bottom, overflow]) => ({ top, bottom, overflow }));
    },
    setViewportSize: async (size) => {
      sizes.push(size);
    },
  };
  return page;
}

const FIT_CASES = [
  { name: "A: рост окна по раундам", queue: [[[45, 855, 771]], [[40, 1587, 34]], [[110, 1691, 0]]], heights: [1719, 1801], result: { height: 1801, capped: false } },
  { name: "B: диалог без max-h", queue: [[[-340.5, 1240.5, 0]], [[24, 1605, 0]]], heights: [1629], result: { height: 1629, capped: false } },
  { name: "C: потолок", queue: [[[0, 900, 5000]]], heights: [5948, 8000], result: { height: 8000, capped: true } },
  { name: "D: нет диалогов", queue: [[]], heights: [], result: { height: 900, capped: false } },
];

for (const c of FIT_CASES) {
  test(`fitDialogs ${c.name}`, async () => {
    const page = fitPage(c.queue);
    const result = await fitDialogs(page, { width: 1440, height: 900 });
    assert.deepEqual(result, c.result);
    assert.deepEqual(page.sizes.map((s) => s.height), c.heights);
    assert.ok(page.sizes.every((s) => s.width === 1440));
    // каждый раунд: сначала доводим анимации, затем замер; после смены размера — два кадра
    assert.equal(page.evaluated[0], finishAnimations);
    assert.equal(page.evaluated[1], measureDialogs);
    if (c.heights.length > 0) assert.ok(page.evaluated.includes(waitFrames));
  });
}

test("fitDialogs: потолок высоты MAX_HEIGHT — 8000", () => {
  assert.equal(MAX_HEIGHT, 8000);
});

test("fitDialogs: рост останавливается после шести раундов", async () => {
  const page = fitPage([[[0, 0, 10]]]);
  assert.deepEqual(await fitDialogs(page, { width: 800, height: 600 }), { height: 948, capped: false });
  assert.equal(page.evaluated.filter((fn) => fn === measureDialogs).length, 6);
  assert.deepEqual(page.sizes.map((size) => size.height), [658, 716, 774, 832, 890, 948]);
});

test("fitDialogs: окно выше потолка не сужается", async () => {
  const page = fitPage([[[0, 100, 500]]]);
  assert.deepEqual(await fitDialogs(page, { width: 800, height: 9000 }), { height: 9000, capped: true });
  assert.deepEqual(page.sizes, []);
});

/** Элемент-заглушка: прямоугольник, overflow-y, scrollHeight/clientHeight и потомки. */
function el({ top = 0, bottom = 0, width = 100, overflowY = "visible", scrollHeight = 0, clientHeight = 0, children = [] } = {}) {
  const flat = (nodes) => nodes.flatMap((n) => [n, ...flat(n.children)]);
  return {
    children,
    style: { overflowY },
    scrollHeight,
    clientHeight,
    getBoundingClientRect: () => ({ top, bottom, width, height: bottom - top }),
    querySelectorAll: (selector) => (selector === "*" ? flat(children) : []),
  };
}

/** Исходник функции — в vm с заданными глобалами: замыкание на модуль дало бы ReferenceError, как в браузере. */
function inBrowser(fn, globals) {
  return vm.runInNewContext(`(${fn.toString()})`, { ...globals });
}

test("measureDialogs: прямоугольник и переполнение по элементу и потомкам с overflow-y auto|scroll", () => {
  const dialog = el({
    top: 45,
    bottom: 855,
    overflowY: "hidden",
    scrollHeight: 5000,
    clientHeight: 100,
    children: [
      el({ overflowY: "auto", scrollHeight: 900, clientHeight: 129, children: [el({ overflowY: "scroll", scrollHeight: 300, clientHeight: 280 })] }),
      el({ overflowY: "visible", scrollHeight: 999, clientHeight: 1 }),
    ],
  });
  const hidden = el({ top: 0, bottom: 0, width: 0, overflowY: "auto", scrollHeight: 100, clientHeight: 1 });
  const selectors = [];
  const styleOf = (node) => ({ overflowY: node.style.overflowY });
  const measure = inBrowser(measureDialogs, {
    document: { querySelectorAll: (s) => (selectors.push(s), [dialog, hidden]) },
    getComputedStyle: styleOf,
  });
  const result = JSON.parse(JSON.stringify(measure(DIALOG_SELECTOR)));
  assert.deepEqual(selectors, [DIALOG_SELECTOR]);
  assert.deepEqual(result, [{ top: 45, bottom: 855, overflow: 771 + 20 }]);

  // сам элемент с overflow-y auto тоже считается
  const self = el({ top: 0, bottom: 600, overflowY: "auto", scrollHeight: 640, clientHeight: 600 });
  const measureSelf = inBrowser(measureDialogs, { document: { querySelectorAll: () => [self] }, getComputedStyle: styleOf });
  assert.deepEqual(JSON.parse(JSON.stringify(measureSelf("x"))), [{ top: 0, bottom: 600, overflow: 40 }]);

  // нет диалогов — пустой список
  const none = inBrowser(measureDialogs, { document: { querySelectorAll: () => [] }, getComputedStyle: styleOf });
  assert.deepEqual(JSON.parse(JSON.stringify(none("x"))), []);
});

test("finishAnimations: конечные доводит до конца, бесконечные и упавшие не ломают", () => {
  const finished = [];
  const anim = (name, iterations, { throws = false, noEffect = false } = {}) => ({
    effect: noEffect ? null : { getComputedTiming: () => ({ iterations }) },
    finish() {
      if (throws) throw new Error("не завершается");
      finished.push(name);
    },
  });
  const finish = inBrowser(finishAnimations, {
    Infinity,
    document: {
      getAnimations: () => [anim("once", 1), anim("loop", Infinity), anim("throws", 2, { throws: true }), anim("noeffect", 0, { noEffect: true })],
    },
  });
  finish();
  assert.deepEqual(finished, ["once", "noeffect"]);
});

test("waitFrames: разрешается после двух requestAnimationFrame", async () => {
  let frames = 0;
  const wait = inBrowser(waitFrames, {
    Promise,
    requestAnimationFrame: (cb) => {
      frames++;
      setImmediate(cb);
    },
  });
  await wait();
  assert.equal(frames, 2);
});

test("runShots: свой сервер — пути, опции контекста, url в goto, ожидание, снимок, stop и close по одному разу", async (t) => {
  const { repo, project } = projectFixture(t);
  const shotsRoot = path.join(project.uiLocal, "shots");
  const dir = path.join(shotsRoot, "users-final");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "old.png"), "old");
  const excludeFile = path.join(repo.root, ".git", "info", "exclude");
  assert.equal(fs.readFileSync(excludeFile, "utf8").includes("/app/.ui-local/"), false);

  const { log, deps, order, server, warns } = shotsFixture();
  const result = await runShots(project, { route: "users/final" }, deps);

  assert.equal(result.dir, dir);
  assert.deepEqual(result.files, ["1440-light.png", "1440-dark.png", "400-light.png"].map((f) => path.join(dir, f)));
  assert.deepEqual(fs.readdirSync(dir).sort(), ["1440-dark.png", "1440-light.png", "400-light.png"], "old.png должен исчезнуть");
  assert.ok(fs.readFileSync(excludeFile, "utf8").split(/\r?\n/).includes("/app/.ui-local/"));

  assert.deepEqual(log.contexts, [
    { viewport: { width: 1440, height: 900 }, colorScheme: "light", deviceScaleFactor: 1 },
    { viewport: { width: 1440, height: 900 }, colorScheme: "dark", deviceScaleFactor: 1 },
    { viewport: { width: 400, height: 860 }, colorScheme: "light", deviceScaleFactor: 1 },
  ]);
  assert.deepEqual(log.gotos, FIXTURE_TABLE.map((r) => [r[5], { waitUntil: "load" }]));
  const wait = ["[data-ui-ready], [data-ui-missing]", { state: "attached", timeout: READY_TIMEOUT_MS }];
  assert.deepEqual(log.waits, [wait, wait, wait]);
  assert.deepEqual(log.screenshots, result.files.map((p) => ({ path: p, fullPage: true, animations: "disabled" })));
  assert.deepEqual(log.viewports, [], "диалогов нет — размер окна не меняется");

  assert.deepEqual(order, ["loadPlaywright", "startServer"]);
  assert.equal(server.starts, 1);
  assert.equal(server.stops, 1);
  assert.equal(log.launches, 1);
  assert.equal(log.browserCloses, 1);
  assert.equal(log.contextCloses, 3);
  assert.deepEqual(warns, []);
});

test("runShots: --states — шесть снимков, состояния только на первом пресете", async (t) => {
  const { project } = projectFixture(t);
  const { deps, log } = shotsFixture();
  const result = await runShots(project, { route: "users/final", states: true }, deps);
  assert.deepEqual(result.files.map((f) => path.basename(f)), [...FIXTURE_TABLE, ...FIXTURE_STATES_TABLE].map((r) => r[0]));
  assert.deepEqual(log.gotos.map((g) => g[0]), [...FIXTURE_TABLE, ...FIXTURE_STATES_TABLE].map((r) => r[5]));
});

test("runShots: свой проект — пресет и readySelector из project.json, ?theme и ?state, colorScheme", async (t) => {
  const { project } = projectFixture(t, { name: "mine", projects: MINE });
  const { deps, log } = shotsFixture();
  const result = await runShots(project, { route: "users/final", states: true }, deps);
  assert.deepEqual(result.files.map((f) => path.basename(f)), ["m.png", "m-empty.png"]);
  assert.deepEqual(log.contexts, [
    { viewport: { width: 375, height: 700 }, colorScheme: "dark", deviceScaleFactor: 1 },
    { viewport: { width: 375, height: 700 }, colorScheme: "dark", deviceScaleFactor: 1 },
  ]);
  assert.deepEqual(log.gotos.map((g) => g[0]), [
    `http://${IPV4_LOOPBACK}:5173/users/final?theme=dark`,
    `http://${IPV4_LOOPBACK}:5173/users/final?theme=dark&state=empty`,
  ]);
  assert.ok(log.waits.every((w) => w[0] === "#root > *, [data-ui-missing]"));
});

test("runShots: --url — fetch вместо сервера, база берётся из адреса, stop не зовётся", async (t) => {
  const { project } = projectFixture(t);
  const { pw, log } = fakePlaywright();
  const fetched = [];
  const { deps, order, server } = makeDeps({ pw, fetchImpl: async (url, options) => (fetched.push([url, options]), { status: 200 }) });
  const result = await runShots(project, { route: "users/final", url: `http://${IPV4_LOOPBACK}:5199/ui/` }, deps);
  assert.equal(result.files.length, 3);
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0][0], `http://${IPV4_LOOPBACK}:5199/ui/`);
  assert.ok(fetched[0][1].signal instanceof AbortSignal);
  assert.equal(log.gotos[0][0], `http://${IPV4_LOOPBACK}:5199/ui/users/final?theme=light`);
  assert.deepEqual(order, ["loadPlaywright", "fetch"]);
  assert.equal(server.starts, 0);
  assert.equal(server.stops, 0);
  assert.equal(log.browserCloses, 1);
});

const REMOTE_FAILURES = [
  ["HTTP 500", async () => ({ status: 500 }), /Сервер http:\/\/127\.0\.0\.1:5199\/ не отвечает 200: .*500/],
  ["fetch упал", async () => { throw new Error(`connect ECONNREFUSED ${IPV4_LOOPBACK}:5199\nstack`); },
    /не отвечает 200: connect ECONNREFUSED 127\.0\.0\.1:5199$/],
];

for (const [label, fetchImpl, diagnostic] of REMOTE_FAILURES) {
  test(`runShots: внешний сервер недоступен (${label})`, async (t) => {
    const { project } = projectFixture(t);
    const { deps, order, server, log } = shotsFixture({}, { fetchImpl });
    const url = `http://${IPV4_LOOPBACK}:5199/`;
    await rejectsUi(runShots(project, { route: "users/final", url }, deps), 1, diagnostic);
    assert.deepEqual(order, ["loadPlaywright", "fetch"]);
    assert.equal(server.starts, 0);
    assert.equal(log.launches, 0);
    assert.ok(!fs.existsSync(project.uiLocal));
  });
}

/** runShots без годного playwright-core: код 2, ни сервера, ни каталога. */
async function assertNoPlaywright(project, pkgDir) {
  const { deps, order, server } = makeDeps({ loadImpl: () => loadPlaywright(pkgDir) });
  await rejectsUi(runShots(project, { route: "users/final" }, deps), 2, /install\.py --apply/);
  assert.deepEqual(order, []);
  assert.equal(server.starts, 0);
  assert.equal(fs.existsSync(project.uiLocal), false);
}

test("runShots: нет годного Playwright — ни сервера, ни fetch, ни каталога", async (t) => {
  const { project } = projectFixture(t);
  const empty = tempDir(t);
  await assertNoPlaywright(project, empty);
  await assertNoPlaywright(project, makeFakePackage(t, "1.61.1").base);
  const { deps, order } = makeDeps({ loadImpl: () => loadPlaywright(empty) });
  await rejectsUi(runShots(project, { route: "users/final", url: `http://${IPV4_LOOPBACK}:5199/` }, deps), 2, /install\.py --apply/);
  assert.deepEqual(order, []);
});

test("runShots: плохой маршрут — код 2 до загрузки playwright", async (t) => {
  const { project } = projectFixture(t);
  const { deps, order } = makeDeps({ pw: fakePlaywright().pw });
  await rejectsUi(runShots(project, { route: "/users/final" }, deps), 2, /ведущего слэша/);
  assert.deepEqual(order, []);
});

test("runShots: не готов за 15 с — в тексте селектор, url и три первых pageerror", async (t) => {
  const { project } = projectFixture(t);
  const timeout = Object.assign(new Error("Timeout 15000ms exceeded.\nCall log:\n  - waiting"), { name: "TimeoutError" });
  const { deps } = shotsFixture({ waitFail: () => timeout, pageErrors: ["e1", "e2 \nвторая строка", "e3", "e4"] });
  const result = runShots(project, { route: "users/final" }, deps);
  await rejectsUi(result, 1, /Макет не готов за 15 с/);
  const err = await result.catch((e) => e);
  assert.ok(err.message.includes("[data-ui-ready], [data-ui-missing]"), err.message);
  assert.ok(err.message.includes(`http://${IPV4_LOOPBACK}:5173/users/final?theme=light`), err.message);
  assert.ok(err.message.includes("Timeout 15000ms exceeded."), err.message);
  assert.ok(err.message.includes("e1 | e2 | e3"), err.message);
  assert.equal(err.message.includes("e4"), false);
  assert.equal(err.message.includes("Call log"), false);
});

const SHOT_FAILURES = [
  ["макет не найден", { missing: true }, /^Макет не найден: users\/final$/, 0, 1, 1],
  ["второй снимок не готов", { waitFail: (n) => n === 2 ? Object.assign(new Error("Timeout 15000ms exceeded."), { name: "TimeoutError" }) : null },
    /не готов за 15 с/, 1, 2, 1],
  ["страница не открылась", { gotoError: new Error("net::ERR_CONNECTION_REFUSED\nCall log") },
    /Страница не открылась: http:\/\/127\.0\.0\.1:5173\/users\/final\?theme=light\nПричина: net::ERR_CONNECTION_REFUSED$/, 0, 1, 1],
  ["браузер не запустился", { launchError: new Error("Executable doesn't exist at C:\\x\\chrome.exe\nLooks like Playwright") },
    /^Браузер не запустился \(браузеры не качать; проверь install\.py --apply\)\. Причина: Executable doesn't exist at C:\\x\\chrome\.exe$/, 0, 0, 0],
];

for (const [label, browser, diagnostic, screenshots, contexts, closes] of SHOT_FAILURES) {
  test(`runShots: ${label} — код 1 и очистка результата`, async (t) => {
    const { project } = projectFixture(t);
    const { deps, server, log } = shotsFixture(browser);
    await rejectsUi(runShots(project, { route: "users/final" }, deps), 1, diagnostic);
    assert.ok(!fs.existsSync(path.join(project.uiLocal, "shots", "users-final")));
    assert.equal(server.stops, 1);
    assert.deepEqual([log.screenshots.length, log.contextCloses, log.browserCloses], [screenshots, contexts, closes]);
  });
}

test("runShots: сервер не стартовал — ошибка пробрасывается, каталога нет", async (t) => {
  const { project } = projectFixture(t);
  const { deps, log } = shotsFixture();
  deps.startServer = async () => {
    throw new UiError("порт занят", 1);
  };
  await rejectsUi(runShots(project, { route: "users/final" }, deps), 1, /порт занят/);
  assert.equal(log.launches, 0);
  assert.equal(fs.existsSync(project.uiLocal), false);
});

test("runShots: ошибки browser.close и server.stop глотаются, результат возвращается", async (t) => {
  const { project } = projectFixture(t);
  const { deps, server, log } = shotsFixture({ browserCloseError: new Error("уже закрыт") }, { stopError: new Error("не остановился") });
  const result = await runShots(project, { route: "users/final" }, deps);
  assert.equal(result.files.length, 3);
  assert.equal(log.browserCloses, 1);
  assert.equal(server.stops, 1);
});

test("runShots: диалог выше потолка — предупреждение по каждому такому снимку, окно доходит до 8000", async (t) => {
  const { project } = projectFixture(t);
  const { deps, warns, log } = shotsFixture({ measure: [{ top: 0, bottom: 900, overflow: 5000 }] });
  await runShots(project, { route: "users/final" }, deps);
  assert.deepEqual(warns, [
    "предупреждение: 1440-light.png: диалог выше 8000 px, снимок обрезан",
    "предупреждение: 1440-dark.png: диалог выше 8000 px, снимок обрезан",
    "предупреждение: 400-light.png: диалог выше 8000 px, снимок обрезан",
  ]);
  assert.deepEqual(log.viewports.map((s) => s.height), [5948, 8000, 5948, 8000, 5948, 8000]);
  assert.equal(log.screenshots.length, 3);
});

test("run — обёртка над runShots: те же аргументы шва, без deps грузит playwright-core пакета", async (t) => {
  const { project } = projectFixture(t);
  // без deps run идёт по умолчаниям: пакет ui без node_modules/playwright-core -> код 2; с ним (ставит install.py) -> дальше сервер.
  // Гарантированно проверяем только сигнатуру и ранний отказ маршрута.
  await rejectsUi(run(project, { route: "users" }), 2, /два сегмента/);
  await rejectsUi(run(project, {}), 2);
});

test("report: путь на строку, последней — «Снято <n>: <каталог>», в конце перевод строки", () => {
  assert.equal(report({ dir: "/d", files: ["/d/a.png", "/d/b.png"] }), "/d/a.png\n/d/b.png\nСнято 2: /d\n");
  assert.equal(report({ dir: "/d", files: [] }), "Снято 0: /d\n");
});

test("cli: успех — отчёт в stdout, код 0; --url и --states доходят до runShots", async (t) => {
  const { repo, project } = projectFixture(t);
  const { deps, log } = shotsFixture();
  let out = "";
  deps.write = (text) => {
    out += text;
  };
  const code = await cli(["users/final", "--states", "--url", `http://${IPV4_LOOPBACK}:5199`, "--project", "my-app"], { cwd: repo.root, deps, projectsDir: FIXTURE_PROJECTS });
  assert.equal(code, 0);
  const dir = path.join(project.uiLocal, "shots", "users-final");
  const lines = out.split("\n");
  assert.equal(lines.at(-1), "");
  assert.equal(lines.at(-2), `Снято 6: ${dir}`);
  assert.equal(lines.length, 8);
  assert.equal(lines[0], path.join(dir, "1440-light.png"));
  assert.equal(log.gotos[0][0], `http://${IPV4_LOOPBACK}:5199/users/final?theme=light`);
});

test("cli: проект по --project из projectsDir", async (t) => {
  const { repo, project, projectsDir } = projectFixture(t, { name: "mine", projects: MINE });
  const { deps, log } = shotsFixture();
  let out = "";
  deps.write = (text) => { out += text; };
  assert.equal(await cli(["users/final", "--project=mine"], { cwd: repo.root, projectsDir, deps }), 0);
  assert.ok(out.endsWith(`m.png\nСнято 1: ${path.join(project.uiLocal, "shots", "users-final")}\n`), out);
  assert.equal(log.contexts[0].colorScheme, "dark");
});
