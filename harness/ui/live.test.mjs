// Тесты live.mjs: браузер и сеть — фейки (как в shots.test.mjs).
import { IPV4_LOOPBACK } from "./common.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { USAGE, liveDir, parseArgs, runLive } from "./live.mjs";
import { measureDialogs } from "./shots.mjs";
import { UiError, loadProject } from "./project.mjs";
import { FIXTURE_PROJECTS, makeRepo } from "./testkit.mjs";

function fakePlaywright({ status = 200 } = {}) {
  const log = { contexts: [], gotos: [], browserCloses: 0 };
  const page = {
    on() {},
    goto: async (url, options) => {
      log.gotos.push([url, options]);
      return { status: () => status };
    },
    waitForSelector: async () => {},
    evaluate: async (fn) => (fn === measureDialogs ? [] : undefined),
    setViewportSize: async () => {},
    screenshot: async (options) => fs.writeFileSync(options.path, "png"),
  };
  const browser = {
    newContext: async (options) => {
      log.contexts.push(options);
      return { newPage: async () => page, close: async () => {} };
    },
    close: async () => {
      log.browserCloses++;
    },
  };
  return { pw: { chromium: { launch: async () => browser } }, log };
}

async function withProject(fn) {
  const repo = makeRepo();
  try {
    return await fn(loadProject({ cwd: repo.root, name: "my-app", projectsDir: FIXTURE_PROJECTS }));
  } finally {
    repo.cleanup();
  }
}

test("runLive: пресеты проекта — viewport, colorScheme, адрес дословно, файлы <имя>-<пресет>.png, close один раз", async () => {
  await withProject(async (project) => {
    const { pw, log } = fakePlaywright();
    const url = `http://${IPV4_LOOPBACK}:8765/a/b?x=1#h`;
    const { dir, files } = await runLive(project, { url, task: "b-1", name: "login-ok" }, { loadPlaywright: async () => pw });
    assert.equal(dir, liveDir(project, "b-1"));
    assert.deepEqual(files.map((f) => path.basename(f)), ["login-ok-1440-light.png", "login-ok-1440-dark.png", "login-ok-400-light.png"]);
    assert.deepEqual(files.map((f) => fs.existsSync(f)), [true, true, true]);
    assert.deepEqual(
      log.contexts.map((c) => [c.viewport.width, c.viewport.height, c.colorScheme, c.deviceScaleFactor]),
      [[1440, 900, "light", 1], [1440, 900, "dark", 1], [400, 860, "light", 1]],
    );
    assert.deepEqual(log.gotos.map((g) => g[0]), [url, url, url]);
    assert.equal(log.browserCloses, 1);
  });
});

test("runLive: статус 500 — код 1, PNG этого запуска удалены, чужое имя в каталоге цело", async () => {
  await withProject(async (project) => {
    const dir = liveDir(project, "b-1");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "other-1440-light.png"), "keep");
    fs.writeFileSync(path.join(dir, "screen-1440-light.png"), "old");
    const { pw, log } = fakePlaywright({ status: 500 });
    await assert.rejects(
      runLive(project, { url: `http://${IPV4_LOOPBACK}:8765/`, task: "b-1" }, { loadPlaywright: async () => pw }),
      (err) => err instanceof UiError && err.code === 1 && /Страница ответила 500/.test(err.message),
    );
    assert.deepEqual(fs.readdirSync(dir), ["other-1440-light.png"]);
    assert.equal(log.browserCloses, 1);
  });
});

const OK_ARGV = ["http://h/", "--task", "b-1"];
const BAD_ARGV = [
  [],
  ["--task", "b-1"],
  ["http://h/", "http://g/", "--task", "b-1"],
  ["ftp://h/", "--task", "b-1"],
  ["http://", "--task", "b-1"],
  ["http://h/"],
  ["http://h/", "--task", "../x"],
  ["http://h/", "--task", "a..b"],
  ["http://h/", "--task", "shots"],
  [...OK_ARGV, "--name", "Bad_Name"],
  [...OK_ARGV, "--wait", ""],
  [...OK_ARGV, "--nope"],
];

for (const argv of BAD_ARGV) {
  test(`parseArgs: плохой вызов ${JSON.stringify(argv)} — код 2 с USAGE`, () => {
    assert.throws(
      () => parseArgs(argv),
      (err) => err instanceof UiError && err.code === 2 && err.message.includes(USAGE),
    );
  });
}

test("parseArgs: --wait со значением", () => {
  assert.deepEqual(parseArgs([...OK_ARGV, "--wait", "[data-ready]"]), { url: "http://h/", task: "b-1", name: "screen", wait: "[data-ready]" });
});

test("runLive --role у задачи-ребёнка: сессия роли из stand.json стенда эпика", async () => {
  await withProject(async (project) => {
    const epicDir = path.join(project.uiLocal, "ep-1");
    fs.mkdirSync(epicDir, { recursive: true });
    const session = path.join(epicDir, "admin.json");
    fs.writeFileSync(session, "{}");
    fs.writeFileSync(path.join(epicDir, "stand.json"), JSON.stringify({ stand: "local", roles: { admin: session } }));
    const { pw, log } = fakePlaywright();
    await runLive(project, { url: `http://${IPV4_LOOPBACK}:8765/`, task: "ep-1.2", role: "admin" }, { loadPlaywright: async () => pw });
    assert.equal(log.contexts[0].storageState, session);
  });
});

test("parseArgs: --audit и --scope разбираются корректно", () => {
  assert.deepEqual(parseArgs([...OK_ARGV, "--audit", "--scope", "[role=dialog]"]), {
    url: "http://h/",
    task: "b-1",
    name: "screen",
    wait: null,
    audit: true,
    scope: "[role=dialog]",
  });
});

test("runLive --audit: сохраняет .audit.json рядом с PNG и предупреждает при дефектах", async () => {
  await withProject(async (project) => {
    const warnings = [];
    const fakeAudit = {
      scopeFound: true,
      horizontalOverflow: { hasOverflow: false, scrollWidth: 1440, innerWidth: 1440 },
      truncated: [{ tag: "p", text: "Обрезано...", deadEnd: true }],
      collapsedNewlines: [],
      summary: { deadEndTruncatedCount: 1, collapsedNewlinesCount: 0, hasHorizontalOverflow: false, hasIssues: true },
    };
    const seenMask = [];
    const { pw } = fakePlaywright();
    const origLaunch = pw.chromium.launch;
    pw.chromium.launch = async () => {
      const browser = await origLaunch();
      const origNewContext = browser.newContext;
      browser.newContext = async (opts) => {
        const ctx = await origNewContext(opts);
        const origNewPage = ctx.newPage;
        ctx.newPage = async () => {
          const page = await origNewPage();
          const origEval = page.evaluate;
          page.evaluate = async (fn, arg) => {
            if (fn === measureDialogs) return [];
            if (typeof fn === "string" && fn.includes("auditDomInPage(")) {
              const match = fn.match(/return auditDomInPage\((.*)\);/);
              const parsed = match ? JSON.parse(match[1]) : {};
              seenMask.push(parsed.maskSelectors ?? []);
              return fakeAudit;
            }
            return origEval(fn, arg);
          };
          return page;
        };
        return ctx;
      };
      return browser;
    };
    const res = await runLive(
      { ...project, verify: { ...project.verify, mask: [".customer"] } },
      { url: `http://${IPV4_LOOPBACK}:8765/`, task: "b-1", name: "bell", audit: true },
      { loadPlaywright: async () => pw, warn: (m) => warnings.push(m) },
    );
    assert.equal(res.auditFiles.length, 3);
    assert.ok(fs.existsSync(res.auditFiles[0]));
    assert.equal(JSON.parse(fs.readFileSync(res.auditFiles[0], "utf8")).summary.deadEndTruncatedCount, 1);
    assert.ok(warnings.some((w) => w.includes("DOM-аудит")));
    assert.deepEqual(seenMask[0], [".customer"]);
  });
});
