// Тесты маски данных при съёмке и live --role (harness-9w7o.14): node --test harness/ui/mask.test.mjs
// Тяжёлое: исключение в design — один тест с настоящим Chromium на page.setContent, без сети и сервера
// (критерий 1 тикета: снимок закрашивает элементы).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { MASK_COLOR, maskOptions, maskSelectors } from "./common.mjs";
import { parseArgs as parseLive, runLive } from "./live.mjs";
import { UiError, loadProject } from "./project.mjs";
import { loadPlaywright, measureDialogs, parseArgs as parseShots, runShots, shoot } from "./shots.mjs";
import { decodePng } from "./visual.mjs";
import { FIXTURE_PROJECTS, makeRepo } from "./testkit.mjs";

const withMask = (project, mask) => ({ ...project, verify: { mask } });

function fakePage(log) {
  return {
    on() {},
    goto: async () => ({ status: () => 200 }),
    waitForSelector: async () => {},
    locator: (selector) => ({ selector, count: async () => 0 }),
    evaluate: async (fn) => (fn === measureDialogs ? [] : undefined),
    setViewportSize: async () => {},
    screenshot: async (options) => {
      log.shots.push(options);
      fs.writeFileSync(options.path, "png");
    },
  };
}

function fakePlaywright() {
  const log = { shots: [], contexts: [] };
  const page = fakePage(log);
  const browser = {
    newContext: async (options) => {
      log.contexts.push(options);
      return { newPage: async () => page, close: async () => {} };
    },
    close: async () => {},
  };
  return { pw: { chromium: { launch: async () => browser } }, browser, log };
}

async function withProject(fn) {
  const repo = makeRepo();
  try {
    return await fn(loadProject({ cwd: repo.root, name: "my-app", projectsDir: FIXTURE_PROJECTS }));
  } finally {
    repo.cleanup();
  }
}

const ITEM = { url: "http://h/a", file: "a.png", width: 100, height: 100, theme: "light" };

test("maskOptions: [] — {}, селекторы — locator на каждый и maskColor #FF00FF", () => {
  const page = { locator: (s) => ({ s }) };
  assert.deepEqual(maskOptions(page, []), {});
  assert.deepEqual(maskOptions(page, [".a", ".b"]), { mask: [{ s: ".a" }, { s: ".b" }], maskColor: MASK_COLOR });
  assert.equal(MASK_COLOR, "#FF00FF");
  assert.throws(() => maskSelectors({}), (err) => err instanceof UiError && err.code === 2 && /verify\.mask/.test(err.message));
  assert.deepEqual(maskSelectors(withMask({}, [".a"])), [".a"]);
});

test("shoot без mask — опции снимка прежние", async () => {
  const { browser, log } = fakePlaywright();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mask-"));
  try {
    await shoot(browser, ITEM, { dir, readySelector: "#r" });
    assert.deepEqual(log.shots[0], { path: path.join(dir, "a.png"), fullPage: true, animations: "disabled" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("shoot с mask — mask и maskColor в screenshot", async () => {
  const { browser, log } = fakePlaywright();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mask-"));
  try {
    await shoot(browser, ITEM, { dir, readySelector: "#r", mask: [".amount"] });
    assert.equal(log.shots[0].mask[0].selector, ".amount");
    assert.equal(log.shots[0].maskColor, "#FF00FF");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runShots --mask без verify.mask — UiError 2, startServer не вызван", async () => {
  await withProject(async (project) => {
    let started = false;
    const deps = { startServer: async () => (started = true), loadPlaywright: async () => fakePlaywright().pw };
    await assert.rejects(
      runShots(project, { route: "users/final", mask: true }, deps),
      (err) => err instanceof UiError && err.code === 2 && /verify\.mask/.test(err.message),
    );
    assert.equal(started, false);
  });
});

test("parseArgs: --mask у shots и live, --role у live; --role без значения — код 2", () => {
  assert.equal(parseShots(["users/final", "--mask"]).mask, true);
  const live = parseLive(["http://h/", "--task", "b-1", "--role", "approver", "--mask"]);
  assert.deepEqual([live.role, live.mask], ["approver", true]);
  assert.throws(() => parseLive(["http://h/", "--task", "b-1", "--role"]), (err) => err instanceof UiError && err.code === 2);
});

function writeStand(project, task, roles) {
  const dir = path.join(project.uiLocal, task);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "stand.json"), JSON.stringify({ roles }));
}

test("runLive --role — storageState из stand.json; неизвестная роль — 2; нет файла сессии — 1", async () => {
  await withProject(async (project) => {
    const session = path.join(project.uiLocal, "b-1", "approver.json");
    writeStand(project, "b-1", { approver: session });
    fs.writeFileSync(session, "{}");
    const { pw, log } = fakePlaywright();
    const deps = { loadPlaywright: async () => pw };
    await runLive(project, { url: "http://h/", task: "b-1", role: "approver" }, deps);
    assert.equal(log.contexts[0].storageState, session);
    await assert.rejects(
      runLive(project, { url: "http://h/", task: "b-1", role: "nobody" }, deps),
      (err) => err.code === 2 && /nobody.*approver/.test(err.message),
    );
    fs.rmSync(session);
    await assert.rejects(
      runLive(project, { url: "http://h/", task: "b-1", role: "approver" }, deps),
      (err) => err.code === 1 && /нет сессии роли approver/.test(err.message),
    );
  });
});

test("runLive без --role — без storageState", async () => {
  await withProject(async (project) => {
    const { pw, log } = fakePlaywright();
    await runLive(project, { url: "http://h/", task: "b-1" }, { loadPlaywright: async () => pw });
    assert.equal(Object.hasOwn(log.contexts[0], "storageState"), false);
  });
});

test("Chromium: под маской #FF00FF, вне — нет", async () => {
  const browser = await loadPlaywright().chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 200, height: 120 } });
    await page.setContent(
      '<body style="margin:0;background:#fff"><div class="amount" style="width:100px;height:50px;background:#000"></div></body>',
    );
    const png = decodePng(await page.screenshot({ ...maskOptions(page, [".amount"]) }));
    const px = (x, y) => Array.from(png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 3));
    assert.deepEqual(px(10, 10), [255, 0, 255]);
    assert.deepEqual(px(150, 100), [255, 255, 255]);
  } finally {
    await browser.close();
  }
});
