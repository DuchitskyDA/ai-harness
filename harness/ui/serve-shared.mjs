import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { RESERVED, uiLocalPaths } from "./layout.mjs";
import { UiError } from "./project.mjs";

const VITE_FUNCTIONS = ["loadConfigFromFile", "mergeConfig", "createServer"];
/** Страница макета: два сегмента под base (как SEGMENT_RE в layout.mjs), слэш в конце необязателен. */
const PAGE_RE = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*\/?$/;
const PAGES_PLUGIN = "harness-ui:pages";

// --- vite из node_modules проекта ---

/** package.json пакета name из node_modules проекта (поиск вверх от dir) или null. */
export function findPackage(dir, name) {
  const req = createRequire(path.join(dir, "package.json"));
  try {
    return req.resolve(`${name}/package.json`);
  } catch (err) {
    // пакет мог не открыть ./package.json в exports; тогда идём по путям поиска сами
    if (err?.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") return null;
  }
  for (const nodeModules of req.resolve.paths(name) ?? []) {
    const file = path.join(nodeModules, ...name.split("/"), "package.json");
    if (fs.existsSync(file)) return file;
  }
  return null;
}

const findVitePackage = (dir) => findPackage(dir, "vite");

/** Точка входа для import: строка -> она; объект -> import (строка или import.default) -> default. */
function pickEntry(node) {
  if (typeof node === "string") return node;
  if (node && typeof node === "object" && !Array.isArray(node)) {
    for (const condition of ["import", "default"]) {
      const found = pickEntry(node[condition]);
      if (found) return found;
    }
  }
  return null;
}

function esmEntry(pkg) {
  const exp = pkg.exports;
  if (typeof exp === "string") return exp;
  if (exp && typeof exp === "object" && !Array.isArray(exp)) {
    const found = pickEntry(Object.hasOwn(exp, ".") ? exp["."] : exp);
    if (found) return found;
  }
  return "dist/node/index.js";
}

/**
 * ESM-модуль пакета name из node_modules проекта (поиск вверх от fromDir) -> { mod, version, file }
 * или null, если пакета нет. Сбой загрузки — исключение как есть.
 */
export async function importProjectPackage(fromDir, name) {
  const pkgFile = findPackage(path.resolve(fromDir), name);
  if (pkgFile === null) return null;
  const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
  const file = path.resolve(path.dirname(pkgFile), esmEntry(pkg));
  const mod = await import(pathToFileURL(file).href);
  return { mod, version: typeof pkg.version === "string" ? pkg.version : null, file };
}

/**
 * vite проекта: поиск вверх от fromDir (монорепо с vite в корне тоже находится).
 * -> { vite, version, file }; нет vite или в нём нет loadConfigFromFile/mergeConfig/createServer — UiError 2.
 */
export async function resolveVite(fromDir) {
  const dir = path.resolve(fromDir);
  const fail = (detail) =>
    new UiError(
      `vite не найден от ${dir}: поставь зависимости проекта (npm ci в каталоге фронта); оснастка vite не ставит` +
        (detail ? `\n${detail}` : ""),
      2,
    );
  const pkgFile = findVitePackage(dir);
  if (pkgFile === null) throw fail();

  let pkg;
  let file;
  let vite;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
    file = path.resolve(path.dirname(pkgFile), esmEntry(pkg));
    vite = await import(pathToFileURL(file).href);
  } catch (err) {
    throw fail(`Не загрузился vite из ${pkgFile}: ${err?.message ?? err}`);
  }
  for (const name of VITE_FUNCTIONS) {
    if (typeof vite[name] !== "function") throw fail(`В ${file} нет ${name}.`);
  }
  return { vite, version: typeof pkg.version === "string" ? pkg.version : null, file };
}

// --- конфиг ---

/**
 * Плагины проекта -> плоский список без falsy и без плагинов, чей name начинается с любой строки prefixes.
 * Порядок сохраняется; плагин без name остаётся. Массивы и промисы плагинов разворачиваются на любой глубине.
 */
export async function dropPlugins(list, prefixes = []) {
  const wanted = prefixes.filter((p) => typeof p === "string" && p !== "");
  const flat = [];
  const walk = async (items) => {
    for (const raw of items) {
      const item = await raw;
      if (!item) continue;
      if (Array.isArray(item)) await walk(item);
      else flat.push(item);
    }
  };
  await walk(Array.isArray(list) ? list : [list]);
  return flat.filter((p) => !(typeof p.name === "string" && wanted.some((prefix) => p.name.startsWith(prefix))));
}

/** Запрос страницы макета: <base><фича>/<вариант> -> <base>index.html (только GET/HEAD; остальное — как есть). */
export function pageRewrite(base) {
  return (req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD") {
      const raw = req.url ?? "";
      const cut = raw.indexOf("?");
      const pathname = cut === -1 ? raw : raw.slice(0, cut);
      const search = cut === -1 ? "" : raw.slice(cut);
      if (pathname.startsWith(base) && PAGE_RE.test(pathname.slice(base.length))) {
        req.url = `${base}index.html${search}`;
      }
    }
    next();
  };
}

/** Плагин vite: pageRewrite до внутренних middleware (без этого fetch страницы макета вернул бы JS модуля). */
export function pagesPlugin(base) {
  return {
    name: PAGES_PLUGIN,
    configureServer(server) {
      server.middlewares.use(pageRewrite(base));
    },
  };
}

/**
 * Настоящий путь каталога <dir>/node_modules, если он ссылка (junction на Windows, symlink на macOS), иначе null.
 * vite проверяет server.fs.allow по настоящему пути файла, поэтому без него файлы за ссылкой (шрифты) получают 403.
 * Нет каталога или realpath не удался — null.
 */
export function linkedNodeModules(dir) {
  const link = path.join(dir, "node_modules");
  try {
    return fs.lstatSync(link).isSymbolicLink() ? fs.realpathSync.native(link) : null;
  } catch {
    return null;
  }
}

/**
 * Итоговый конфиг vite: конфиг проекта (без test, build и плагинов) + override оснастки.
 * Плагины фильтруются до mergeConfig: он склеивает массивы, а не заменяет.
 * loaded — результат loadConfigFromFile (или null: у проекта нет конфига).
 */
export async function buildViteConfig(vite, project, { loaded, port, host }) {
  const { test: _test, build: _build, plugins, ...rest } = loaded?.config ?? {};
  const kept = await dropPlugins(plugins, project.dropVitePlugins);
  const front = project.frontRoot;
  // по умолчанию vite берёт publicDir и envDir от root, то есть от .ui-local: возвращаем на фронт
  const fromFront = (value, fallback) => (value === false ? false : path.resolve(front, typeof value === "string" ? value : fallback));
  const allow = [front, project.repoRoot, vite.searchForWorkspaceRoot?.(front)]
    .filter((dir) => typeof dir === "string" && dir !== "")
    .map((dir) => path.resolve(dir));
  // node_modules фронта (и корня репо) — ссылка на внешний каталог (worktree с копией владельца): пускаем и настоящий путь
  for (const dir of new Set([front, project.repoRoot])) {
    const real = linkedNodeModules(dir);
    if (real !== null) allow.push(real);
  }

  return vite.mergeConfig(
    { ...rest, plugins: [...kept, pagesPlugin(project.base)] },
    {
      configFile: false,
      root: project.uiLocal,
      base: project.base,
      appType: "spa",
      cacheDir: uiLocalPaths(project).viteCache,
      publicDir: fromFront(rest.publicDir, "public"),
      envDir: fromFront(rest.envDir, "."),
      clearScreen: false,
      logLevel: "warn", // stdout чист: shots читает url первой строкой
      server: { host, port, strictPort: true, open: false, fs: { allow: [...new Set(allow)] } },
    },
  );
}

// --- шаблоны служебных файлов ---

/** Значение из project.json -> литерал JS, безопасный внутри <script>: «<» заменён на \u003c. */
const jsLiteral = (value) => JSON.stringify(value).replaceAll("<", "\\u003c");

/** Скрипт темы до загрузки макета (строки без отступа): ?theme=light|dark -> класс на <html> и localStorage. */
export function themeScriptLines(project) {
  const { className, storageKey, storageValues } = project.theme;
  return [
    "(function () {",
    '  var t = new URLSearchParams(location.search).get("theme");',
    '  if (t !== "light" && t !== "dark") return;',
    `  document.documentElement.classList.toggle(${jsLiteral(className)}, t === "dark");`,
    ...(storageKey == null
      ? []
      : [`  try { localStorage.setItem(${jsLiteral(storageKey)}, ${jsLiteral(storageValues)}[t]); } catch (e) {}`]),
    "})();",
  ];
}

/** index.html макетов; mountId и entry — для svelte (#app, entry.ts), по умолчанию React. */
export function renderIndexHtml(project, { mountId = "root", entry = "/_ui/entry.tsx" } = {}) {
  const script = themeScriptLines(project);
  return [
    "<!doctype html>",
    '<html lang="ru">',
    "  <head>",
    '    <meta charset="UTF-8" />',
    '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
    "    <title>Макеты</title>",
    "    <script>",
    ...script.map((line) => `      ${line}`),
    "    </script>",
    "  </head>",
    "  <body>",
    `    <div id="${mountId}"></div>`,
    `    <script type="module" src="${entry}"></script>`,
    "  </body>",
    "</html>",
    "",
  ].join("\n");
}

const stateHeader = (project) => `// @ts-nocheck
// Служебный файл оснастки ui: serve перезаписывает его при каждом старте. Руками не правь.
export const MOCK_STATES = ${JSON.stringify(project.shots.states)} as const;

export type MockState = "ready" | (typeof MOCK_STATES)[number];

`;

function mockState(astro) {
  const head = astro ? `/** Состояние макета из ?state=...: на странице — useMockState(Astro.url), в острове — без аргумента. Неизвестное — "ready". */
export function useMockState(url?: URL | string): MockState {
  const search = url === undefined ? (globalThis.location?.search ?? "") : new URL(String(url), "http://localhost").search;
` : `/** Состояние макета из ?state=...; неизвестное и пустое значение — "ready". */
export function useMockState(): MockState {
  const search = globalThis.location?.search ?? "";
`;
  return `${head}  const value = new URLSearchParams(search).get("state") ?? "";
  return (MOCK_STATES as readonly string[]).includes(value) ? (value as MockState) : "ready";
}`;
}

/** _ui/state.ts; ext — расширение макета в ключах glob-а. */
export function renderState(project, ext = "tsx") {
  const reserved = JSON.stringify(RESERVED);
  return String.raw`${stateHeader(project)}const RESERVED = ${reserved};
const SEGMENT = /^[a-z0-9][a-z0-9-]*$/;

${mockState(false)}

/** Адрес страницы -> { route, key }: route "<фича>/<вариант>" (или "" для корня), key — ключ glob-а или null. */
export function routeOf(pathname: string, base: string): { route: string; key: string | null } {
  let rest = pathname;
  if (rest.startsWith(base)) rest = rest.slice(base.length);
  else if (rest === base.replace(/\/+$/, "")) rest = "";
  const route = rest.replace(/^\/+|\/+$/g, "");
  if (route === "") return { route, key: null };
  const parts = route.split("/");
  const isMock = parts.length === 2 && parts.every((part) => SEGMENT.test(part)) && !RESERVED.includes(parts[0]);
  return { route, key: isMock ? "../" + parts[0] + "/" + parts[1] + ".${ext}" : null };
}

/** Ключ glob-а -> "<фича>/<вариант>"; null для _*, *.test.${ext}, ../_ui/... и всего, что не макет. */
export function mockName(key: string): string | null {
  const match = /^\.\.\/([^/]+)\/([^/]+)\.${ext}$/.exec(key);
  if (!match || !SEGMENT.test(match[1]) || !SEGMENT.test(match[2]) || RESERVED.includes(match[1])) return null;
  return match[1] + "/" + match[2];
}
`;
}

export function renderAstroState(project) {
  return `${stateHeader(project)}${mockState(true)}\n`;
}

/** Путь от _ui до цели, всегда через `/`. */
function fromService(project, target) {
  return path.relative(uiLocalPaths(project).service, target).split(path.sep).join("/").replaceAll("\\", "/");
}

export function renderLocalCss(project) {
  const { entry, sources, extra } = project.css;
  const lines = [];
  if (entry != null) lines.push(`@import "${fromService(project, path.join(project.frontRoot, entry))}";`);
  for (const source of sources) {
    lines.push(`@source "${fromService(project, path.join(project.frontRoot, source))}";`);
  }
  if (extra != null) {
    const text = fs.readFileSync(path.join(project.projectDir, extra), "utf8").replace(/^\uFEFF/, "");
    lines.push(text.replace(/(?:\r?\n)+$/, ""));
  }
  return `${lines.join("\n")}\n`;
}

/** Пробный listen: порт 0 -> свободный порт; занятый явный порт — UiError 1. */
export function probePort(port, host) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", (err) => {
      if (err?.code === "EADDRINUSE") reject(new UiError(`Порт ${port} занят (${host})`, 1));
      else reject(new UiError(`${port === 0 ? "Нет свободного порта" : `Порт ${port} недоступен`} (${host}): ${err?.code ?? err?.message}`, 1));
    });
    probe.listen(port, host, () => {
      const chosen = probe.address().port;
      probe.close(() => resolve(chosen));
    });
  });
}

/** Неверный порт — UiError 2. */
export function checkPort(port) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new UiError(`Порт «${port}»: нужно целое число от 0 до 65535`, 2);
  }
}
