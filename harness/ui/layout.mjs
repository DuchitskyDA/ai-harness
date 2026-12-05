// Раскладка <frontRoot>/.ui-local/, исключение каталога из git, маршрут макета и
// план снимков. Общий контракт для срезов serve, shots и compare.
//
//   <фича>/<вариант>.tsx        исполнитель по ui-flow: макет — export default компонента без пропсов;
//                               у framework svelte — .svelte, astro — .astro (serve-svelte.mjs, serve-astro.mjs).
//                               Фича и вариант — ^[a-z0-9][a-z0-9-]*$; фича не из RESERVED.
//   <фича>/прочее               fixtures.ts, _*.tsx, *.test.tsx — фикстуры и общие части, макетами не считаются.
//   index.html, _ui/            serve, перезаписывает при каждом старте: entry.tsx, state.ts, wrapper.tsx,
//                               local.css, vite-cache/. Корень vite — .ui-local.
//   shots/<slug>/<file>         shots (file — из shotPlan); перед съёмкой чистит свой <slug>. PNG.
//   compare/compare-<режим>-<метки через -->.html   compare: страница сравнения.
//   auth/<стенд>.json           stand up: сессия браузера одного стенда (Playwright storageState).
//   <id>/                      stand.json, logs/, run.json, shots/, page.html — stand, validator, page build.
//
// Любой модуль вызывает ensureUiLocal(project) до первой записи в .ui-local.

import fs from "node:fs";
import path from "node:path";

import { UiError, gitCommonDir, normalizeFrontDir } from "./project.mjs";

export const UI_LOCAL = ".ui-local";
/** Имена, занятые под служебное: фичей быть не могут. */
export const RESERVED = ["_ui", "shots", "compare", "auth"];

export const SEGMENT_RE = /^[a-z0-9][a-z0-9-]*$/;

/** Пути внутри <frontRoot>/.ui-local; всё под project.uiLocal. */
export function uiLocalPaths(project) {
  const root = project.uiLocal;
  const service = path.join(root, "_ui");
  return {
    root,
    shots: path.join(root, "shots"),
    compare: path.join(root, "compare"),
    service,
    indexHtml: path.join(root, "index.html"),
    viteCache: path.join(service, "vite-cache"),
  };
}

/** Строка для .git/info/exclude: `/<frontDir>/.ui-local/` (для корня — `/.ui-local/`), только `/`. */
export function excludeLine(frontDir) {
  const front = normalizeFrontDir(frontDir);
  return front === "." ? `/${UI_LOCAL}/` : `/${front}/${UI_LOCAL}/`;
}

/**
 * Ставит исключение в общий .git/info/exclude основного репозитория (из worktree
 * запись тоже идёт туда) и только после этого создаёт каталог .ui-local.
 * Строка ставится один раз: повторный вызов файл не меняет (added=false).
 */
export function ensureUiLocal(project) {
  const line = excludeLine(project.frontDir);
  const excludeFile = path.join(gitCommonDir(project.repoRoot), "info", "exclude");
  fs.mkdirSync(path.dirname(excludeFile), { recursive: true });

  let text = "";
  try {
    text = fs.readFileSync(excludeFile, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  const present = text.split(/\r?\n/).some((l) => l.trimEnd() === line);
  if (!present) {
    const prefix = text !== "" && !text.endsWith("\n") ? "\n" : "";
    fs.appendFileSync(excludeFile, `${prefix}${line}\n`);
  }
  fs.mkdirSync(project.uiLocal, { recursive: true });
  return { dir: project.uiLocal, excludeFile, line, added: !present };
}

/**
 * Служебные файлы svelte и astro: files — [[путь от .ui-local, данные]], removed — пути от .ui-local,
 * которые удаляются (их нет — не ошибка). Путь вне .ui-local — UiError 1. -> записанные абсолютные пути.
 */
export function writeUiLocalFiles(project, files, removed = []) {
  ensureUiLocal(project);
  const root = uiLocalPaths(project).root;
  const target = (rel) => {
    const file = path.resolve(root, rel);
    const back = path.relative(root, file);
    if (back === "" || back.startsWith("..") || path.isAbsolute(back)) throw new UiError(`serve: запись вне ${root}: ${file}`, 1);
    return file;
  };
  const written = [];
  for (const [rel, data] of files) {
    const file = target(rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    written.push(file);
  }
  for (const rel of removed) fs.rmSync(target(rel), { force: true });
  return written;
}

/**
 * Маршрут `<фича>/<вариант>` без ведущего слэша -> { feature, variant, slug },
 * slug = `<фича>-<вариант>`. Всё остальное — UiError 2.
 */
export function parseRoute(raw) {
  const value = typeof raw === "string" ? raw.trim() : "";
  const hint = "Ожидается маршрут <фича>/<вариант> без ведущего слэша, например: users/final";
  if (value === "") throw new UiError(`Пустой маршрут.\n${hint}`, 2);
  if (/:|\\/.test(value) || value.startsWith("/")) {
    throw new UiError(
      `Маршрут «${raw}» похож на путь, а не на маршрут (Git Bash превращает /users/final в путь к Git).\n${hint}`,
      2,
    );
  }
  const parts = value.split("/");
  if (parts.length !== 2) throw new UiError(`Маршрут «${raw}»: нужны ровно два сегмента — фича и вариант.\n${hint}`, 2);
  const [feature, variant] = parts;
  for (const [label, part] of [["фича", feature], ["вариант", variant]]) {
    if (!SEGMENT_RE.test(part)) {
      throw new UiError(`Маршрут «${raw}»: ${label} «${part}» не подходит под ${SEGMENT_RE} (строчные латинские буквы, цифры, дефис).\n${hint}`, 2);
    }
  }
  if (RESERVED.includes(feature)) {
    throw new UiError(`Маршрут «${raw}»: фича «${feature}» зарезервирована под служебное (${RESERVED.join(", ")}).\n${hint}`, 2);
  }
  return { feature, variant, slug: `${feature}-${variant}` };
}

/**
 * План снимков проекта: [{ file, preset, state, width, height, theme }].
 * Пресеты — по порядку (`<name>.png`, state null). С states — затем для каждого
 * состояния первый пресет: `<первый>-<состояние>.png`.
 */
export function shotPlan(project, { states = false } = {}) {
  const { presets, states: stateNames } = project.shots;
  const entry = (preset, state) => ({
    file: `${preset.name}${state ? `-${state}` : ""}.png`,
    preset: preset.name,
    state: state ?? null,
    width: preset.width,
    height: preset.height,
    theme: preset.theme,
  });
  const plan = presets.map((preset) => entry(preset, null));
  if (states) {
    for (const state of stateNames) plan.push(entry(presets[0], state));
  }
  return plan;
}
