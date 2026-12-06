// serve для framework "astro": dev-сервер Astro проекта (`astro dev` из его node_modules, отдельный процесс)
// с интеграцией оснастки (astro-integration.mjs). astro.config проекта не правится: serve пишет свой конфиг
// .ui-local/_ui/astro.config.mjs — конфиг проекта + withHarness — и передаёт его флагом --config.
// Способ выбран стабильный: CLI `astro dev --config` и Integration API (injectRoute, injectScript); программный
// dev() из astro помечен @experimental, Container API не гидратирует острова в браузере.
//
// Раскладка <frontRoot>/.ui-local/ — как у React (layout.mjs), отличия:
//   <фича>/<вариант>.astro   макет: страница без пропсов из настоящих компонентов проекта, острова с client:*;
//                            _*.astro и *.test.astro макетами не считаются (имя не проходит SEGMENT_RE).
//   _ui/astro.config.mjs     конфиг для --config; _ui/index.astro, _ui/missing.astro — список и «не найден»;
//   _ui/state.ts             MOCK_STATES и useMockState(url?): на странице — useMockState(Astro.url), в острове
//                            без аргумента читает адрес окна; неизвестное и пустое значение — "ready";
//   _ui/local.css            как у React; подключается в каждую страницу (injectScript page-ssr);
//   _ui/vite-cache/, _ui/astro-cache/   кэши vite и Astro.
//   Макеты собираются при старте: новый макет виден после перезапуска serve (shots поднимает сервер сам).
//   Astro пишет в каталог фронта .astro/ (типы) — как при любом `astro dev`; в шаблоне Astro он в .gitignore.
//
// Контракт адреса и готовности — общий (serve.mjs); data-ui-ready — после load и гидратации островов.
//
// API: startAstroServer(project, { port, host }, deps?) -> { url, stop }; deps.spawn — только для тестов.

import { IPV4_LOOPBACK } from "./common.mjs";
import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { LISTENING } from "./astro-integration.mjs";
import { RESERVED, SEGMENT_RE, uiLocalPaths, writeUiLocalFiles } from "./layout.mjs";
import { UiError } from "./project.mjs";
import { checkPort, findPackage, linkedNodeModules, probePort, renderLocalCss, renderAstroState, themeScriptLines } from "./serve-shared.mjs";

/** Потолок ожидания метки порта от astro dev. */
export const START_TIMEOUT_MS = 60000;
/** Порядок поиска конфига проекта — как у Astro (astro.config.*). */
const ASTRO_CONFIGS = ["mjs", "js", "ts", "mts", "cjs", "cts"].map((ext) => `astro.config.${ext}`);
const INTEGRATION_URL = pathToFileURL(path.join(import.meta.dirname, "astro-integration.mjs")).href;
const HEADER = "Служебный файл оснастки ui: serve перезаписывает его при каждом старте. Руками не правь.";
const TAIL_LINES = 20;

const posix = (file) => file.split(path.sep).join("/");
const jsLiteral = (value) => JSON.stringify(value, null, 2);

/** Макеты .astro -> [{ route, file }] по маршруту; фича не из RESERVED, имена — SEGMENT_RE. */
export function listAstroMocks(project) {
  const root = project.uiLocal;
  const entries = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  const mocks = [];
  for (const feature of entries(root)) {
    if (!feature.isDirectory() || !SEGMENT_RE.test(feature.name) || RESERVED.includes(feature.name)) continue;
    for (const file of entries(path.join(root, feature.name))) {
      const variant = file.name.slice(0, -".astro".length);
      if (!file.isFile() || !file.name.endsWith(".astro") || !SEGMENT_RE.test(variant)) continue;
      mocks.push({ route: `${feature.name}/${variant}`, file: path.join(root, feature.name, file.name) });
    }
  }
  return mocks.sort((a, b) => (a.route < b.route ? -1 : a.route > b.route ? 1 : 0));
}

/** astro.config.* в каталоге фронта или null. */
export function astroConfigFile(frontRoot) {
  for (const name of ASTRO_CONFIGS) {
    const file = path.join(frontRoot, name);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

export { renderAstroState } from "./serve-shared.mjs";

const PAGE_STYLE = "font-family: system-ui, sans-serif; padding: 24px";

export function renderAstroIndex(project, names) {
  return [
    "---",
    `// ${HEADER}`,
    `const base = ${JSON.stringify(project.base)};`,
    `const names = ${JSON.stringify(names)};`,
    "---",
    '<html lang="ru">',
    '  <head><meta charset="UTF-8" /><title>Макеты</title></head>',
    "  <body>",
    `    <main style="${PAGE_STYLE}">`,
    '      <h1 style="font-size: 18px; margin: 0 0 12px">Макеты</h1>',
    "      {names.length === 0 ? <p>Макетов нет: положи файл в .ui-local/фича/вариант.astro</p> : (",
    "        <ul>{names.map((name) => <li><a href={base + name}>{name}</a></li>)}</ul>",
    "      )}",
    "    </main>",
    "  </body>",
    "</html>",
    "",
  ].join("\n");
}

export function renderAstroMissing(names) {
  return [
    "---",
    `// ${HEADER}`,
    'const route = Astro.url.searchParams.get("route") ?? "";',
    `const names = ${JSON.stringify(names)};`,
    "---",
    '<html lang="ru">',
    '  <head><meta charset="UTF-8" /><title>Макет не найден</title></head>',
    "  <body>",
    `    <main style="${PAGE_STYLE}">`,
    '      <p data-ui-missing>{"Макет не найден: " + route}</p>',
    '      <p>{"Доступные: " + (names.length ? names.join(", ") : "ни одного")}</p>',
    "    </main>",
    "  </body>",
    "</html>",
    "",
  ].join("\n");
}

/** options для withHarness (шапка astro-integration.mjs). */
export function astroOptions(project, mocks) {
  const paths = uiLocalPaths(project);
  const allow = [project.frontRoot, project.repoRoot];
  for (const dir of new Set([project.frontRoot, project.repoRoot])) {
    const real = linkedNodeModules(dir);
    if (real !== null) allow.push(real);
  }
  return {
    base: project.base,
    mocks: mocks.map((mock) => ({ route: mock.route, file: posix(mock.file) })),
    index: posix(path.join(paths.service, "index.astro")),
    missing: posix(path.join(paths.service, "missing.astro")),
    themeScript: themeScriptLines(project).join("\n"),
    localCss: posix(path.join(paths.service, "local.css")),
    viteCache: posix(paths.viteCache),
    astroCache: posix(path.join(paths.service, "astro-cache")),
    allow: [...new Set(allow.map((dir) => posix(path.resolve(dir))))],
  };
}

export function renderAstroConfig(project, mocks) {
  const projectConfig = astroConfigFile(project.frontRoot);
  const service = uiLocalPaths(project).service;
  const lines = ["// @ts-nocheck", `// ${HEADER}`];
  if (projectConfig !== null) {
    const rel = posix(path.relative(service, projectConfig));
    lines.push(`import project from ${JSON.stringify(rel.startsWith(".") ? rel : `./${rel}`)};`);
  }
  lines.push(
    `import { withHarness } from ${JSON.stringify(INTEGRATION_URL)};`,
    "",
    `export default withHarness(${projectConfig === null ? "{}" : "project"}, ${jsLiteral(astroOptions(project, mocks))});`,
    "",
  );
  return lines.join("\n");
}

/** Служебные файлы astro -> { config, written }; config — абсолютный путь _ui/astro.config.mjs. */
export function writeAstroServiceFiles(project) {
  const mocks = listAstroMocks(project);
  const names = mocks.map((mock) => mock.route);
  const written = writeUiLocalFiles(project, [
    ["_ui/astro.config.mjs", renderAstroConfig(project, mocks)],
    ["_ui/index.astro", renderAstroIndex(project, names)],
    ["_ui/missing.astro", renderAstroMissing(names)],
    ["_ui/state.ts", renderAstroState(project)],
    ["_ui/local.css", renderLocalCss(project)],
  ]);
  return { config: path.join(uiLocalPaths(project).service, "astro.config.mjs"), written };
}

/** bin astro из node_modules проекта (поиск вверх от frontRoot); нет — UiError 2. */
export function resolveAstroBin(frontRoot) {
  const pkgFile = findPackage(path.resolve(frontRoot), "astro");
  const fail = (detail) =>
    new UiError(`astro не найден от ${frontRoot}: поставь зависимости проекта (npm ci в каталоге фронта)${detail}`, 2);
  if (pkgFile === null) throw fail("");
  const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
  const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.astro;
  if (typeof bin !== "string") throw fail(`\nВ ${pkgFile} нет bin astro.`);
  return path.resolve(path.dirname(pkgFile), bin);
}

/** Строки потока по одной; хвост последних TAIL_LINES строк — для текста ошибки. */
function readLines(stream, onLine) {
  let buffer = "";
  stream.setEncoding?.("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    for (const line of lines) onLine(line);
  });
  stream.on("end", () => {
    if (buffer !== "") onLine(buffer);
    buffer = "";
  });
}

/** Сообщения уровня info и debug из stdout astro: в хвост, но не в stderr serve. */
const isChatter = (line) => line.trim() === "" || /"level":"(?:info|debug)"/.test(line) || /^\S*\s*\[vite-plugin-svelte\] no Svelte config found/.test(line);

/**
 * Ждёт метку порта: -> порт. До неё вывод копится (хвост TAIL_LINES строк): выход процесса или таймаут —
 * UiError 1 с этим хвостом; при готовности накопленное, кроме info, уходит в onOutput. После готовности
 * stderr и не-info строки stdout идут в onOutput сразу (ошибки компиляции макета видны в выводе serve).
 */
function waitListening(child, { timeoutMs, onOutput }) {
  return new Promise((resolve, reject) => {
    const tail = [];
    let settled = false;
    const emit = (line, chatter) => {
      if (settled) {
        if (!chatter) onOutput(line);
        return;
      }
      tail.push({ line, chatter });
      if (tail.length > TAIL_LINES) tail.shift();
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const failure = (head) =>
      new UiError(`${head}${tail.length ? `\nВывод astro:\n${tail.map((t) => t.line).join("\n")}` : ""}`, 1);
    const timer = setTimeout(() => finish(reject, failure(`astro dev не ответил за ${timeoutMs / 1000} с`)), timeoutMs);
    readLines(child.stdout, (line) => {
      const marker = line.startsWith(`${LISTENING} `) ? Number(line.slice(LISTENING.length + 1)) : NaN;
      if (!settled && Number.isInteger(marker)) {
        for (const t of tail) if (!t.chatter) onOutput(t.line);
        return finish(resolve, marker);
      }
      emit(line, isChatter(line));
    });
    readLines(child.stderr, (line) => emit(line, false));
    child.once("error", (err) => finish(reject, failure(`astro dev не запустился: ${err?.message ?? err}`)));
    child.once("exit", (code, signal) => finish(reject, failure(`astro dev завершился до готовности (код ${code ?? signal})`)));
  });
}

/** Останов процесса: kill и ожидание exit; уже завершённый — сразу. */
function stopChild(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill();
  });
}

/** Поднимает astro dev проекта с интеграцией оснастки -> { url, stop }; stop() повторно безвреден. */
export async function startAstroServer(project, { port = 0, host = IPV4_LOOPBACK } = {}, deps = {}) {
  checkPort(port);
  const bin = resolveAstroBin(project.frontRoot);
  const chosen = await probePort(port, host);
  const { config } = writeAstroServiceFiles(project);
  // Astro склеивает --config с --root (path.join), поэтому путь — относительный от фронта
  const configArg = posix(path.relative(project.frontRoot, config));
  const args = [bin, "dev", "--root", project.frontRoot, "--config", configArg, "--port", String(chosen), "--host", host];
  const child = (deps.spawn ?? nodeSpawn)(process.execPath, args, {
    cwd: project.frontRoot,
    env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1", ASTRO_DISABLE_UPDATE_CHECK: "true" },
    stdio: ["pipe", "pipe", "pipe"], // stdin держим открытым: его конец — сигнал astro выйти (astro-integration.mjs)
    windowsHide: true,
  });
  const onOutput = deps.onOutput ?? ((line) => process.stderr.write(`${line}\n`));
  let actual;
  try {
    actual = await waitListening(child, { timeoutMs: deps.timeoutMs ?? START_TIMEOUT_MS, onOutput });
  } catch (err) {
    await stopChild(child);
    throw err;
  }
  let closing = null;
  const stop = () => (closing ??= stopChild(child));
  const shownHost = host.includes(":") ? `[${host}]` : host;
  return { url: `http://${shownHost}:${actual}${project.base}`, stop };
}
