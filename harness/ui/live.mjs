// live — снимок живого адреса по набору проекта (harness-mjyt.43).
//
// Раскладка: <frontRoot>/.ui-local/<id>/live/<имя>-<пресет>.png (имя по умолчанию `screen`).
// Перед съёмкой удаляются только PNG этого имени и пресетов плана; остальное в каталоге цело.
// Тема приложения — только через prefers-color-scheme пресета. Без --role вход не используется; с --role
// сессия роли — storageState из .ui-local/<id>/stand.json. --mask закрашивает verify.mask проекта.
// Адрес передаётся в браузер дословно (путь, query, hash). playwright-core и serve.mjs не импортируются
// статически: playwright — loadPlaywright из shots.mjs (ленивая загрузка внутри).
//
// API: cli(argv, ctx = {}) — `<адрес> --task <id> [--name <имя>] [--wait <css>] [--role <роль>] [--mask] [--project <имя>]`;
// ctx = { cwd?, projectsDir?, deps? }; deps = { loadPlaywright, warn, write }. Коды: 2 — вызов, нет
// playwright-core; 1 — страница не открылась/ответила ≥400, не готова, браузер не запустился.

import fs from "node:fs";
import path from "node:path";

import { firstLine, isHttpUrl, launchBrowser, maskOptions, maskSelectors, parseArgs as parseFlags, unknownFlag } from "./common.mjs";
import { formatAuditReport, runDomAudit } from "./dom-audit.mjs";
import { ensureUiLocal, RESERVED, shotPlan } from "./layout.mjs";
import { ROLE_RE, UiError, loadProject, takeProjectFlag } from "./project.mjs";
import { roleSession } from "./stand.mjs";
import { MAX_HEIGHT, READY_TIMEOUT_MS, fitDialogs, loadPlaywright, report } from "./shots.mjs";

export { roleSession };

export const USAGE =
  "Использование: node ~/.harness/ui/cli.mjs live <адрес> --task <id> [--name <имя>] [--wait <css>] [--role <роль>] [--mask] [--audit] [--scope <css>] [--project <имя>]";

const TASK_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

/** argv -> сырые значения флагов и адрес; ошибки разбора — fail(message). */
function collectArgs(argv, fail) {
  const out = { url: null, task: null, name: "screen", wait: null, role: null, mask: false, audit: false, scope: null };
  parseFlags(argv, {
    values: {
      "--task": (value) => { out.task = value; },
      "--name": (value) => { out.name = value; },
      "--wait": (value) => { out.wait = value; },
      "--role": (value) => { out.role = value; },
      "--scope": (value) => { out.scope = value; },
    },
    switches: { "--mask": () => { out.mask = true; }, "--audit": () => { out.audit = true; } },
    missing: (flag) => fail(`После ${flag} нужно значение.`),
    onUnknown: unknownFlag(fail),
    positional(arg) {
      if (out.url !== null) throw fail(`Лишний аргумент «${arg}»: адрес один.`);
      out.url = arg;
    },
  });
  return out;
}

/** argv (без --project) -> { url, task, name, wait }. Ошибка вызова — UiError 2 с USAGE. */
export function parseArgs(argv) {
  const fail = (message) => new UiError(`${message}\n${USAGE}`, 2);
  const { url, task, name, wait, role, mask, audit, scope } = collectArgs(argv, fail);
  if (url === null) throw fail("Нет адреса.");
  if (!isHttpUrl(url)) throw fail(`Адрес «${url}» должен быть http:// или https://.`);
  if (task === null) throw fail("Нет --task.");
  if (!TASK_RE.test(task) || task.includes("..") || RESERVED.includes(task)) {
    throw fail(`--task «${task}»: недопустимый id.`);
  }
  if (!NAME_RE.test(name)) throw fail(`--name «${name}»: нужно ^[a-z0-9][a-z0-9-]*$.`);
  if (role !== null && !ROLE_RE.test(role)) throw fail(`--role «${role}»: нужно ^[a-z][a-z0-9-]*$.`);
  return {
    url,
    task,
    name,
    wait,
    ...(role !== null && { role }),
    ...(mask && { mask }),
    ...(audit && { audit }),
    ...(scope !== null && { scope }),
  };
}

/** <project.uiLocal>/<id>/live */
export function liveDir(project, task) {
  return path.join(project.uiLocal, task, "live");
}

const defaultWarn = (message) => process.stderr.write(`${message}\n`);

async function shootLive(browser, item, { url, wait, file, warn, storageState, selectors, audit, scope, auditFile, auditMaskSelectors }) {
  const context = await browser.newContext({
    viewport: { width: item.width, height: item.height },
    colorScheme: item.theme,
    deviceScaleFactor: 1,
    ...(storageState && { storageState }),
  });
  try {
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (err) => pageErrors.push(firstLine(err)));

    let response;
    try {
      response = await page.goto(url, { waitUntil: "load" });
    } catch (err) {
      throw new UiError(`Страница не открылась: ${url}\nПричина: ${firstLine(err)}`, 1);
    }
    const status = response?.status?.();
    if (typeof status === "number" && status >= 400) {
      throw new UiError(`Страница ответила ${status}: ${url}`, 1);
    }

    if (wait !== null) {
      try {
        await page.waitForSelector(wait, { state: "visible", timeout: READY_TIMEOUT_MS });
      } catch (err) {
        const head =
          err?.name === "TimeoutError"
            ? `Экран не готов за ${READY_TIMEOUT_MS / 1000} с`
            : "Ожидание готовности экрана прервано";
        const errors = pageErrors.length > 0 ? `\nОшибки страницы: ${pageErrors.slice(0, 3).join(" | ")}` : "";
        throw new UiError(`${head}: ждали «${wait}» на ${url}\nПричина: ${firstLine(err)}${errors}`, 1);
      }
    }

    await page.evaluate(() => document.fonts.ready);
    const { capped } = await fitDialogs(page, { width: item.width, height: item.height });
    if (capped) warn(`предупреждение: ${path.basename(file)}: диалог выше ${MAX_HEIGHT} px, снимок обрезан`);
    await page.screenshot({ path: file, fullPage: true, animations: "disabled", ...maskOptions(page, selectors) });
    if (audit) {
      const result = await runDomAudit(page, { scope, maskSelectors: auditMaskSelectors });
      fs.writeFileSync(auditFile, `${JSON.stringify(result, null, 2)}\n`);
      if (result.summary.hasIssues) warn(formatAuditReport(result, path.basename(file)).trimEnd());
    }
    return file;
  } finally {
    try {
      await context.close();
    } catch {
      // закрытие контекста не должно перекрывать исходную ошибку
    }
  }
}

function cleanShotOutputs(dir, plan, name) {
  for (const item of plan) {
    fs.rmSync(path.join(dir, `${name}-${item.preset}.png`), { force: true, maxRetries: 3 });
    fs.rmSync(path.join(dir, `${name}-${item.preset}.audit.json`), { force: true, maxRetries: 3 });
  }
}

async function runLivePlan(browser, plan, ctx) {
  for (const item of plan) {
    const file = path.join(ctx.dir, `${ctx.name}-${item.preset}.png`);
    const auditFile = path.join(ctx.dir, `${ctx.name}-${item.preset}.audit.json`);
    ctx.files.push(file);
    if (ctx.audit) ctx.auditFiles.push(auditFile);
    await shootLive(browser, item, { ...ctx, file, auditFile });
  }
}

/** Снимки живого адреса по пресетам проекта -> { dir, files }. При ошибке PNG этого запуска удаляются. */
export async function runLive(project, opts = {}, deps = {}) {
  const { url, task, name = "screen", wait = null, role = null, mask = false, audit = false, scope = null } = opts;
  const selectors = mask ? maskSelectors(project) : [];
  const auditMaskSelectors = Array.isArray(project.verify?.mask) ? project.verify.mask : [];
  const storageState = role === null ? null : roleSession(project, task, role);
  const pw = await (deps.loadPlaywright ?? loadPlaywright)();
  const warn = deps.warn ?? defaultWarn;
  const plan = shotPlan(project, { states: false });
  const dir = liveDir(project, task);
  const files = [];
  const auditFiles = [];
  let browser = null;
  try {
    ensureUiLocal(project);
    fs.mkdirSync(dir, { recursive: true });
    cleanShotOutputs(dir, plan, name);
    browser = await launchBrowser(pw);
    await runLivePlan(browser, plan, { dir, name, url, wait, warn, storageState, selectors, audit, scope, auditMaskSelectors, files, auditFiles });
    return audit ? { dir, files, auditFiles } : { dir, files };
  } catch (err) {
    for (const file of [...files, ...auditFiles]) fs.rmSync(file, { force: true, maxRetries: 3 });
    throw err;
  } finally {
    await browser?.close?.().catch(() => {});
  }
}

export async function run(project, opts) {
  return runLive(project, opts);
}

export async function cli(argv, ctx = {}) {
  const { name: projectName, rest } = takeProjectFlag(argv);
  const args = parseArgs(rest);
  const project = loadProject({ cwd: ctx.cwd ?? process.cwd(), name: projectName, projectsDir: ctx.projectsDir });
  const deps = ctx.deps ?? {};
  const result = await runLive(project, args, deps);
  (deps.write ?? ((text) => process.stdout.write(text)))(report(result));
  return 0;
}
