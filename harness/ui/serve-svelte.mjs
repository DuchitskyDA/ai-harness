// serve для framework "svelte": макеты .svelte на vite проекта (Svelte 5, @sveltejs/vite-plugin-svelte).
//
// Раскладка <frontRoot>/.ui-local/ — как у React (serve.mjs, layout.mjs), отличия:
//   <фича>/<вариант>.svelte  макет: компонент без пропсов; _*.svelte и *.test.svelte макетами не считаются.
//   index.html               <div id="app">, грузит /_ui/entry.ts.
//   _ui/entry.ts             mount из svelte в #app; после монтирования — data-ui-ready на <html>.
//   _ui/state.ts             те же экспорты, что у React (renderState с расширением svelte).
//   _ui/wrapper.svelte       копия wrapper проекта (обёртка с {@render children()}), и
//   _ui/root.svelte          <Wrapper><Mock /></Wrapper>: контекст обёртки доходит до макета.
//                            При wrapper = null обоих файлов нет, entry монтирует макет напрямую.
//
// Плагины vite (buildViteConfig):
//   - выкидываются плагины SvelteKit (SVELTEKIT_PLUGINS, имена из @sveltejs/kit 3.1.1
//     src/exports/vite/index.js и plugins/*.js), поверх них — dropVitePlugins проекта;
//   - svelte.config.* в каталоге фронта — плагины vite-plugin-svelte проекта выкидываются и ставится
//     svelte({ configFile: <этот файл> }): свой svelte() проекта искал бы конфиг в корне vite (.ui-local);
//   - конфига нет, а vite-plugin-svelte среди плагинов есть (sveltekit() включает его со своими
//     настройками) — он остаётся, второй svelte() не ставится: двойная компиляция .svelte;
//   - иначе — svelte({ configFile: false }) из @sveltejs/vite-plugin-svelte проекта;
//   - алиас $lib -> <frontRoot>/src/lib. #lib (SvelteKit 3) vite берёт из imports package.json фронта.

import fs from "node:fs";
import path from "node:path";

import { writeUiLocalFiles } from "./layout.mjs";
import { UiError } from "./project.mjs";
import { buildViteConfig as baseViteConfig, importProjectPackage, renderIndexHtml, renderLocalCss, renderState } from "./serve-shared.mjs";

/** Префиксы имён плагинов SvelteKit 3.1.1: vite-plugin-sveltekit-{setup,compile,guard,remote,env-vars,...}. */
export const SVELTEKIT_PLUGINS = ["vite-plugin-sveltekit"];
/** Имя-маркер vite-plugin-svelte (src/index.js) и префикс всех его плагинов. */
export const SVELTE_PLUGIN = "vite-plugin-svelte";
const SVELTE_PACKAGE = "@sveltejs/vite-plugin-svelte";
/** Порядок поиска — как knownSvelteConfigNames в vite-plugin-svelte 7. */
const SVELTE_CONFIGS = ["js", "ts", "mjs", "mts"].map((ext) => `svelte.config.${ext}`);

const HEADER = "// Служебный файл оснастки ui: serve перезаписывает его при каждом старте. Руками не правь.";

/** svelte.config.* в каталоге фронта (абсолютный путь) или null. */
export function svelteConfigFile(frontRoot) {
  for (const name of SVELTE_CONFIGS) {
    const file = path.join(frontRoot, name);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

export function renderSvelteEntry(project) {
  const wrapped = project.wrapper != null;
  return String.raw`// @ts-nocheck
${HEADER}
import { flushSync, mount } from "svelte";
import "./local.css";
${wrapped ? 'import Root from "./root.svelte";\n' : ""}import { mockName, routeOf } from "./state";

const modules = import.meta.glob([
  "../*/*.svelte",
  "!../_ui/**",
  "!../*/_*.svelte",
  "!../*/*.test.svelte",
]);
const base = import.meta.env.BASE_URL;
const names = Object.keys(modules).map(mockName).filter((name) => name !== null).sort();
const target = document.getElementById("app");

function node(tag, text, style) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (style) el.style.cssText = style;
  return el;
}

function page(...children) {
  const main = node("main", null, "font-family: system-ui, sans-serif; padding: 24px");
  main.append(...children);
  target.replaceChildren(main);
}

function showIndex() {
  const title = node("h1", "Макеты", "font-size: 18px; margin: 0 0 12px");
  if (names.length === 0) return page(title, node("p", "Макетов нет: положи файл в .ui-local/фича/вариант.svelte"));
  const list = node("ul");
  for (const name of names) {
    const link = node("a", name);
    link.href = base + name;
    const item = node("li");
    item.append(link);
    list.append(item);
  }
  page(title, list);
}

function showMissing(route) {
  const missing = node("p", "Макет не найден: " + route);
  missing.setAttribute("data-ui-missing", "");
  page(missing, node("p", "Доступные: " + (names.length ? names.join(", ") : "ни одного")));
}

const { route, key } = routeOf(location.pathname, base);
const load = key === null ? undefined : modules[key];
if (route === "") {
  showIndex();
} else if (!load) {
  showMissing(route);
} else {
  load().then(({ default: Mock }) => {
    ${wrapped ? "mount(Root, { target, props: { mock: Mock }, intro: false });" : "mount(Mock, { target, intro: false });"}
    flushSync();
    document.documentElement.setAttribute("data-ui-ready", "");
  });
}
`;
}

/** _ui/root.svelte: макет внутри обёртки проекта (только при wrapper). */
export function renderSvelteRoot() {
  return [
    "<!-- Служебный файл оснастки ui: serve перезаписывает его при каждом старте. Руками не правь. -->",
    "<script>",
    '  import Wrapper from "./wrapper.svelte";',
    "  let { mock: Mock } = $props();",
    "</script>",
    "",
    "<Wrapper><Mock /></Wrapper>",
    "",
  ].join("\n");
}

/**
 * Перезаписывает служебные файлы .ui-local для svelte: index.html, _ui/{entry.ts,state.ts,local.css} и при
 * wrapper — _ui/wrapper.svelte (побайтовая копия) и _ui/root.svelte; без wrapper оба удаляются. -> записанные пути.
 */
export function writeServiceFiles(project) {
  const files = [
    ["index.html", renderIndexHtml(project, { mountId: "app", entry: "/_ui/entry.ts" })],
    ["_ui/entry.ts", renderSvelteEntry(project)],
    ["_ui/state.ts", renderState(project, "svelte")],
    ["_ui/local.css", renderLocalCss(project)],
  ];
  const wrapperFiles = ["_ui/wrapper.svelte", "_ui/root.svelte"];
  if (project.wrapper == null) return writeUiLocalFiles(project, files, wrapperFiles);
  files.push(
    ["_ui/wrapper.svelte", fs.readFileSync(path.join(project.projectDir, project.wrapper))],
    ["_ui/root.svelte", renderSvelteRoot()],
  );
  return writeUiLocalFiles(project, files);
}

/** svelte() из @sveltejs/vite-plugin-svelte проекта; нет пакета — UiError 2. */
async function loadSveltePlugin(frontRoot) {
  const fail = (detail) =>
    new UiError(`${SVELTE_PACKAGE} не найден от ${frontRoot}: поставь зависимости проекта (npm ci в каталоге фронта)${detail}`, 2);
  let found;
  try {
    found = await importProjectPackage(frontRoot, SVELTE_PACKAGE);
  } catch (err) {
    throw fail(`\nНе загрузился: ${err?.message ?? err}`);
  }
  if (found === null) throw fail("");
  if (typeof found.mod.svelte !== "function") throw fail(`\nВ ${found.file} нет svelte().`);
  return found.mod.svelte;
}

/** Путь с `/`: так его ждёт алиас vite на любой ОС. */
const posix = (file) => file.split(path.sep).join("/");

/**
 * Конфиг vite для svelte: конфиг React-среза (serve.mjs) с плагинами по правилам шапки и алиасом $lib.
 * loadSveltePlugin(frontRoot) -> svelte — только для тестов.
 */
export async function buildViteConfig(vite, project, { loaded, port, host, loadSveltePlugin: load = loadSveltePlugin }) {
  const configFile = svelteConfigFile(project.frontRoot);
  const drop = [...SVELTEKIT_PLUGINS, ...project.dropVitePlugins, ...(configFile === null ? [] : [SVELTE_PLUGIN])];
  const config = await baseViteConfig(vite, { ...project, dropVitePlugins: drop }, { loaded, port, host });
  if (!config.plugins.some((plugin) => plugin?.name === SVELTE_PLUGIN)) {
    const svelte = await load(project.frontRoot);
    config.plugins.unshift(...[svelte({ configFile: configFile ?? false })].flat());
  }
  return vite.mergeConfig(config, { resolve: { alias: { $lib: posix(path.join(project.frontRoot, "src", "lib")) } } });
}
