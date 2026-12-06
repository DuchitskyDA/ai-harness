// page — страница среза: один HTML из результата обхода (run.json) и карты продукта (harness-iqoo.5).
//
// Читает <фронт>/.ui-local/<id>/run.json (формат — project.mjs, «run.json»), снимки по путям shot от
// этого каталога и карту продукта проекта; пишет <фронт>/.ui-local/<id>/page.html. Страница
// самодостаточна для приватного артефакта: ни внешних ссылок, один инлайн-скрипт — оверлей увеличения из
// compare.mjs (клик, Enter, Space открывают; Esc, фон, кнопка закрывают); снимки — data:image/png.
// Карта — текст файла в <pre> (parseMap из map.mjs не используется). Весь текст экранируется, из
// адресов вырезаются логин и пароль. Предел MAX_BYTES (compare.mjs); сжатия PNG нет: не влезает —
// выборка снимков (сначала шаги failed, потом последний снимок каждого сценария, потом остальные),
// вверху страницы пометка. Не влезает и без снимков — UiError 1.
//
// API: cli(argv, ctx = {}) — `build --task <id> [--project <имя>]`; ctx = { cwd?, projectsDir?, deps? };
// deps = { write, warn }. Коды: 2 — вызов, нет/битый run.json, несовпадение задачи или проекта; 1 — не влезло.

import fs from "node:fs";
import path from "node:path";

import { parseArgs as parseFlags, extraArg } from "./common.mjs";
import { MAX_BYTES, ZOOM_CSS, ZOOM_IMG_ATTRS, ZOOM_TAIL } from "./compare.mjs";
import { ensureUiLocal } from "./layout.mjs";
import { UiError, loadProject, takeProjectFlag } from "./project.mjs";

export const USAGE = "Использование: node ~/.harness/ui/cli.mjs page build --task <id> [--project <имя>]";

const TASK_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SHOT_RE = /^shots\/\d{2}-\d{2}-[a-z0-9][a-z0-9-]*\.png$/;
const STATUSES = ["passed", "failed", "skipped"];
const STATUS_RU = { passed: "пройден", failed: "не пройден", skipped: "пропущен" };
const KIND_RU = { given: "Дано", when: "Когда", then: "Тогда" };

const escapeHtml = (text) =>
  String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** Текст страницы: без логина и пароля в адресах, затем экранирование. */
const safe = (text) => escapeHtml(String(text).replace(/(https?:\/\/)[^\s/@]+@/g, "$1"));

// ─── проверка run.json ───────────────────────────────────────────────────────

/** run.json -> run. Нарушение — UiError 2 «run.json: поле <путь> — <что>». */
export function validateRun(raw) {
  const fail = (field, what) => {
    throw new UiError(`run.json: поле ${field} — ${what}`, 2);
  };
  const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const str = (v, field) => {
    if (typeof v !== "string" || v.trim() === "") fail(field, "нужна непустая строка");
  };
  const oneOf = (v, field, list) => {
    if (!list.includes(v)) fail(field, `нужно одно из ${list.join("|")}`);
  };
  const date = (v, field) => {
    if (typeof v !== "string" || Number.isNaN(Date.parse(v))) fail(field, "нужна дата ISO 8601");
  };

  if (!isObj(raw)) fail("(корень)", "нужен объект");
  if (raw.version !== 1) fail("version", "нужно 1");
  str(raw.bead, "bead");
  str(raw.project, "project");
  oneOf(raw.stand, "stand", ["local", "develop"]);
  oneOf(raw.kind, "kind", ["slice", "tour"]);
  date(raw.startedAt, "startedAt");
  date(raw.finishedAt, "finishedAt");
  if (!Array.isArray(raw.summary) || raw.summary.length < 5 || raw.summary.length > 10) {
    fail("summary", "нужно от 5 до 10 строк");
  }
  raw.summary.forEach((line, i) => str(line, `summary[${i}]`));
  if (!Array.isArray(raw.scenarios) || raw.scenarios.length === 0) fail("scenarios", "нужен непустой массив");
  raw.scenarios.forEach((sc, i) => {
    const at = `scenarios[${i}]`;
    if (!isObj(sc)) fail(at, "нужен объект");
    str(sc.feature, `${at}.feature`);
    str(sc.title, `${at}.title`);
    oneOf(sc.status, `${at}.status`, STATUSES);
    if (sc.note !== undefined) str(sc.note, `${at}.note`);
    if (sc.status !== "passed" && sc.note === undefined) fail(`${at}.note`, `обязательно при ${sc.status}`);
    if (!Array.isArray(sc.steps) || sc.steps.length === 0) fail(`${at}.steps`, "нужен непустой массив");
    sc.steps.forEach((st, j) => {
      const sat = `${at}.steps[${j}]`;
      if (!isObj(st)) fail(sat, "нужен объект");
      oneOf(st.kind, `${sat}.kind`, ["given", "when", "then"]);
      str(st.text, `${sat}.text`);
      oneOf(st.status, `${sat}.status`, STATUSES);
      if (st.note !== undefined) str(st.note, `${sat}.note`);
      if (st.shot !== null && !(typeof st.shot === "string" && SHOT_RE.test(st.shot))) {
        fail(`${sat}.shot`, "нужен null или shots/NN-NN-имя.png");
      }
    });
    const statuses = sc.steps.map((st) => st.status);
    const expected = statuses.includes("failed") ? "failed" : statuses.every((s) => s === "passed") ? "passed" : "skipped";
    if (sc.status !== expected) fail(`${at}.status`, `по шагам должно быть ${expected}, указано ${sc.status}`);
  });
  return raw;
}

// ─── страница ────────────────────────────────────────────────────────────────

const CSS = `
:root { color-scheme: light dark; --bg: #fafafa; --fg: #1a1a1a; --muted: #666; --card: #fff; --soft: var(--card); --line: #d8d8d8; --ok: #1a7f37; --bad: #cf222e; --skip: #9a6700; }
@media (prefers-color-scheme: dark) { :root { --bg: #14161a; --fg: #e6e6e6; --muted: #9aa0a6; --card: #1d2026; --line: #343a42; --ok: #3fb950; --bad: #ff7b72; --skip: #d29922; } }
* { box-sizing: border-box; }
body { margin: 0; padding: 24px; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, sans-serif; }
h1 { margin: 0 0 4px; font-size: 22px; } h2 { margin: 28px 0 10px; font-size: 17px; } h3 { margin: 0 0 6px; font-size: 15px; }
.meta, .muted { color: var(--muted); font-size: 13px; }
.sample { margin: 12px 0; padding: 8px 12px; border: 1px solid var(--skip); border-radius: 6px; }
.scenario { margin: 12px 0; padding: 12px 16px; background: var(--card); border: 1px solid var(--line); border-radius: 8px; }
.passed { color: var(--ok); } .failed { color: var(--bad); } .skipped { color: var(--skip); }
.step { margin: 10px 0 0; } .step img { display: block; max-width: 100%; margin-top: 6px; border: 1px solid var(--line); border-radius: 4px; }
.missing { margin-top: 6px; color: var(--muted); font-style: italic; }
.step img[data-zoom] { cursor: zoom-in; }
.step img[data-zoom]:focus-visible { outline: 2px solid var(--fg); outline-offset: 2px; }
${ZOOM_CSS}
pre { padding: 12px; overflow: auto; background: var(--card); border: 1px solid var(--line); border-radius: 8px; font-size: 13px; }
`;

const imgTag = (st, buf) => `<img src="data:image/png;base64,${buf.toString("base64")}" alt="${safe(st.text)}" ${ZOOM_IMG_ATTRS}>`;

function renderPage({ run, mapText, shotHtml, sampleNote }) {
  const counts = { passed: 0, failed: 0, skipped: 0 };
  for (const sc of run.scenarios) counts[sc.status]++;
  const scenarios = run.scenarios
    .map((sc, i) => {
      const steps = sc.steps
        .map((st, j) => {
          const note = st.note === undefined ? "" : ` <span class="muted">— ${safe(st.note)}</span>`;
          return (
            `<div class="step"><strong>${KIND_RU[st.kind]}</strong> ${safe(st.text)} ` +
            `<span class="${st.status}">${STATUS_RU[st.status]}</span>${note}${shotHtml(i, j)}</div>`
          );
        })
        .join("\n");
      const note = sc.note === undefined ? "" : `<div class="muted">${safe(sc.note)}</div>`;
      return (
        `<section class="scenario"><h3>${safe(sc.feature)} · ${safe(sc.title)} ` +
        `<span class="${sc.status}">${STATUS_RU[sc.status]}</span></h3>${note}\n${steps}</section>`
      );
    })
    .join("\n");
  const map =
    typeof mapText === "string"
      ? `<pre>${safe(mapText)}</pre>`
      : `<p class="muted">Карты продукта нет: ${safe(mapText.missing)}</p>`;
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Срез ${safe(run.bead)} · ${safe(run.project)}</title>
<style>${CSS}</style></head><body>
<h1>Срез ${safe(run.bead)} · ${safe(run.project)}</h1>
<div class="meta">стенд ${safe(run.stand)} · ${safe(run.kind)} · ${safe(run.startedAt)} — ${safe(run.finishedAt)}</div>
${sampleNote === null ? "" : `<div class="sample">${sampleNote}</div>`}
<h2>Разбор</h2>
<ul>
${run.summary.map((l) => `<li>${safe(l)}</li>`).join("\n")}
</ul>
<h2>Итог</h2>
<p>пройдено ${counts.passed}, не пройдено ${counts.failed}, пропущено ${counts.skipped}</p>
<p class="muted">Клик по снимку открывает его в натуральном размере; Esc или клик по фону закрывает.</p>
${scenarios}
<h2>Карта продукта после обхода</h2>
${map}
${ZOOM_TAIL}
</body></html>
`;
}

/** { run, images: Map shot -> Buffer, mapText: строка | {missing}, maxBytes } -> { html, shown, total }. Диск не трогает. */
export function buildSlicePage({ run, images, mapText, maxBytes = MAX_BYTES }) {
  const bytes = (s) => Buffer.byteLength(s);
  const key = (i, j) => `${i}:${j}`;
  const refs = [];
  run.scenarios.forEach((sc, i) =>
    sc.steps.forEach((st, j) => {
      if (st.shot !== null) refs.push({ i, j, st, buf: images.get(st.shot) });
    }),
  );
  const total = refs.length;
  const missing = (st) => `<div class="missing">снимка нет: ${safe(st.shot)}</div>`;
  const dropped = `<div class="missing">снимок не вошёл в предел страницы</div>`;
  const make = (included, sampled) => {
    const shotHtml = (i, j) => {
      const ref = refs.find((r) => r.i === i && r.j === j);
      if (!ref) return "";
      if (ref.buf === undefined) return missing(ref.st);
      return included.has(key(i, j)) ? imgTag(ref.st, ref.buf) : dropped;
    };
    const shown = refs.filter((r) => included.has(key(r.i, r.j))).length;
    const sampleNote = sampled
      ? `Выборка ключевых кадров: показано ${shown} из ${total} снимков — страница не больше ${maxBytes} байт.`
      : null;
    return { html: renderPage({ run, mapText, shotHtml, sampleNote }), shown };
  };

  const available = refs.filter((r) => r.buf !== undefined);
  const all = make(new Set(available.map((r) => key(r.i, r.j))), false);
  if (bytes(all.html) <= maxBytes) return { html: all.html, shown: all.shown, total };

  // Выборка: порядок приоритета, жадно по размеру.
  const order = [];
  const seen = new Set();
  const take = (r) => {
    if (r && !seen.has(key(r.i, r.j))) {
      seen.add(key(r.i, r.j));
      order.push(r);
    }
  };
  available.filter((r) => r.st.status === "failed").forEach(take);
  run.scenarios.forEach((_, i) => take([...available].reverse().find((r) => r.i === i)));
  available.forEach(take);

  const base = make(new Set(), true);
  let size = bytes(base.html);
  if (size > maxBytes) throw new UiError(`Страница без снимков ${size} байт — больше предела ${maxBytes}.`, 1);
  const chosen = new Set();
  for (const r of order) {
    const delta = bytes(imgTag(r.st, r.buf)) - bytes(dropped);
    if (size + delta <= maxBytes) {
      chosen.add(key(r.i, r.j));
      size += delta;
    }
  }
  // Счётчик в пометке мог прибавить пару байт: при превышении снимаем последний выбранный.
  let page = make(chosen, true);
  while (bytes(page.html) > maxBytes && chosen.size > 0) {
    chosen.delete([...chosen].pop());
    page = make(chosen, true);
  }
  return { html: page.html, shown: page.shown, total };
}

// ─── диск и cli ──────────────────────────────────────────────────────────────

/** Читает run.json, снимки и карту, пишет page.html -> { file, bytes, shown, total }. */
export async function runPage(project, { task }, deps = {}) {
  const warn = deps.warn ?? ((text) => process.stderr.write(`${text}\n`));
  const dir = path.join(project.uiLocal, task);
  const runFile = path.join(dir, "run.json");
  if (!fs.existsSync(runFile)) throw new UiError(`нет ${runFile}: сначала обход validator`, 2);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(runFile, "utf8"));
  } catch (err) {
    throw new UiError(`${runFile}: не разобрать JSON — ${String(err.message).split("\n")[0]}`, 2);
  }
  const run = validateRun(parsed);
  if (run.bead !== task) throw new UiError(`run.json: bead «${run.bead}» не совпал с --task «${task}»`, 2);
  if (run.project !== project.name) {
    throw new UiError(`run.json: project «${run.project}» не совпал с проектом «${project.name}»`, 2);
  }

  const images = new Map();
  for (const sc of run.scenarios) {
    for (const st of sc.steps) {
      if (st.shot === null) continue;
      try {
        images.set(st.shot, fs.readFileSync(path.join(dir, st.shot)));
      } catch (err) {
        if (err.code !== "ENOENT") throw err;
        warn(`page: нет снимка ${path.join(dir, st.shot)}`);
      }
    }
  }

  let mapText;
  if (!project.productMapPath) mapText = { missing: "у проекта нет productMap" };
  else if (!fs.existsSync(project.productMapPath)) mapText = { missing: `нет файла ${project.productMapPath}` };
  else mapText = fs.readFileSync(project.productMapPath, "utf8");

  const { html, shown, total } = buildSlicePage({ run, images, mapText });
  ensureUiLocal(project);
  const file = path.join(dir, "page.html");
  fs.writeFileSync(file, html);
  return { file, bytes: Buffer.byteLength(html), shown, total };
}

/** argv (без --project) -> { task }. */
function parseArgs(argv) {
  const fail = (message) => new UiError(`${message}\n${USAGE}`, 2);
  const [sub, ...rest] = argv;
  if (sub !== "build") throw fail(sub === undefined ? "Нужна подкоманда build." : `Неизвестная подкоманда «${sub}».`);
  let task = null;
  parseFlags(rest, {
    values: { "--task": (value) => { task = value; } },
    allowEmpty: true,
    missing: () => fail("Нужен --task <id>."),
    onUnknown: extraArg(fail),
  });
  if (task === null || !TASK_RE.test(task)) throw fail("Нужен --task <id>.");
  return { task };
}

export async function cli(argv, ctx = {}) {
  const { name, rest } = takeProjectFlag(argv);
  const args = parseArgs(rest);
  const project = loadProject({ cwd: ctx.cwd ?? process.cwd(), name, projectsDir: ctx.projectsDir });
  const deps = ctx.deps ?? {};
  const res = await runPage(project, args, deps);
  (deps.write ?? ((text) => process.stdout.write(text)))(
    `${res.file}\nСтраница: ${res.bytes} байт, снимков ${res.shown} из ${res.total}\n`,
  );
  return 0;
}
