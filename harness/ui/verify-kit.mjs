// verify-kit — помощник тестов проекта (harness-9w7o.6). Тесты лежат в <verify.tests>/*.verify.mjs и подключают его
// как "../../../verify-kit.mjs".
//
//   verifyTest({ feature, title, rules, role }, fn)   test() с именем «<фича> › <название> [R-001, R-004]»
//   fn({ page, context, request, urls, as })          as(роль) — новая страница в сессии другой роли
// Сессии ролей и адреса — из $HARNESS_VERIFY_DIR/stand.json (пишет stand up). На красном: verify/<slug>.png и .zip.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { UiError } from "./project.mjs";
import { loadPlaywright as defaultLoadPlaywright } from "./shots.mjs";
import { readStand as readStandFile } from "./stand.mjs";

export const TEST_NAME_RE = /^(.+?) › (.+) \[(R-\d{3,}(?:, R-\d{3,})*)\]$/;
const VIEWPORT = { width: 1440, height: 900 };

/** { feature, title, rules } -> «Фича › Название [R-001, R-004]»; пустые или неверные rules — UiError 2. */
export function testName({ feature, title, rules }) {
  const name = `${feature} › ${title} [${Array.isArray(rules) ? rules.join(", ") : ""}]`;
  if (!TEST_NAME_RE.test(name)) throw new UiError(`тест «${feature} › ${title}»: нужны rules вида ["R-001"], а не ${JSON.stringify(rules)}`, 2);
  return name;
}

/** Имя теста -> { feature, title, rules } или null вне грамматики. */
export function parseTestName(name) {
  const m = TEST_NAME_RE.exec(name);
  return m ? { feature: m[1], title: m[2], rules: m[3].split(", ") } : null;
}

/** Имя файлов снимка и trace: t + 12 знаков sha1 имени. */
export function artifactSlug(name) {
  return `t${createHash("sha1").update(name).digest("hex").slice(0, 12)}`;
}

/** Состояние стенда задачи: { urls, roles, role }. */
export function readStand(dir) {
  const state = readStandFile(path.join(dir, "stand.json"), { required: true });
  return { urls: state.urls ?? {}, roles: state.roles ?? {}, role: state.role };
}

/** Тело теста в браузере роли; на исключении — снимок и trace в <dir>/verify, затем исключение дальше. */
export async function runVerified({ role }, fn, { name, dir, standDir = dir, loadPlaywright = defaultLoadPlaywright }) {
  const stand = readStand(standDir);
  const wanted = role ?? stand.role;
  const known = (r) => {
    if (!Object.hasOwn(stand.roles, r)) throw new UiError(`роль «${r}» не настроена; есть: ${Object.keys(stand.roles).join(", ")}`, 2);
    return r;
  };
  known(wanted);
  const browser = await loadPlaywright().chromium.launch();
  const opened = [];
  const open = async (r) => {
    const context = await browser.newContext({ storageState: stand.roles[known(r)], baseURL: stand.urls.web, viewport: VIEWPORT });
    await context.tracing.start({ screenshots: true, snapshots: true });
    const page = await context.newPage();
    opened.push({ context, page });
    return page;
  };
  try {
    const page = await open(wanted);
    const { context } = opened[0];
    try {
      await fn({ page, context, request: context.request, urls: stand.urls, as: open });
    } catch (err) {
      const lost = await saveFailure(opened, path.join(dir, "verify"), artifactSlug(name));
      if (lost.length > 0 && err instanceof Error) err.message = `${err.message}\n(снимок на красном не сохранён: ${lost.join("; ")})`;
      throw err;
    }
    for (const o of opened) await o.context.tracing.stop();
  } finally {
    for (const o of opened) await o.context.close();
    await browser.close();
  }
}

/** Снимок последней страницы и trace её контекста; остальные trace закрываются без файла.
 * Не бросает: ошибки снимка возвращает списком, чтобы исходная ошибка теста не потерялась. */
async function saveFailure(opened, outDir, slug) {
  const lost = [];
  const attempt = async (what, step) => {
    try {
      await step();
    } catch (e) {
      lost.push(`${what}: ${String(e?.message ?? e).split("\n")[0]}`);
    }
  };
  const last = opened.at(-1);
  await attempt("каталог", () => fs.mkdirSync(outDir, { recursive: true }));
  for (const o of opened) {
    if (o !== last) await attempt("trace", () => o.context.tracing.stop());
  }
  await attempt("screenshot", () => last.page.screenshot({ path: path.join(outDir, `${slug}.png`), fullPage: true }));
  await attempt("trace", () => last.context.tracing.stop({ path: path.join(outDir, `${slug}.zip`) }));
  return lost;
}

/** Тест проекта: имя по грамматике, каталог задачи — из $HARNESS_VERIFY_DIR. */
export function verifyTest(meta, fn) {
  const name = testName(meta);
  return test(name, () => {
    const dir = process.env.HARNESS_VERIFY_DIR;
    if (!dir) throw new UiError("HARNESS_VERIFY_DIR не задан: тесты запускает ui tests-run", 2);
    return runVerified(meta, fn, { name, dir, standDir: process.env.HARNESS_STAND_DIR || dir });
  });
}
