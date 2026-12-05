// visual — сверка живого экрана с финалом ui-flow: только отличия (harness-9w7o.3).
//
// Пары: финал `<uiLocal>/shots/<фича>-final/<пресет>.png` против живого снимка
// `<uiLocal>/<id>/live/<имя>-<пресет>.png` (его снимает `live`). Сравнение — чисто в Node
// (zlib + свой CRC32), без npm-зависимостей и браузера. Пиксель отличается, если вне одной из
// картинок или любой канал R,G,B,A разошёлся больше PIXEL_TOLERANCE; пара совпала при доле
// отличий ≤ порога (MATCH_THRESHOLD по умолчанию).
//
// Результат: `<uiLocal>/<id>/visual/<имя>.html` (самодостаточная страница; совпавшие пары свёрнуты
// в «Совпало: N») и `<имя>-<пресет>.png` с подсветкой — только у несовпавших пар.
//
// API:
//   crc32(buf) -> uint32;  decodePng(buf) -> { width, height, data: RGBA };  encodePng(img) -> Buffer
//   diffImages(final, live, { tolerance }) -> { width, height, total, changed, ratio, image }
//   parseArgs(argv) -> { feature, task, name, threshold }
//   run(project, { feature, task, name, threshold }) -> { page, pairs, missing }
//   cli(argv, ctx = {}) -> код; 0 — всё совпало, 1 — отличия или нет снимков, 2 — вызов/настройки/формат PNG.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

import { parseArgs as parseFlags, unknownFlag, extraArg } from "./common.mjs";
import { MAX_BYTES, ZOOM_CSS, ZOOM_IMG_ATTRS, ZOOM_TAIL } from "./compare.mjs";
import { RESERVED, shotPlan } from "./layout.mjs";
import { liveDir } from "./live.mjs";
import { UiError, loadProject, takeProjectFlag } from "./project.mjs";

export const PIXEL_TOLERANCE = 16;
export const MATCH_THRESHOLD = 0.001;
export const FADE = 0.7;
export const USAGE =
  "Использование: node ~/.harness/ui/cli.mjs visual <фича> --task <id> [--name <имя>] [--threshold <доля>] [--project <имя>]";

const TASK_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// ---------------------------------------------------------------------------
// PNG

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const pngError = (message) => new UiError(`PNG: ${message}`, 2);

function unfilter(raw, { width, height, bpp }) {
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) throw pngError("данные обрезаны");
  const out = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const type = raw[y * (stride + 1)];
    if (type > 4) throw pngError(`неизвестный фильтр ${type} в строке ${y}`);
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? out[dst + i - bpp] : 0;
      const b = y ? out[dst - stride + i] : 0;
      const c = y && i >= bpp ? out[dst - stride + i - bpp] : 0;
      let pred = 0;
      if (type === 1) pred = a;
      else if (type === 2) pred = b;
      else if (type === 3) pred = (a + b) >> 1;
      else if (type === 4) {
        const p = a + b - c;
        const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[dst + i] = (raw[src + i] + pred) & 255;
    }
  }
  return out;
}

/** PNG (8 бит, RGB или RGBA, без interlace) -> { width, height, data: Uint8Array RGBA }. */
export function decodePng(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) throw pngError("не PNG-файл");
  let header = null;
  const idat = [];
  for (let pos = 8; pos + 8 <= buf.length; ) {
    const length = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + length);
    if (type === "IHDR") header = body;
    else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") break;
    pos += 12 + length;
  }
  if (!header || header.length < 13) throw pngError("не PNG-файл");
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const [depth, color, , , interlace] = [header[8], header[9], header[10], header[11], header[12]];
  if (depth !== 8 || (color !== 2 && color !== 6) || interlace !== 0) {
    throw pngError(
      `не поддерживается (глубина ${depth}, тип цвета ${color}, interlace ${interlace}) — нужен 8-битный RGB или RGBA без interlace`,
    );
  }
  const bpp = color === 2 ? 3 : 4;
  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat));
  } catch {
    throw pngError("данные повреждены");
  }
  const pixels = unfilter(raw, { width, height, bpp });
  if (bpp === 4) return { width, height, data: pixels };
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = pixels[i * 3];
    data[i * 4 + 1] = pixels[i * 3 + 1];
    data[i * 4 + 2] = pixels[i * 3 + 2];
    data[i * 4 + 3] = 255;
  }
  return { width, height, data };
}

const chunk = (type, body) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, "ascii");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, tail]);
};

/** { width, height, data: RGBA } -> PNG (8 бит RGBA, фильтр 0). */
export function encodePng({ width, height, data }) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

// ---------------------------------------------------------------------------
// Сравнение

/** Холст max(w)×max(h); image: отличие красным, остальное — блёклый финал. */
export function diffImages(final, live, { tolerance = PIXEL_TOLERANCE } = {}) {
  const width = Math.max(final.width, live.width);
  const height = Math.max(final.height, live.height);
  const out = new Uint8Array(width * height * 4);
  let changed = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const inF = x < final.width && y < final.height;
      const inL = x < live.width && y < live.height;
      const f = inF ? (y * final.width + x) * 4 : -1;
      const l = inL ? (y * live.width + x) * 4 : -1;
      let differs = !inF || !inL;
      for (let k = 0; !differs && k < 4; k++) differs = Math.abs(final.data[f + k] - live.data[l + k]) > tolerance;
      if (differs) {
        changed++;
        out.set([255, 0, 0, 255], o);
      } else {
        for (let k = 0; k < 3; k++) out[o + k] = Math.round(final.data[f + k] * (1 - FADE) + 255 * FADE);
        out[o + 3] = 255;
      }
    }
  }
  const total = width * height;
  return { width, height, total, changed, ratio: total ? changed / total : 0, image: { width, height, data: out } };
}

// ---------------------------------------------------------------------------
// Аргументы

export function parseArgs(argv) {
  const fail = (message) => new UiError(`${message}\n${USAGE}`, 2);
  let feature = null;
  let task = null;
  let name = "screen";
  let threshold = MATCH_THRESHOLD;
  parseFlags(argv, {
    values: {
      "--task": (value) => { task = value; },
      "--name": (value) => { name = value; },
      "--threshold": (value) => {
        threshold = value.trim() === "" ? Number.NaN : Number(value);
        if (!(threshold >= 0 && threshold < 1)) throw fail(`--threshold «${value}»: нужна доля 0 ≤ x < 1.`);
      },
    },
    equals: false,
    allowEmpty: true,
    missing: (flag) => fail(`${flag}: нет значения.`),
    onUnknown: unknownFlag(fail),
    positional(arg) {
      if (feature !== null) extraArg(fail)(arg);
      feature = arg;
    },
  });
  if (feature === null || !NAME_RE.test(feature)) throw fail("Нужна фича: ^[a-z0-9][a-z0-9-]*$.");
  if (task === null) throw fail("Нет --task.");
  if (!TASK_RE.test(task) || task.includes("..") || RESERVED.includes(task)) throw fail(`--task «${task}»: недопустимый id.`);
  if (!NAME_RE.test(name)) throw fail(`--name «${name}»: нужно ^[a-z0-9][a-z0-9-]*$.`);
  return { feature, task, name, threshold };
}

// ---------------------------------------------------------------------------
// Страница

const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

const percent = (ratio) => (ratio * 100).toFixed(2);

const PAGE_CSS = `
:root { --fg: #1c1c1e; --bg: #fff; --line: #d9d9de; --soft: #f4f4f6; --muted: #6b6b73; }
@media (prefers-color-scheme: dark) {
  :root { --fg: #ececf0; --bg: #17171a; --line: #3a3a42; --soft: #222226; --muted: #9a9aa4; }
}
body { margin: 0; padding: 24px; background: var(--bg); color: var(--fg); font: 14px/1.5 system-ui, sans-serif; }
h1 { font-size: 20px; margin: 0 0 4px; }
h2 { font-size: 15px; margin: 24px 0 8px; }
.meta, .src { color: var(--muted); margin: 0 0 16px; }
.cols { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
figure { margin: 0; padding: 8px; background: var(--soft); border: 1px solid var(--line); border-radius: 6px; }
figcaption { color: var(--muted); margin-bottom: 6px; }
img { max-width: 100%; height: auto; display: block; cursor: zoom-in; }
details { margin-top: 24px; }
`.trim();

function buildPage({ feature, name, pairs, missing, maxBytes = MAX_BYTES }) {
  const img = (label, preset, file) =>
    `<img alt="${escapeHtml(`${label}: ${preset}`)}" src="data:image/png;base64,${file.toString("base64")}" ${ZOOM_IMG_ATTRS}>`;
  const figure = (label, preset, file) =>
    `<figure><figcaption>${label}</figcaption>${img(label, preset, file)}</figure>`;
  const rows = pairs
    .filter((pair) => !pair.matched)
    .map(
      (pair) =>
        `<section><h2>${escapeHtml(pair.preset)} · отличается ${percent(pair.ratio)} %</h2><div class="cols">` +
        `${figure("Финал", pair.preset, pair.finalPng)}${figure("Живой", pair.preset, pair.livePng)}${figure("Отличия", pair.preset, pair.diffPng)}` +
        "</div></section>",
    );
  const matched = pairs.filter((pair) => pair.matched);
  const fold = matched.length
    ? `<details><summary>Совпало: ${matched.length}</summary><ul>${matched.map((p) => `<li>${escapeHtml(p.preset)}</li>`).join("")}</ul></details>`
    : "";
  const gone = missing.length ? `<ul>${missing.map((file) => `<li>нет снимка: ${escapeHtml(file)}</li>`).join("")}</ul>` : "";
  const title = `Отличия: ${feature} · ${name}`;
  const html = [
    "<!doctype html>",
    '<html lang="ru">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${PAGE_CSS}\n${ZOOM_CSS}</style>`,
    "</head>",
    "<body>",
    `<h1>${escapeHtml(title)}</h1>`,
    '<p class="meta">Клик по снимку открывает его в натуральном размере; Esc или клик по фону закрывает.</p>',
    ...rows,
    fold,
    gone,
    ZOOM_TAIL,
    "</body>",
    "</html>",
    "",
  ].join("\n");
  const size = Buffer.byteLength(html);
  if (size > maxBytes) {
    throw new UiError(`Страница вышла ${(size / 1_000_000).toFixed(1).replace(".", ",")} МБ (${size} байт) при пределе ${maxBytes} байт.`, 1);
  }
  return html;
}

// ---------------------------------------------------------------------------
// Запуск

export function run(project, { feature, task, name = "screen", threshold = MATCH_THRESHOLD }) {
  const finalDir = path.join(project.uiLocal, "shots", `${feature}-final`);
  if (!fs.existsSync(finalDir)) {
    throw new UiError(`нет снимков финала: ${finalDir} — сначала shots ${feature}/final`, 1);
  }
  const outDir = path.join(project.uiLocal, task, "visual");
  const pairs = [];
  const missing = [];
  for (const entry of shotPlan(project)) {
    const finalFile = path.join(finalDir, entry.file);
    const liveFile = path.join(liveDir(project, task), `${name}-${entry.file}`);
    const absent = [finalFile, liveFile].filter((file) => !fs.existsSync(file));
    if (absent.length) {
      missing.push(...absent);
      continue;
    }
    const finalPng = fs.readFileSync(finalFile);
    const livePng = fs.readFileSync(liveFile);
    const result = diffImages(decodePng(finalPng), decodePng(livePng));
    pairs.push({
      preset: entry.preset,
      final: finalFile,
      live: liveFile,
      ratio: result.ratio,
      matched: result.ratio <= threshold,
      diff: null,
      finalPng,
      livePng,
      diffPng: result.changed ? encodePng(result.image) : null,
    });
  }
  const page = buildPage({ feature, name, pairs, missing });

  fs.mkdirSync(outDir, { recursive: true });
  for (const entry of shotPlan(project)) fs.rmSync(path.join(outDir, `${name}-${entry.file}`), { force: true });
  for (const pair of pairs) {
    if (!pair.matched) {
      pair.diff = path.join(outDir, `${name}-${pair.preset}.png`);
      fs.writeFileSync(pair.diff, pair.diffPng);
    }
  }
  const pageFile = path.join(outDir, `${name}.html`);
  fs.writeFileSync(pageFile, page);
  return {
    page: pageFile,
    pairs: pairs.map(({ preset, final, live, ratio, matched, diff }) => ({ preset, final, live, ratio, matched, diff })),
    missing,
  };
}

export async function cli(argv, ctx = {}) {
  const { name: projectName, rest } = takeProjectFlag(argv);
  const args = parseArgs(rest);
  const project = loadProject({ cwd: ctx.cwd ?? process.cwd(), name: projectName, projectsDir: ctx.projectsDir });
  const result = run(project, args);
  const lines = [result.page];
  for (const pair of result.pairs) {
    lines.push(
      pair.matched
        ? `${pair.preset}: совпало (${percent(pair.ratio)} %)`
        : `${pair.preset}: отличается ${percent(pair.ratio)} % — ${pair.diff}`,
    );
  }
  for (const file of result.missing) lines.push(`нет снимка ${file}`);
  const ok = result.pairs.filter((pair) => pair.matched).length;
  lines.push(`Итог: совпало ${ok} из ${result.pairs.length + result.missing.length}`);
  process.stdout.write(`${lines.join("\n")}\n`);
  return ok === result.pairs.length && result.missing.length === 0 ? 0 : 1;
}
