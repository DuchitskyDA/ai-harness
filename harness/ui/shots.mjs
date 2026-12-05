// shots — снимки Playwright по набору проекта (harness-ly5f.3).
//
// Раскладка <frontRoot>/.ui-local/ (полностью — в layout.mjs):
//   shots/<slug>/<file>    ЭТО пишет shots; перед съёмкой чистит свой <slug> (parseRoute -> slug =
//                          <фича>-<вариант>). file — из shotPlan(project, { states }). Формат — PNG.
//   Перед первой записью — ensureUiLocal(project).
//
// Контракт serve <-> shots <-> макет:
//   - Адрес макета: <url><фича>/<вариант>?theme=light|dark[&state=<из shots.states>].
//     Неизвестный маршрут — элемент [data-ui-missing] с текстом `Макет не найден: <фича>/<вариант>`.
//   - Тему страница ставит сама из ?theme (index.html до entry): shots тему через localStorage не
//     трогает, а снимает с colorScheme, равной theme пресета. shots ждёт
//     `<readySelector>, [data-ui-missing]` (состояние attached). После монтирования макета entry
//     ставит data-ui-ready на <html>.
//   - Состояния — только на первом пресете (shotPlan): `<первый>-<состояние>.png`, ?state=<состояние>.
//
// Диалоги и модалки. Диалог — position: fixed по центру с max-height и внутренней прокруткой; документ
// по высоте равен окну, и fullPage ничего не добавляет. Поэтому перед снимком fitDialogs растит окно
// (viewport) до «переполнение + PAD», пока диалог не станет виден целиком; потолок MAX_HEIGHT.
//
// Playwright — только <каталог shots.mjs>/node_modules/playwright-core (ставит install.py --apply),
// ровно PLAYWRIGHT_VERSION; родительские node_modules и проект не смотрим. serve.mjs и playwright-core
// грузятся лениво: cli.test.mjs импортирует этот файл без них.
//
// API среза:
//   run(project, { route, states = false, url = null }) -> { dir, files }. При url null поднимает свой
//   startServer (serve.mjs) и вызывает stop в finally. route — parseRoute.
//   cli(argv, ctx = {}) — `<фича>/<вариант> [--states] [--url <адрес>] [--mask]`; ctx = { cwd?, projectsDir? };
//   --project через takeProjectFlag. В stdout — абсолютный путь каждого PNG, последней строкой
//   `Снято <n>: <каталог>`. Возвращает код, process.exit не вызывает. (Сверх шва, для тестов:
//   ctx.deps — deps для runShots плюс write(текст) вместо process.stdout.write.)
//   Остальные экспорты — для тестов.
//
// Коды выхода (UiError, печатает cli.mjs): 2 — вызов, маршрут, нет playwright-core или не та версия;
// 1 — сервер по --url не отвечает, браузер не запустился, страница не открылась, макет не найден,
// не готов за READY_TIMEOUT_MS.

import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

import { firstLine, launchBrowser, maskOptions, maskSelectors, parseArgs as parseFlags, isHttpUrl, unknownFlag } from "./common.mjs";
import { ensureUiLocal, parseRoute, shotPlan, uiLocalPaths } from "./layout.mjs";
import { UiError, loadProject, takeProjectFlag } from "./project.mjs";

export const PLAYWRIGHT_VERSION = "1.62.1";
export const DIALOG_SELECTOR = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]';
export const READY_TIMEOUT_MS = 15000;
/** Запас под диалог сверх переполнения, px. */
export const PAD = 48;
/** Потолок высоты окна при подгонке под диалог, px. */
export const MAX_HEIGHT = 8000;
export const MAX_ROUNDS = 6;
/** Ожидание ответа уже запущенного сервера (--url), мс. */
export const FETCH_TIMEOUT_MS = 5000;

export const USAGE =
  "Использование: node ~/.harness/ui/cli.mjs shots <фича>/<вариант> [--states] [--url <адрес>] [--mask] [--project <имя>]";

const INSTALL_HINT = "запусти install.py --apply (браузеры не качать)";


// ─── разбор аргументов и план ────────────────────────────────────────────────

/** argv (без --project) -> { route, states, url }. Ошибка вызова — UiError 2 с USAGE. */
export function parseArgs(argv) {
  const fail = (message) => new UiError(`${message}\n${USAGE}`, 2);
  let route = null;
  let states = false;
  let url = null;
  let mask = false;
  parseFlags(argv, {
    values: {
      "--url": (value) => {
        if (!isHttpUrl(value)) throw fail(`--url «${value}»: адрес должен начинаться с http:// или https://.`);
        url = `${value.replace(/\/+$/, "")}/`;
      },
    },
    switches: { "--states": () => { states = true; }, "--mask": () => { mask = true; } },
    missing: () => fail("После --url нужен адрес сервера."),
    onUnknown: unknownFlag(fail),
    positional(arg) {
      if (route !== null) throw fail(`Лишний аргумент «${arg}»: маршрут один.`);
      route = arg;
    },
  });
  if (route === null) throw fail("Нет маршрута.");
  const parsed = parseRoute(route);
  return { route: `${parsed.feature}/${parsed.variant}`, states, url, ...(mask && { mask }) };
}

/** shotPlan + url снимка: <baseUrl>/<фича>/<вариант>?theme=<тема>[&state=<состояние>]. */
export function planShots(project, { route, states = false, baseUrl } = {}) {
  const { feature, variant } = parseRoute(route);
  if (typeof baseUrl !== "string" || baseUrl === "") throw new UiError("planShots: нужен baseUrl.", 2);
  const base = `${baseUrl.replace(/\/+$/, "")}/`;
  return shotPlan(project, { states }).map((item) => {
    const url = new URL(`${feature}/${variant}`, base);
    url.searchParams.set("theme", item.theme);
    if (item.state) url.searchParams.set("state", item.state);
    return { ...item, url: url.toString() };
  });
}

// ─── playwright-core ─────────────────────────────────────────────────────────

/**
 * playwright-core только из <pkgDir>/node_modules: родительские каталоги и проект не смотрим.
 * Нет пакета, не та версия или сбой загрузки — UiError 2.
 */
export function loadPlaywright(pkgDir = import.meta.dirname) {
  const modules = path.join(pkgDir, "node_modules");
  const pkgFile = path.join(modules, "playwright-core", "package.json");
  let version;
  try {
    version = JSON.parse(fs.readFileSync(pkgFile, "utf8")).version;
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw new UiError(`playwright-core не установлен в ${modules} — ${INSTALL_HINT}`, 2);
    }
    throw new UiError(`playwright-core не читается (${pkgFile}): ${firstLine(err)} — ${INSTALL_HINT}`, 2);
  }
  if (version !== PLAYWRIGHT_VERSION) {
    throw new UiError(
      `playwright-core ${version ?? "без версии"} в ${modules}, нужна ${PLAYWRIGHT_VERSION} — ${INSTALL_HINT}`,
      2,
    );
  }
  try {
    return createRequire(path.join(pkgDir, "package.json"))("playwright-core");
  } catch (err) {
    throw new UiError(`playwright-core не загрузился из ${modules}: ${firstLine(err)} — ${INSTALL_HINT}`, 2);
  }
}

// ─── диалоги ─────────────────────────────────────────────────────────────────

/**
 * Сколько px добавить окну высотой height, чтобы диалоги влезли: максимум по диалогам из
 * overflow + вылет сверху + вылет снизу, вверх до целого. ≤1 (погрешность) или пусто — 0.
 */
export function dialogGrowth(dialogs, height) {
  let growth = 0;
  for (const d of dialogs ?? []) {
    const need = d.overflow + Math.max(0, -d.top) + Math.max(0, d.bottom - height);
    if (Number.isFinite(need)) growth = Math.max(growth, need);
  }
  const rounded = Math.ceil(growth);
  return rounded <= 1 ? 0 : rounded;
}

/**
 * Для page.evaluate: замер диалогов -> [{ top, bottom, overflow }]. Берёт элементы с ненулевым
 * прямоугольником; overflow — сумма scrollHeight−clientHeight по элементу и потомкам с
 * overflow-y auto|scroll. Самодостаточна: исполняется в браузере, замыканий нет.
 */
export function measureDialogs(selector) {
  const result = [];
  for (const el of document.querySelectorAll(selector)) {
    const rect = el.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) continue;
    let overflow = 0;
    for (const node of [el, ...el.querySelectorAll("*")]) {
      const overflowY = getComputedStyle(node).overflowY;
      if (overflowY === "auto" || overflowY === "scroll") {
        overflow += Math.max(0, node.scrollHeight - node.clientHeight);
      }
    }
    result.push({ top: rect.top, bottom: rect.bottom, overflow });
  }
  return result;
}

/** Для page.evaluate: довести до конца конечные анимации (открытие диалога и т. п.). */
export function finishAnimations() {
  for (const animation of document.getAnimations()) {
    const iterations = animation.effect?.getComputedTiming?.().iterations;
    if (iterations === Infinity) continue;
    try {
      animation.finish();
    } catch {
      // не завершается (например, ещё не запущена) — снимок с disabled-анимациями всё равно её сбросит
    }
  }
}

/** Для page.evaluate: два requestAnimationFrame — раскладка после смены размера окна. */
export function waitFrames() {
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

/**
 * Растит окно под диалоги: не больше MAX_ROUNDS раундов. -> { height, capped }; capped — упёрлись
 * в MAX_HEIGHT и диалог всё ещё не влезает.
 */
export async function fitDialogs(page, { width, height }) {
  let h = height;
  let capped = false;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    await page.evaluate(finishAnimations);
    const growth = dialogGrowth(await page.evaluate(measureDialogs, DIALOG_SELECTOR), h);
    if (growth === 0) break;
    const next = Math.min(MAX_HEIGHT, h + growth + PAD);
    if (next <= h) {
      capped = true;
      break;
    }
    h = next;
    await page.setViewportSize({ width, height: h });
    await page.evaluate(waitFrames);
    if (h >= MAX_HEIGHT) {
      capped = true;
      break;
    }
  }
  return { height: h, capped };
}

// ─── съёмка ──────────────────────────────────────────────────────────────────

/**
 * Один снимок item (элемент planShots) в dir -> путь PNG. Страница не открылась, макет не найден
 * или не готов за READY_TIMEOUT_MS — UiError 1.
 */
export async function shoot(browser, item, { dir, readySelector, warn = () => {}, mask = [] }) {
  const context = await browser.newContext({
    viewport: { width: item.width, height: item.height },
    colorScheme: item.theme,
    deviceScaleFactor: 1,
  });
  try {
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (err) => pageErrors.push(firstLine(err)));

    try {
      await page.goto(item.url, { waitUntil: "load" });
    } catch (err) {
      throw new UiError(`Страница не открылась: ${item.url}\nПричина: ${firstLine(err)}`, 1);
    }

    const selector = `${readySelector}, [data-ui-missing]`;
    try {
      await page.waitForSelector(selector, { state: "attached", timeout: READY_TIMEOUT_MS });
    } catch (err) {
      const head =
        err?.name === "TimeoutError"
          ? `Макет не готов за ${READY_TIMEOUT_MS / 1000} с`
          : "Ожидание готовности макета прервано";
      const errors = pageErrors.length > 0 ? `\nОшибки страницы: ${pageErrors.slice(0, 3).join(" | ")}` : "";
      throw new UiError(`${head}: ждали «${selector}» на ${item.url}\nПричина: ${firstLine(err)}${errors}`, 1);
    }

    const missing = page.locator("[data-ui-missing]");
    if ((await missing.count()) > 0) {
      const text = String(await missing.first().innerText()).replace(/\s+/g, " ").trim();
      throw new UiError(text || `Макет не найден: ${item.url}`, 1);
    }

    await page.evaluate(() => document.fonts.ready);
    const { capped } = await fitDialogs(page, { width: item.width, height: item.height });
    if (capped) warn(`предупреждение: ${item.file}: диалог выше ${MAX_HEIGHT} px, снимок обрезан`);

    const file = path.join(dir, item.file);
    await page.screenshot({ path: file, fullPage: true, animations: "disabled", ...maskOptions(page, mask) });
    return file;
  } finally {
    try {
      await context.close();
    } catch {
      // закрытие контекста не должно перекрывать исходную ошибку
    }
  }
}

const defaultStartServer = async (project) => (await import("./serve.mjs")).startServer(project);
const defaultWarn = (message) => process.stderr.write(`${message}\n`);

/** deps тестов -> полный набор с умолчаниями. */
function shotsDeps(deps) {
  return {
    startServer: deps.startServer ?? defaultStartServer,
    loadPw: deps.loadPlaywright ?? loadPlaywright,
    doFetch: deps.fetch ?? ((...args) => globalThis.fetch(...args)),
    warn: deps.warn ?? defaultWarn,
  };
}

/** Чужой сервер --url должен ответить 200; иначе UiError 1. */
async function checkUrl(url, doFetch) {
  let status;
  try {
    status = (await doFetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })).status;
  } catch (err) {
    throw new UiError(`Сервер ${url} не отвечает 200: ${firstLine(err)}`, 1);
  }
  if (status !== 200) throw new UiError(`Сервер ${url} не отвечает 200: статус ${status}`, 1);
}

/** Пустой каталог снимков маршрута (старый удаляется целиком). */
function freshShotsDir(project, slug) {
  ensureUiLocal(project);
  const target = path.join(uiLocalPaths(project).shots, slug);
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  fs.mkdirSync(target, { recursive: true });
  return target;
}

/** Закрытие без права на ошибку: исходный результат важнее. */
async function closeQuietly(close) {
  try {
    await close();
  } catch {
    // уже закрыт или упал
  }
}

/**
 * Снимки по набору проекта -> { dir, files }. deps (для тестов): { startServer, loadPlaywright,
 * fetch, warn }. Ошибка после создания каталога снимков — каталог удаляется (недосъёмка хуже её
 * отсутствия: неполный набор выглядел бы готовым).
 */
export async function runShots(project, { route, states = false, url = null, mask = false } = {}, deps = {}) {
  const selectors = mask ? maskSelectors(project) : [];
  const { startServer, loadPw, doFetch, warn } = shotsDeps(deps);

  const parsed = parseRoute(route);
  const pw = await loadPw();

  let server = null;
  let browser = null;
  let dir = null;
  try {
    let baseUrl = url;
    if (url) {
      await checkUrl(url, doFetch);
    } else {
      server = await startServer(project);
      baseUrl = server.url;
    }
    dir = freshShotsDir(project, parsed.slug);
    browser = await launchBrowser(pw);

    const files = [];
    for (const item of planShots(project, { route, states, baseUrl })) {
      files.push(await shoot(browser, item, { dir, readySelector: project.readySelector, warn, mask: selectors }));
    }
    return { dir, files };
  } catch (err) {
    if (dir !== null) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    throw err;
  } finally {
    if (browser !== null) await closeQuietly(() => browser.close());
    if (server !== null) await closeQuietly(() => server.stop());
  }
}

/** { dir, files } -> текст для stdout: путь на строку, последней — `Снято <n>: <каталог>`. */
export function report({ dir, files }) {
  return `${[...files, `Снято ${files.length}: ${dir}`].join("\n")}\n`;
}

export async function run(project, { route, states = false, url = null, mask = false } = {}) {
  return runShots(project, { route, states, url, mask });
}

export async function cli(argv, ctx = {}) {
  const { name, rest } = takeProjectFlag(argv);
  const args = parseArgs(rest);
  const project = loadProject({ cwd: ctx.cwd ?? process.cwd(), name, projectsDir: ctx.projectsDir });
  const deps = ctx.deps ?? {};
  const result = await runShots(project, args, deps);
  (deps.write ?? ((text) => process.stdout.write(text)))(report(result));
  return 0;
}
