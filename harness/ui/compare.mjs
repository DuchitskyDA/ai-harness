// compare — страница сравнения снимков одним HTML-файлом (harness-ly5f.4).
//
// Раскладка <frontRoot>/.ui-local/ (полностью — в layout.mjs):
//   shots/<slug>/<file>    читает compare: снимки, снятые shots (имена — из shotPlan)
//   compare/compare-<режим>-<метки через -->.html   ЭТО пишет compare: страница сравнения
//   Перед первой записью — ensureUiLocal(project).
//
// API среза:
//   run(project, { mode, dirs, labels = {} }) -> { file, bytes }. mode — "variants" (от 2 до 26 каталогов)
//   или "pair" (ровно 2). labels — { <аргумент-каталог>: <подпись> }. Каталог без `/` и `\` означает
//   uiLocal/shots/<имя> (имя — ^[a-z0-9][a-z0-9-]*$), иначе путь как есть.
//   cli(argv, ctx = {}) — `variants <каталог> <каталог> [...]` и `pair <макет> <финал>
//   [--label <каталог>=<подпись>]`; ctx = { cwd?, projectsDir? }; --project через takeProjectFlag.
//   В stdout — путь HTML, затем `Страница: <байт> байт, колонок <n>`. Возвращает код, process.exit
//   не вызывает; UiError печатает диспетчер.
//   Для страниц с оверлеем увеличения (page.mjs): ZOOM_IMG_ATTRS (в <img>), ZOOM_CSS (в стили; нужны
//   --fg --bg --line --soft --muted), ZOOM_TAIL (один раз в конце <body>).
//   Для тестов: MAX_BYTES, USAGE, defaultLabels(mode, n), parseArgs(argv) -> { mode, dirs, labels },
//   buildPage({ mode, columns, plan = [], maxBytes }) -> строка HTML, диск не трогает.
//
// Решения среза:
//   - Подпись колонки — «Вариант A», «Вариант B», … по позиции аргумента (не больше 26) или «Макет» /
//     «Финал»; свою задаёт --label. Из имени каталога подпись не выводится: slug `<фича>-<вариант>`
//     неразборчив. Имя каталога — только в легенде внизу страницы (оркестратор сопоставляет выбор
//     владельца с каталогом), в figcaption — только подпись.
//   - Строки: сначала файлы shotPlan(project, { states: true }) по порядку, затем незнакомые по алфавиту.
//     Заголовки человеческие: `1440 px · светлая · пусто`.
//   - Файл самодостаточен: картинки — data:URI, ни внешних скриптов и ссылок, ни fetch, ни атрибута style.
//     Число колонок уходит в <style>. Тема артефакта — data-theme="dark"|"light" на корне бьёт системную;
//     без атрибута работает prefers-color-scheme.
//   - Увеличение: клик (Enter/Space с клавиатуры) по любой картинке открывает оверлей #zoom — снимок в
//     натуральном размере с прокруткой по обеим осям; закрытие — Esc, клик по фону, кнопка. Один инлайн
//     <script> без src; оверлей берёт src той же <img> в браузере, второй копии data:URI в файле нет, так
//     что MAX_BYTES не затронут. У каждой <img> атрибут data-zoom — по нему скрипт находит картинку.
//   - Раскладка: до MAX_SIDE_BY_SIDE (3) каталогов — рядом в одну строку на каждую строку плана. Больше —
//     «по вариантам»: подпись `<ключ> · <состояние>` даёт раздел «Вариант <ключ>» со снимками по 2 в ряд и
//     подписью состояния над каждым; подпись без « · » — свой раздел с этим заголовком. Одна строка плана —
//     один раз под <h1>, несколько — подзаголовками в разделе. Вместо склейки подписей — оглавление разделов,
//     легенда — списком. Девять снимков в одну строку сжимали 1440 до ~200 px (решение владельца 18.11.2026).
//   - Предел страницы MAX_BYTES = 16 000 000 байт (единица лимита артефакта — МБ или МиБ — неизвестна,
//     берём меньшее). Сжатия нет: без сторонних пакетов PNG не перекодировать. Больше предела — UiError 1
//     с размером и самыми тяжёлыми снимками, файл не пишется.

import fs from "node:fs";
import path from "node:path";

import { parseArgs as parseFlags, unknownFlag } from "./common.mjs";
import { ensureUiLocal, shotPlan, uiLocalPaths } from "./layout.mjs";
import { UiError, loadProject, takeProjectFlag } from "./project.mjs";

export const MAX_BYTES = 16_000_000;

const BARE_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const MAX_VARIANTS = 26;
const MAX_SIDE_BY_SIDE = 3;
const GROUP_SEP = " · ";
const PAIR_LABELS = ["Макет", "Финал"];
const STATE_NAMES = new Map([
  ["empty", "пусто"],
  ["loading", "загрузка"],
  ["error", "ошибка"],
]);

export const USAGE = [
  "Использование: node ~/.harness/ui/cli.mjs compare <variants|pair> <каталог> <каталог> [...]",
  "                [--label <каталог>=<подпись>] [--project <имя>]",
  "  variants  от двух до 26 каталогов, колонки «Вариант A», «Вариант B», …",
  "  pair      ровно два каталога: «Макет» и «Финал»",
  "  каталог без «/» и «\\» — это .ui-local/shots/<имя>; иначе путь как есть",
  "  --label   своя подпись колонки, каталог — как в списке; флаг можно повторять",
].join("\n");

const escapeHtml = (text) =>
  String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** Режим и число каталогов; иначе UiError 2. */
function checkShape(mode, count) {
  if (mode !== "variants" && mode !== "pair") {
    throw new UiError(`Режим «${mode}» неизвестен: нужен variants или pair.\n${USAGE}`, 2);
  }
  if (mode === "pair" && count !== 2) {
    throw new UiError(`pair берёт ровно два каталога, получено ${count}.\n${USAGE}`, 2);
  }
  if (mode === "variants" && count < 2) {
    throw new UiError(`variants берёт от двух каталогов, получено ${count}.\n${USAGE}`, 2);
  }
}

/** Подписи колонок по умолчанию: «Вариант A», … (до 26) или «Макет», «Финал». */
export function defaultLabels(mode, n) {
  if (mode === "pair") {
    if (n !== PAIR_LABELS.length) throw new UiError(`pair берёт ровно два каталога, получено ${n}.\n${USAGE}`, 2);
    return [...PAIR_LABELS];
  }
  if (mode !== "variants") throw new UiError(`Режим «${mode}» неизвестен: нужен variants или pair.\n${USAGE}`, 2);
  if (!Number.isInteger(n) || n < 0) throw new UiError(`Число каталогов «${n}» не подходит.`, 2);
  if (n > MAX_VARIANTS) {
    throw new UiError(`variants сравнивает не больше ${MAX_VARIANTS} каталогов, получено ${n}: подписи «Вариант A» — «Вариант Z» кончаются.`, 2);
  }
  return Array.from({ length: n }, (_, i) => `Вариант ${String.fromCharCode(65 + i)}`);
}

// ---------------------------------------------------------------------------
// Разбор аргументов

/** `<каталог>=<подпись>` по первому `=` -> [ключ, подпись]; иначе UiError 2. */
function splitLabel(raw) {
  const value = raw ?? "";
  const eq = value.indexOf("=");
  const hint = "Ожидается --label <каталог>=<подпись>.";
  if (eq === -1) throw new UiError(`--label «${value}»: нет «=». ${hint}`, 2);
  const key = value.slice(0, eq);
  const text = value.slice(eq + 1).trim();
  if (key === "") throw new UiError(`--label «${value}»: пустой каталог. ${hint}`, 2);
  if (text === "") throw new UiError(`--label «${value}»: пустая подпись. ${hint}`, 2);
  return [key, text];
}

/** argv без --project -> { mode, dirs, labels }; отказы — UiError 2 с USAGE. */
export function parseArgs(argv) {
  if (!Array.isArray(argv) || argv.length === 0) throw new UiError(`Нужен режим variants или pair.\n${USAGE}`, 2);
  const [mode, ...tail] = argv;
  if (mode !== "variants" && mode !== "pair") {
    throw new UiError(`Нужен режим variants или pair, получено «${mode}».\n${USAGE}`, 2);
  }
  const dirs = [];
  const labels = {};
  const addLabel = (raw) => {
    const [key, text] = splitLabel(raw);
    if (Object.hasOwn(labels, key)) throw new UiError(`--label для «${key}» указан дважды.`, 2);
    // defineProperty: ключ `__proto__` не должен молча пропасть
    Object.defineProperty(labels, key, { value: text, enumerable: true, writable: true, configurable: true });
  };
  const fail = (message) => new UiError(`${message}\n${USAGE}`, 2);
  parseFlags(tail, {
    values: { "--label": addLabel },
    allowEmpty: true,
    missing: () => fail("После --label нужно <каталог>=<подпись>."),
    onUnknown: unknownFlag(fail),
    positional: (arg) => dirs.push(arg),
  });
  checkShape(mode, dirs.length);
  return { mode, dirs, labels };
}

// ---------------------------------------------------------------------------
// Страница

// Токены темы пилота. Тёмные — одна константа, подставленная в оба тёмных блока.
const DARK = "--fg: #e6edf3; --bg: #0d1117; --muted: #8b949e; --line: #30363d; --soft: #161b22;";

/** Стили раскладки «по вариантам»: только в ней, чтобы не утяжелять страницу рядом у предела размера. */
const GROUP_CSS = `
.row-title { color: var(--muted); margin: 0 0 16px; }
.toc { margin: 0 0 24px; padding-left: 20px; }
.toc a { color: inherit; }
.group { margin: 0 0 40px; padding-top: 16px; border-top: 1px solid var(--line); }
.group h2 { font-size: 16px; margin: 0 0 12px; overflow-wrap: anywhere; }
.group h3 { font-size: 14px; color: var(--muted); margin: 16px 0 8px; }
ul.src { padding-left: 20px; }`;

function styleFor(count, grouped) {
  return `
:root, :root[data-theme="light"] { color-scheme: light; --fg: #1f2328; --bg: #ffffff; --muted: #656d76; --line: #d0d7de; --soft: #f6f8fa; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { color-scheme: dark; ${DARK} } }
:root[data-theme="dark"] { color-scheme: dark; ${DARK} }
* { box-sizing: border-box; }
body { margin: 0; padding: 16px; font: 14px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--fg); background: var(--bg); }
h1 { font-size: 18px; margin: 0 0 4px; overflow-wrap: anywhere; }
.meta { color: var(--muted); margin: 0 0 4px; overflow-wrap: anywhere; }
.hint { color: var(--muted); font-size: 12px; margin: 0 0 24px; }
.row { margin: 0 0 32px; }
.row h2 { font-size: 14px; margin: 0 0 8px; overflow-wrap: anywhere; }
.cols { display: grid; grid-template-columns: repeat(${count}, minmax(0, 1fr)); gap: 12px; align-items: start; }
.cell { margin: 0; min-width: 0; }
.cell figcaption { font-weight: 600; margin: 0 0 4px; overflow-wrap: anywhere; }
.cell img { display: block; max-width: 100%; height: auto; border: 1px solid var(--line); border-radius: 6px; }
.cell img[data-zoom] { cursor: zoom-in; }
.cell img[data-zoom]:focus-visible { outline: 2px solid var(--fg); outline-offset: 2px; }
${ZOOM_CSS}
.none { padding: 24px 12px; text-align: center; color: var(--muted); background: var(--soft); border: 1px dashed var(--line); border-radius: 6px; }
.src { margin: 0; color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }${grouped ? GROUP_CSS : ""}
@media (max-width: 720px) { .cols { grid-template-columns: 1fr; } }
`.trim();
}

/** Стили оверлея увеличения; нужны переменные --fg --bg --line --soft --muted. */
export const ZOOM_CSS = `
html.zoomed { overflow: hidden; }
.zoom { position: fixed; top: 0; right: 0; bottom: 0; left: 0; z-index: 10; display: flex; flex-direction: column; background: rgba(0, 0, 0, 0.88); }
.zoom[hidden] { display: none; }
.zoom-bar { display: flex; align-items: center; gap: 12px; padding: 8px 12px; color: var(--fg); background: var(--soft); border-bottom: 1px solid var(--line); }
.zoom-cap { flex: 1; min-width: 0; font-weight: 600; overflow-wrap: anywhere; }
.zoom-close { font: inherit; color: var(--fg); background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 6px 14px; min-height: 40px; cursor: pointer; }
.zoom-close:focus-visible { outline: 2px solid var(--fg); outline-offset: 2px; }
.zoom-body { flex: 1; min-height: 0; display: flex; padding: 12px; overflow: auto; overscroll-behavior: contain; cursor: zoom-out; }
.zoom-body:focus-visible { outline: 2px solid var(--muted); outline-offset: -2px; }
.zoom-body img { display: block; flex: none; max-width: none; height: auto; margin: auto; cursor: default; }
`.trim();

/** Атрибуты <img>, которую открывает оверлей (alt — подпись). */
export const ZOOM_IMG_ATTRS = 'role="button" tabindex="0" title="Увеличить" data-zoom';

// Оверлей увеличения: один на страницу, скрыт до клика. Картинки в нём нет — её создаёт скрипт с src
// нажатой <img>, поэтому data:URI в файле не дублируется.
const ZOOM_HTML = [
  '<div class="zoom" id="zoom" role="dialog" aria-modal="true" aria-label="Снимок в натуральном размере" hidden>',
  '<div class="zoom-bar"><span class="zoom-cap"></span><button type="button" class="zoom-close">Закрыть</button></div>',
  '<div class="zoom-body" role="region" aria-label="Снимок, прокрутка стрелками" tabindex="0"></div>',
  "</div>",
].join("");

// Единственный скрипт страницы: без src, fetch и alert/confirm (в артефакте их нет). Открытие — клик по
// <img data-zoom> или Enter/Space на ней; закрытие — Esc, кнопка, клик по фону (не по полосе прокрутки:
// нажатие должно начаться на фоне). Фокус заперт в оверлее, после закрытия возвращается на картинку.
const ZOOM_SCRIPT = `
(function () {
  var root = document.documentElement;
  var zoom = document.getElementById("zoom");
  var body = zoom.querySelector(".zoom-body");
  var cap = zoom.querySelector(".zoom-cap");
  var closeBtn = zoom.querySelector(".zoom-close");
  var opener = null;
  var downOnBackdrop = false;
  function open(img) {
    var big = document.createElement("img");
    big.alt = img.alt;
    big.src = img.currentSrc || img.src;
    body.textContent = "";
    body.appendChild(big);
    cap.textContent = img.alt;
    opener = img;
    zoom.hidden = false;
    root.classList.add("zoomed");
    body.scrollTop = 0;
    body.scrollLeft = 0;
    body.focus();
  }
  function shut() {
    if (zoom.hidden) return;
    zoom.hidden = true;
    body.textContent = "";
    root.classList.remove("zoomed");
    if (opener) opener.focus();
    opener = null;
  }
  function onBackdrop(e) {
    if (e.target === zoom) return true;
    return e.target === body && e.offsetX < body.clientWidth && e.offsetY < body.clientHeight;
  }
  document.addEventListener("pointerdown", function (e) {
    downOnBackdrop = !zoom.hidden && onBackdrop(e);
  });
  document.addEventListener("click", function (e) {
    var img = e.target.closest ? e.target.closest("img[data-zoom]") : null;
    if (img) { open(img); return; }
    if (zoom.hidden) return;
    if (e.target === closeBtn || (downOnBackdrop && onBackdrop(e))) shut();
    downOnBackdrop = false;
  });
  document.addEventListener("keydown", function (e) {
    if (zoom.hidden) {
      var t = e.target;
      if (t && t.matches && t.matches("img[data-zoom]") && (e.key === "Enter" || e.key === " " || e.key === "Spacebar")) {
        e.preventDefault();
        if (!e.repeat) open(t);
      }
      return;
    }
    if (e.key === "Escape" || e.key === "Esc") {
      e.preventDefault();
      shut();
    } else if (e.key === "Tab") {
      var order = [closeBtn, body];
      var i = order.indexOf(document.activeElement);
      e.preventDefault();
      order[(i + (e.shiftKey ? order.length - 1 : 1)) % order.length].focus();
    }
  });
})();
`.trim();

/** Оверлей и его скрипт: один раз в конце <body>, после всех <img>. */
export const ZOOM_TAIL = `${ZOOM_HTML}
<script>${ZOOM_SCRIPT}</script>`;

/** Заголовок строки: по плану — `1440 px · светлая · пусто`, незнакомый файл — имя без `.png`. */
function rowTitle(file, entry) {
  if (!entry) return file.replace(/\.png$/i, "");
  let title = `${entry.width} px · ${entry.theme === "dark" ? "тёмная" : "светлая"}`;
  if (entry.state) title += ` · ${STATE_NAMES.get(entry.state) ?? entry.state}`;
  return title;
}

/** Порядок строк: файлы плана по порядку, затем незнакомые по алфавиту. */
function rowFiles(columns, plan) {
  const present = new Set(columns.flatMap((column) => Object.keys(column.images ?? {})));
  const inPlan = new Set(plan.map((entry) => entry.file));
  const known = [...new Set(plan.map((entry) => entry.file))].filter((file) => present.has(file));
  const rest = [...present].filter((file) => !inPlan.has(file)).sort();
  return [...known, ...rest];
}

/** Ячейка со снимком: alt — полная подпись и строка плана; caption — текст над снимком или null. */
function cellHtml(column, { file, title, caption }) {
  const image = Object.hasOwn(column.images ?? {}, file) ? column.images[file] : null;
  const body = image
    ? `<img alt="${escapeHtml(`${column.label}: ${title}`)}" src="data:image/png;base64,${Buffer.from(image).toString("base64")}" ${ZOOM_IMG_ATTRS}>`
    : `<div class="none">нет снимка</div>`;
  const head = caption === null ? "" : `<figcaption>${escapeHtml(caption)}</figcaption>`;
  return `<figure class="cell">${head}${body}</figure>`;
}

/** Разделы «по вариантам»: ключ подписи до « · » в порядке первого появления; подпись без « · » — свой раздел. */
function groupsOf(columns) {
  const groups = new Map();
  for (const column of columns) {
    const at = column.label.indexOf(GROUP_SEP);
    // Подпись без « · » — всегда отдельный раздел: свой ключ-объект не совпадёт ни с чьим.
    const key = at === -1 ? {} : column.label.slice(0, at);
    const caption = at === -1 ? null : column.label.slice(at + GROUP_SEP.length);
    const heading = at === -1 ? column.label : `Вариант ${key}`;
    if (!groups.has(key)) groups.set(key, { heading, items: [] });
    groups.get(key).items.push({ column, caption });
  }
  return [...groups.values()];
}

/** Тело страницы «по вариантам»: строка плана, оглавление, разделы. */
function groupedBody(columns, files, planByFile) {
  const titles = files.map((file) => rowTitle(file, planByFile.get(file)));
  const groups = groupsOf(columns);
  const toc = groups.map((group, i) => `<li><a href="#group-${i + 1}">${escapeHtml(group.heading)}</a></li>`);
  const sections = groups.map((group, i) => {
    const rows = files.map((file, row) => {
      const cells = group.items.map(({ column, caption }) => cellHtml(column, { file, title: titles[row], caption }));
      const sub = files.length === 1 ? "" : `<h3>${escapeHtml(titles[row])}</h3>`;
      return `${sub}<div class="cols">${cells.join("")}</div>`;
    });
    return `<section class="group" id="group-${i + 1}"><h2>${escapeHtml(group.heading)}</h2>${rows.join("")}</section>`;
  });
  return [
    ...(files.length === 1 ? [`<p class="row-title">${escapeHtml(titles[0])}</p>`] : []),
    `<ul class="toc">${toc.join("")}</ul>`,
    ...sections,
  ];
}

/** Размер в МБ (десятичных, как предел) с запятой: 8,7. */
const megabytes = (bytes) => (bytes / 1_000_000).toFixed(1).replace(".", ",");

/** Сколько снимок занимает в странице: base64 — 4 байта на каждые 3. */
const embedded = (image) => Math.ceil(image.length / 3) * 4;

function limitError(size, maxBytes, columns) {
  const items = columns.flatMap((column) =>
    Object.entries(column.images ?? {}).map(([file, image]) => ({ label: column.label, file, size: embedded(image) })),
  );
  // sort стабилен: при равном весе порядок колонок и файлов сохраняется
  const heavy = items
    .sort((a, b) => b.size - a.size)
    .slice(0, 3)
    .map((item) => `${item.label} / ${item.file} — ${megabytes(item.size)} МБ`)
    .join("; ");
  return new UiError(
    `Страница вышла ${megabytes(size)} МБ (${size} байт) при пределе ${maxBytes} байт: артефакт её не примет. ` +
      `Тяжелее всего: ${heavy}. Сократите набор: меньше каталогов или снимки без --states.`,
    1,
  );
}

/**
 * Страница сравнения строкой, диск не трогает.
 *   columns: [{ label, source, images: { "<файл>.png": Buffer } }]
 *   plan:    элементы shotPlan (порядок и заголовки строк)
 *   name:    необязательно: «проект · экран» для <title> и <h1>; без него заголовки прежние
 * Больше maxBytes — UiError 1.
 */
export function buildPage({ mode, columns, plan = [], maxBytes = MAX_BYTES, name = "" }) {
  checkShape(mode, columns.length);
  const planByFile = new Map(plan.map((entry) => [entry.file, entry]));

  const files = rowFiles(columns, plan);
  const grouped = columns.length > MAX_SIDE_BY_SIDE;
  const rows = grouped
    ? groupedBody(columns, files, planByFile)
    : files.map((file) => {
        const title = rowTitle(file, planByFile.get(file));
        const cells = columns.map((column) => cellHtml(column, { file, title, caption: column.label }));
        return `<section class="row"><h2>${escapeHtml(title)}</h2><div class="cols">${cells.join("")}</div></section>`;
      });

  const heading = mode === "pair" ? "Макет и финал" : "Варианты рядом";
  const labels = columns.map((column) => column.label).join(", ");
  const sourced = columns
    .filter((column) => column.source !== undefined && column.source !== null)
    .map((column) => `${column.label} — ${column.source}`);
  const legend =
    sourced.length === 0
      ? ""
      : grouped
        ? `<ul class="src">${sourced.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul>`
        : `<p class="src">${escapeHtml(sourced.join(" · "))}</p>`;
  const html = [
    "<!doctype html>",
    '<html lang="ru">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    name === ""
      ? `<title>${escapeHtml(heading)}: ${escapeHtml(labels)}</title>`
      : `<title>${escapeHtml(name)} — ${escapeHtml(heading)}</title>`,
    `<style>${styleFor(grouped ? 2 : columns.length, grouped)}</style>`,
    "</head>",
    "<body>",
    name === "" ? `<h1>${escapeHtml(heading)}</h1>` : `<h1>${escapeHtml(name)} — ${escapeHtml(heading)}</h1>`,
    ...(grouped ? [] : [`<p class="meta">${escapeHtml(labels)}</p>`]),
    '<p class="hint">Клик по снимку открывает его в натуральном размере; Esc или клик по фону закрывает.</p>',
    ...rows,
    ...(legend === "" ? [] : [legend]),
    ZOOM_TAIL,
    "</body>",
    "</html>",
    "",
  ].join("\n");

  const size = Buffer.byteLength(html);
  if (size > maxBytes) throw limitError(size, maxBytes, columns);
  return html;
}

// ---------------------------------------------------------------------------
// Каталоги и запись

/**
 * Экран — общие ведущие части имён каталогов (по «-») без суффикса варианта:
 * connections-a, connections-final -> connections; ui-kit-a, ui-kit-b -> ui-kit. Общих частей нет — "".
 */
export function screenName(sources) {
  const parts = sources.map((source) => source.split("-"));
  const common = [];
  for (let i = 0; i < parts[0].length; i++) {
    if (parts.some((list) => list[i] !== parts[0][i])) break;
    common.push(parts[0][i]);
  }
  return common.join("-");
}

/** «проект · экран» для заголовков; экрана нет — одно имя проекта. */
export function pageName(projectName, sources) {
  const screen = screenName(sources);
  return screen === "" ? projectName : `${projectName} · ${screen}`;
}

/** Аргумент-каталог -> абсолютный путь: голое имя — .ui-local/shots/<имя>, с разделителем — как есть. */
function resolveDir(project, arg) {
  if (typeof arg !== "string" || arg === "") throw new UiError("Пустой аргумент вместо каталога.", 2);
  if (/[\\/]/.test(arg)) return path.resolve(arg);
  if (!BARE_NAME_RE.test(arg)) {
    throw new UiError(
      `Каталог «${arg}»: имя без «/» и «\\» должно подходить под ${BARE_NAME_RE} (строчные латинские буквы, цифры, дефис). ` +
        "Каталог вне .ui-local/shots — путём с разделителем.",
      2,
    );
  }
  return path.join(uiLocalPaths(project).shots, arg);
}

async function readShots(dir, arg) {
  let info;
  try {
    info = await fs.promises.stat(dir);
  } catch {
    throw new UiError(`Каталога нет: ${dir}. Сначала снимите экран: node ~/.harness/ui/cli.mjs shots <фича>/<вариант>`, 2);
  }
  if (!info.isDirectory()) throw new UiError(`Это не каталог: ${dir}`, 2);
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".png"))
    .map((entry) => entry.name)
    .sort();
  if (names.length === 0) throw new UiError(`В каталоге нет PNG: ${dir}`, 2);
  const images = {};
  for (const name of names) images[name] = await fs.promises.readFile(path.join(dir, name));
  return { source: path.basename(dir) || arg, images };
}

const samePath = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

/** Снимки из каталогов -> одна страница в <frontRoot>/.ui-local/compare/. */
export async function run(project, { mode, dirs, labels = {} } = {}) {
  if (!Array.isArray(dirs)) throw new UiError(`Нужен список каталогов.\n${USAGE}`, 2);
  checkShape(mode, dirs.length);
  const resolved = dirs.map((arg) => resolveDir(project, arg));
  resolved.forEach((dir, i) => {
    if (resolved.findIndex((other) => samePath(other, dir)) !== i) {
      throw new UiError(`Каталог «${dirs[i]}» указан дважды: ${dir}`, 2);
    }
  });

  const names = defaultLabels(mode, dirs.length);
  const strangers = Object.keys(labels).filter((key) => !dirs.includes(key));
  if (strangers.length > 0) {
    throw new UiError(
      `--label: каталог ${strangers.map((key) => `«${key}»`).join(", ")} не из списка (${dirs.join(", ")}). ` +
        "Ключ — каталог в том виде, как он передан.",
      2,
    );
  }
  dirs.forEach((arg, i) => {
    if (!Object.hasOwn(labels, arg)) return;
    const text = typeof labels[arg] === "string" ? labels[arg].trim() : "";
    if (text === "") throw new UiError(`--label для «${arg}»: пустая подпись.`, 2);
    names[i] = text;
  });

  const columns = [];
  for (let i = 0; i < dirs.length; i++) {
    columns.push({ label: names[i], ...(await readShots(resolved[i], dirs[i])) });
  }

  const html = buildPage({
    mode,
    columns,
    plan: shotPlan(project, { states: true }),
    name: pageName(project.name, columns.map((column) => column.source)),
  });

  // Метка в имени файла — имя каталога, где допустимо; подпись в имя не идёт.
  const slugs = columns.map((column) => column.source.replace(/[^A-Za-z0-9_.-]/g, "-"));
  ensureUiLocal(project);
  const outDir = uiLocalPaths(project).compare;
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `compare-${mode}-${slugs.join("--")}.html`);
  await fs.promises.writeFile(file, html, "utf8");
  return { file, bytes: Buffer.byteLength(html) };
}

/** `compare <режим> <каталог> ... [--label ...]` -> код выхода. UiError печатает диспетчер. */
export async function cli(argv, ctx = {}) {
  const { name, rest } = takeProjectFlag(argv);
  const { mode, dirs, labels } = parseArgs(rest);
  const project = loadProject({ cwd: ctx.cwd ?? process.cwd(), name, projectsDir: ctx.projectsDir });
  const { file, bytes } = await run(project, { mode, dirs, labels });
  process.stdout.write(`${file}\nСтраница: ${bytes} байт, колонок ${dirs.length}\n`);
  return 0;
}
