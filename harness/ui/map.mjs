// map — сверка карты продукта с кодом (harness-iqoo.4).
//
// Грамматика карты — в шапке project.mjs (раздел «Карта продукта»), пример — fixtures/product-map.md.
// Коды: 0 — расхождений нет; 1 — расхождения в значениях (перечень строк `<путь>:<N>: <текст>`);
// 2 — неверный вызов, нет productMap или файла карты, нарушена грамматика (UiError 2).
//
// API: parseMap(text) — только грамматика, значения Статус/Стенд/Проверено как есть; у сценария
// source: null (строки «- Источник:» нет) или { line, rules: string[] }, пустой rules — «реализационный»;
// checkMap(map, { repoRoot, projectName, registry = null }) -> [{ line, text }] по возрастанию строки;
// registry — реестр правил проекта (loadRegistry) для проверки ссылок «- Источник: R-…»;
// runCheck(project) -> { file, problems, features, scenarios }; cli(argv, ctx = {}), ctx = { cwd?, projectsDir?, deps: { write } }.

import fs from "node:fs";
import path from "node:path";

import { UiError, loadProject, takeProjectFlag } from "./project.mjs";
import { RULE_ID_RE, findRule, loadRegistry } from "./rules.mjs";

export const USAGE = "Использование: node ~/.harness/ui/cli.mjs map check [--project <имя>]";

const DASH = "—";
const STATUSES = ["проверено", "не проверено", "сломано"];
const STANDS = ["local", "develop", DASH];
const FEATURE_FIELDS = [
  ["Статус", "status"],
  ["Стенд", "stand"],
  ["Проверено", "checked"],
];
const STEPS = [
  ["Дано", "given"],
  ["Когда", "when"],
  ["Тогда", "then"],
];

const IMPL = "реализационный";
const QUOTES = /[«»„“”‟"]/g;

function bad(line, what) {
  return new UiError(`строка ${line}: ${what}`, 2);
}

/** Строка «- Источник: …» -> { line, rules }; значение вне грамматики — UiError 2. */
function parseSourceLine(st, title) {
  const value = /^- Источник:\s*(.*)$/.exec(st.t)[1].trim();
  const rules = value === IMPL ? [] : value.split(/\s*,\s*/);
  if (value === "" || !rules.every((r) => value === IMPL || RULE_ID_RE.test(r))) {
    throw bad(st.n, `в сценарии «${title}» строка «- Источник:» — R-id через «, » или «${IMPL}»`);
  }
  return { line: st.n, rules };
}

/** Ключ сравнения названий сценариев: все виды кавычек — одна, пробелы сведены. */
function titleKey(title) {
  return title.replace(QUOTES, '"').replace(/\s+/g, " ").trim();
}

/** Значимые строки карты { n, t }: без пустых и цитат «> ». */
function mapLines(text) {
  const lines = [];
  text
    .replace(/^﻿/, "")
    .split(/\r?\n/)
    .forEach((raw, i) => {
      const t = raw.trim();
      if (t === "" || t.startsWith("> ")) return;
      lines.push({ n: i + 1, t });
    });
  return lines;
}

/** Курсор по строкам: peek — текущая, next — текущая со сдвигом. */
function cursor(lines) {
  let pos = 0;
  return { peek: () => lines[pos], next: () => lines[pos++] };
}

function readTitle(cur) {
  const head = cur.next();
  const titleMatch = head && /^# Карта продукта:\s*(.*)$/.exec(head.t);
  if (!titleMatch) throw bad(head?.n ?? 1, "первая строка должна быть «# Карта продукта: <имя>»");
  return { title: titleMatch[1].trim(), titleLine: head.n, features: [] };
}

function readCode(cur, feature, at) {
  const codeHead = cur.next();
  if (!codeHead || codeHead.t !== "Код:") throw bad(codeHead?.n ?? at, "ожидалась строка «Код:»");
  while (cur.peek() && /^- /.test(cur.peek().t)) {
    const c = cur.next();
    const p = c.t.slice(2).trim();
    if (p === "") throw bad(c.n, "пустой путь в «Код:»");
    feature.code.push({ path: p, line: c.n });
  }
  if (feature.code.length === 0) throw bad(codeHead.n, "под «Код:» нужна хотя бы одна строка «- <путь>»");
}

function readScenario(cur) {
  const s = cur.next();
  const sm = /^### Сценарий:\s*(.+)$/.exec(s.t);
  if (!sm) throw bad(s.n, `ожидалась «### Сценарий: <название>», найдено «${s.t}»`);
  const scenario = { title: sm[1].trim(), line: s.n };
  for (const [label, key] of STEPS) {
    const st = cur.next();
    const m = st && new RegExp(`^- ${label}:\\s*(.*)$`).exec(st.t);
    if (!m) throw bad(st?.n ?? s.n, `в сценарии «${scenario.title}» ожидалась строка «- ${label}: …»`);
    scenario[key] = m[1].trim();
  }
  scenario.source = cur.peek() && /^- Источник:/.test(cur.peek().t) ? parseSourceLine(cur.next(), scenario.title) : null;
  return scenario;
}

function readFeature(cur) {
  const l = cur.next();
  const fm = /^## Фича:\s*(.+)$/.exec(l.t);
  if (!fm) throw bad(l.n, `ожидалась «## Фича: <название>», найдено «${l.t}»`);
  const feature = { name: fm[1].trim(), line: l.n, status: "", stand: "", checked: "", code: [], scenarios: [] };
  for (const [label, key] of FEATURE_FIELDS) {
    const f = cur.next();
    const m = f && new RegExp(`^${label}:\\s*(.*)$`).exec(f.t);
    if (!m) throw bad(f?.n ?? l.n, `ожидалась строка «${label}: …»`);
    feature[key] = m[1].trim();
  }
  readCode(cur, feature, l.n);
  while (cur.peek() && cur.peek().t.startsWith("### ")) feature.scenarios.push(readScenario(cur));
  return feature;
}

/** Разбор грамматики карты. Нарушение — UiError 2 «строка <N>: <что>». */
export function parseMap(text) {
  const cur = cursor(mapLines(text));
  const map = readTitle(cur);
  while (cur.peek()) map.features.push(readFeature(cur));
  return map;
}

function isOutside(p, repoRoot) {
  if (path.isAbsolute(p) || /^[\\/]/.test(p) || /^[A-Za-z]:/.test(p)) return true;
  if (p.split(/[\\/]/).includes("..")) return true;
  const rel = path.relative(repoRoot, path.resolve(repoRoot, p));
  return rel.startsWith("..") || path.isAbsolute(rel);
}

function isRealDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

/** Ссылки «- Источник: R-…» сценария на реестр: нет реестра, нет правила, этап 2. */
function checkSourceRules(s, { who, registry, add }) {
  const at = s.source.line;
  if (s.source.rules.length > 0 && !registry) add(at, `${who}: ссылка на правила без verify в project.json`);
  if (!registry) return;
  for (const id of s.source.rules) {
    const rule = findRule(registry, id);
    if (!rule) add(at, `${who}: правила ${id} нет в реестре`);
    else if (rule.stage === 2) add(at, `${who}: правило ${id} — этап 2`);
  }
}

/** Расхождения карты с кодом и допустимыми значениями: [{ line, text }] по возрастанию строки. */
export function checkMap(map, { repoRoot, projectName, registry = null }) {
  const problems = [];
  const add = (line, text) => problems.push({ line, text });

  if (map.title !== projectName) add(map.titleLine, `заголовок называет «${map.title}», а проект — «${projectName}»`);

  const seen = new Set();
  for (const f of map.features) {
    const who = `фича «${f.name}»`;
    if (seen.has(f.name)) add(f.line, `${who} повторяется`);
    seen.add(f.name);
    if (f.scenarios.length === 0) add(f.line, `${who}: нет ни одного сценария`);
    if (!STATUSES.includes(f.status)) add(f.line, `${who}: Статус «${f.status}» — нужно проверено, не проверено или сломано`);
    if (!STANDS.includes(f.stand)) add(f.line, `${who}: Стенд «${f.stand}» — нужно local, develop или ${DASH}`);
    if (f.checked !== DASH && !isRealDate(f.checked)) {
      add(f.line, `${who}: Проверено «${f.checked}» — нужна дата ГГГГ-ММ-ДД или ${DASH}`);
    }
    if ((f.status === "не проверено") !== (f.stand === DASH && f.checked === DASH)) {
      add(f.line, `${who}: «не проверено» тогда и только тогда, когда Стенд и Проверено — «${DASH}»`);
    }
    for (const c of f.code) {
      if (isOutside(c.path, repoRoot)) {
        add(c.line, `${who}: путь «${c.path}» вне git-корня`);
        continue;
      }
      const target = path.resolve(repoRoot, c.path.replace(/[\\/]+$/, ""));
      let st;
      try {
        st = fs.statSync(target);
      } catch {
        add(c.line, `${who}: путь «${c.path}» не существует`);
        continue;
      }
      if (/[\\/]$/.test(c.path) && !st.isDirectory()) add(c.line, `${who}: путь «${c.path}» — не каталог`);
    }
    const titles = new Set();
    for (const s of f.scenarios) {
      const key = titleKey(s.title);
      if (titles.has(key)) add(s.line, `${who}: сценарий «${s.title}» повторяется`);
      titles.add(key);
      if (s.source) checkSourceRules(s, { who: `${who}: сценарий «${s.title}»`, registry, add });
    }
  }
  return problems.sort((a, b) => a.line - b.line);
}

/** Читает карту проекта и сверяет с кодом. */
export function runCheck(project) {
  const file = project.productMapPath;
  if (!file) throw new UiError(`у проекта ${project.name} нет productMap в project.json`, 2);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") throw new UiError(`нет файла карты ${file}`, 2);
    throw err;
  }
  let map;
  try {
    map = parseMap(text);
  } catch (err) {
    if (err instanceof UiError) throw new UiError(`${file}:${err.message.replace(/^строка /, "")}`, 2);
    throw err;
  }
  const linked = map.features.some((f) => f.scenarios.some((s) => s.source?.rules.length > 0));
  const registry = linked ? loadRegistry(project) : null;
  const problems = checkMap(map, { repoRoot: project.repoRoot, projectName: project.name, registry });
  return {
    file,
    problems,
    features: map.features.length,
    scenarios: map.features.reduce((n, f) => n + f.scenarios.length, 0),
  };
}

export async function cli(argv, ctx = {}) {
  const { name, rest } = takeProjectFlag(argv);
  if (rest.length !== 1 || rest[0] !== "check") throw new UiError(USAGE, 2);
  const project = loadProject({ cwd: ctx.cwd ?? process.cwd(), name, projectsDir: ctx.projectsDir });
  const write = ctx.deps?.write ?? ((text) => process.stdout.write(text));
  const { file, problems, features, scenarios } = runCheck(project);
  if (problems.length === 0) {
    write(`Карта ${file}: расхождений нет (фич ${features}, сценариев ${scenarios})\n`);
    return 0;
  }
  write(`${problems.map((p) => `${file}:${p.line}: ${p.text}`).join("\n")}\nРасхождений: ${problems.length}\n`);
  return 1;
}
