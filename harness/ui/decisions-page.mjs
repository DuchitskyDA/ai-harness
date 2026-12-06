// decisions-page — страницы решений и находок для владельца, один HTML на страницу (harness-9w7o.7).
// renderDecisionsPage({ project, disputes }) и renderFindingsPage({ project, task, findings, verifyFile }) -> строка HTML;
// карточки — из collectCards (decisions.mjs). Публикует оркестратор: приватный артефакт с capabilities { db: {} }.
// Ответ владельца — документ коллекции db `answers` с id docId(card); тело документа — Answer { card, choice, date, text?, rule? } (decisions.mjs).
// docId считается здесь, при сборке, и лежит в JSON карточек (поле doc): страница в браузере его не вычисляет.
// Самодостаточна: ни внешних шрифтов и библиотек. Весь текст — escapeHtml; карточки в <script type="application/json" id="cards">,
// «<» в JSON пишется как <. Скрипт страницы: db через claude.use("db"); null — кнопки disabled и строка про опубликованную страницу.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { MAX_BYTES, ZOOM_CSS, ZOOM_IMG_ATTRS, ZOOM_TAIL } from "./compare.mjs";
import { UiError } from "./project.mjs";

const KIND_RU = { bpmn: "BPMN", md: "документ", transcript: "транскрипт", notes: "пересказ" };
const NO_DB = "Ответы сохраняются только на опубликованной странице claude.ai";

const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

/** id документа ответа в db: "a" + 20 знаков sha1 от card. */
export const docId = (card) => `a${createHash("sha1").update(card).digest("hex").slice(0, 20)}`;

// Раскладка: колонка карточек до 72rem; в карточке стороны спора рядом (на узком экране друг под другом), кнопки решения снизу.
const DARK = "--fg: #ececf0; --bg: #17171a; --line: #3a3a42; --soft: #222226; --muted: #9a9aa4; --accent: #8fb0ff; --on-accent: #0d1633; --bad: #ff8a80; color-scheme: dark;";
const CSS = `
:root { --fg: #1c1c1e; --bg: #fff; --line: #d9d9de; --soft: #f4f4f6; --muted: #6b6b73; --accent: #1f4fd6; --on-accent: #fff; --bad: #b3261e;
  --mono: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace; color-scheme: light; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { ${DARK} } }
:root[data-theme="dark"] { ${DARK} }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; padding: 24px 16px; background: var(--bg); color: var(--fg); font: 14px/1.5 system-ui, sans-serif; }
main { max-width: 72rem; margin-inline: auto; }
h1 { font-size: 1.25rem; margin: 0 0 4px; text-wrap: balance; }
.meta { color: var(--muted); margin: 0 0 16px; }
.muted { color: var(--muted); }
.banner, .none { padding: 12px 16px; border: 1px dashed var(--line); border-radius: 6px; background: var(--soft); }
.card { display: grid; gap: 12px; margin-block: 16px; padding: 16px; border: 1px solid var(--line); border-radius: 8px; }
.card h2 { margin: 0; font-size: 1rem; overflow-wrap: anywhere; }
.card p { margin: 0; }
.sides { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 20rem), 1fr)); gap: 12px; }
.side { min-width: 0; padding: 12px; background: var(--soft); border-radius: 6px; }
.side h3 { margin: 0 0 4px; font-size: 0.75rem; letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted); }
.result { font-weight: 600; margin-bottom: 8px; }
ul { margin: 0; padding: 0; list-style: none; display: grid; gap: 8px; }
blockquote { margin: 4px 0 0; padding-left: 10px; border-left: 2px solid var(--line); overflow-wrap: anywhere; }
.addr { font-family: var(--mono); font-size: 0.8rem; color: var(--muted); overflow-wrap: anywhere; }
.kind { font-size: 0.75rem; padding: 0 6px; border: 1px solid var(--line); border-radius: 4px; }
pre { margin: 0; padding: 8px 12px; white-space: pre-wrap; overflow-wrap: anywhere; font: 0.85rem var(--mono); background: var(--soft); border-radius: 6px; }
.test { font-family: var(--mono); }
.acts { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
button, select { font: inherit; color: var(--fg); background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 6px 14px; min-height: 40px; }
button { cursor: pointer; }
button:hover:not(:disabled) { border-color: var(--accent); }
button[aria-pressed="true"] { color: var(--on-accent); background: var(--accent); border-color: var(--accent); }
button:disabled { opacity: 0.5; cursor: not-allowed; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.own { display: grid; gap: 8px; }
textarea { width: 100%; min-height: 4.5rem; font: inherit; color: var(--fg); background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 8px; }
.state { color: var(--muted); }
.state.err, .failed { color: var(--bad); }
img[data-zoom] { max-width: 100%; height: auto; display: block; cursor: zoom-in; border: 1px solid var(--line); border-radius: 4px; }
${ZOOM_CSS}
`.trim();

const SCRIPT = `
(async function () {
  var cards = JSON.parse(document.getElementById("cards").textContent);
  var LABEL = { side1: "Сторона 1", side2: "Сторона 2", stage2: "Этап 2", own: "Своё правило", bug: "Баг", expected: "ОР — приложение право" };
  var db = null;
  try { db = await window.claude?.use?.("db") ?? null; } catch (e) { db = null; }
  var banner = document.getElementById("nodb");
  var box = function (doc) { return document.querySelector('[data-doc="' + doc + '"]'); };
  var say = function (b, msg, bad) { var s = b.querySelector(".state"); s.textContent = msg; s.className = "state" + (bad ? " err" : ""); };
  var today = function () { var d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };
  function mark(b, a) {
    b.querySelectorAll("[data-choice]").forEach(function (x) { x.setAttribute("aria-pressed", String(x.dataset.choice === a.choice)); });
    var sel = b.querySelector("select");
    if (sel && a.rule) sel.value = a.rule;
    say(b, "Выбрано: " + LABEL[a.choice] + (a.text ? " — " + a.text : "") + " (" + a.date + ")", false);
  }
  async function save(c, b, choice, text) {
    var a = { card: c.card, choice: choice, date: today() };
    if (text !== undefined) a.text = text;
    if (c.kind === "finding") a.rule = b.querySelector("select") ? b.querySelector("select").value : c.rules[0].id;
    try { await db.collection("answers").doc(c.doc).set(a); mark(b, a); } catch (e) { say(b, "Не сохранилось: " + (e && e.message ? e.message : e), true); }
  }
  if (!db) { banner.hidden = false; return; }
  document.querySelectorAll("button[disabled]").forEach(function (x) { x.disabled = false; });
  document.addEventListener("click", function (e) {
    var btn = e.target.closest ? e.target.closest("button") : null;
    var b = btn && btn.closest("[data-doc]");
    if (!b) return;
    var c = cards.find(function (x) { return x.doc === b.dataset.doc; });
    var own = b.querySelector(".own");
    if (btn.dataset.choice === "own" || btn.dataset.choice === "expected") {
      own.hidden = false; own.dataset.choice = btn.dataset.choice; own.querySelector("textarea").focus();
    } else if (btn.dataset.choice) {
      save(c, b, btn.dataset.choice);
    } else if (btn.dataset.save !== undefined) {
      var text = own.querySelector("textarea").value.trim();
      if (text === "") say(b, "Текст не может быть пустым", true); else save(c, b, own.dataset.choice, text);
    }
  });
  try {
    var snap = await db.collection("answers").get();
    snap.docs.forEach(function (d) { var c = cards.find(function (x) { return x.doc === d.id; }); if (c && box(c.doc)) mark(box(c.doc), d.data()); });
  } catch (e) { banner.textContent = "Сохранённые ответы не прочитались: " + (e && e.message ? e.message : e); banner.hidden = false; }
})();
`.trim();

const button = (choice, label) => `<button type="button" data-choice="${choice}" disabled>${label}</button>`;
const ownBox = (doc, label) =>
  `<div class="own" hidden><label for="t-${doc}">${label}</label><textarea id="t-${doc}"></textarea><div><button type="button" data-save disabled>Сохранить</button></div></div>`;
const state = '<p class="state" role="status" aria-live="polite"></p>';

function shell({ title, body, cards, zoom }) {
  const json = JSON.stringify(cards).replace(/</g, "\\u003c");
  const html = [
    "<!doctype html>",
    '<html lang="ru">',
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    `<title>${esc(title)}</title>`,
    `<style>${CSS}</style></head>`,
    `<body><main><h1>${esc(title)}</h1>`,
    '<p class="meta">Выбор сохраняется сразу; его можно сменить, действует последний.</p>',
    `<p class="banner" id="nodb" hidden>${NO_DB}</p>`,
    body,
    "</main>",
    `<script type="application/json" id="cards">${json}</script>`,
    zoom ? ZOOM_TAIL : "",
    `<script>${SCRIPT}</script>`,
    "</body></html>",
    "",
  ].join("\n");
  const size = Buffer.byteLength(html);
  if (size > MAX_BYTES) throw new UiError(`Страница вышла ${(size / 1_000_000).toFixed(1).replace(".", ",")} МБ (${size} байт) при пределе ${MAX_BYTES} байт.`, 1);
  return html;
}

const sourceItem = (s) => `<li><span class="kind">${KIND_RU[s.kind]}</span> <code class="addr">${esc(s.address)}</code><blockquote>${esc(s.quote)}</blockquote></li>`;

function disputeCard(c) {
  const sides = c.sides
    .map((s, i) => `<section class="side"><h3>Сторона ${i + 1}</h3><p class="result">${esc(s.result)}</p><ul>${s.sources.map(sourceItem).join("")}</ul></section>`)
    .join("");
  const acts = [button("side1", "Сторона 1"), button("side2", "Сторона 2"), button("stage2", "Этап 2"), button("own", "Своё правило")].join("");
  return (
    `<article class="card" data-doc="${c.doc}"><h2>${esc(c.rule)} · ${esc(c.feature)} · роль ${esc(c.role)} · этап ${esc(c.stage)}</h2><p>${esc(c.action)}</p>` +
    `<div class="sides">${sides}</div><div class="acts">${acts}</div>${ownBox(c.doc, "Своё правило: что должно получиться")}${state}</article>`
  );
}

export function renderDecisionsPage({ project, disputes }) {
  const body = disputes.length ? disputes.map(disputeCard).join("\n") : '<p class="none">Споров нет</p>';
  return shell({ title: `Споры реестра ${project.name}`, body, cards: disputes, zoom: false });
}

function shotHtml(c, dir) {
  if (c.shot === null) return "";
  const file = path.join(dir, c.shot);
  let png = null;
  try {
    png = fs.readFileSync(file);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  if (png === null) return `<p class="muted">снимка нет: ${esc(file)}</p>`;
  return `<img alt="${esc(c.test)}" src="data:image/png;base64,${png.toString("base64")}" ${ZOOM_IMG_ATTRS}>`;
}

function ruleItem(r) {
  const what = r.action === null ? "" : ` ${esc(r.action)} → ${esc(r.result)}`;
  const quote = r.source ? `<blockquote>${esc(r.source.quote)} <code class="addr">${esc(r.source.address)}</code></blockquote>` : "";
  return `<li><strong>${esc(r.id)}</strong>${what}${quote}</li>`;
}

function findingCard(c, dir) {
  const head = `<h2 class="test">${esc(c.test)}</h2><pre class="failed">${esc(c.error)}</pre><ul>${c.rules.map(ruleItem).join("")}</ul>`;
  const media = `${shotHtml(c, dir)}<p class="addr">trace: ${esc(c.trace)}</p>`;
  if (c.decision) {
    const d = c.decision;
    return `<article class="card" data-doc="${c.doc}">${head}${media}<p class="state">Решено: ${esc(d.choice)} (${esc(d.id)}, ${esc(d.date)})</p></article>`;
  }
  const pick = c.rules.length > 1
    ? `<label for="r-${c.doc}">Правило</label><select id="r-${c.doc}">${c.rules.map((r) => `<option value="${esc(r.id)}">${esc(r.id)}</option>`).join("")}</select>`
    : "";
  const acts = `${pick}${button("bug", "Баг")}${button("expected", "ОР — приложение право")}${button("stage2", "Этап 2")}`;
  return `<article class="card" data-doc="${c.doc}">${head}${media}<div class="acts">${acts}</div>${ownBox(c.doc, "Как правильно")}${state}</article>`;
}

export function renderFindingsPage({ project, task, findings, verifyFile }) {
  const dir = path.join(project.uiLocal, task);
  let body = `<p class="none">Прогона нет: ${esc(verifyFile)}</p>`;
  if (findings !== null) body = findings.length ? findings.map((c) => findingCard(c, dir)).join("\n") : '<p class="none">Красных тестов нет</p>';
  return shell({ title: `Находки прогона ${project.name}`, body, cards: findings ?? [], zoom: true });
}
