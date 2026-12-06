// rules — реестр правил, результаты прогона и решения владельца + проверка цитат (harness-9w7o.1).
// Этот файл — единственное описание трёх форматов; поле verify project.json — в project.mjs.
// Ошибки разбора — UiError 2: `<файл>: <R-id | D-id | (корень) | results[i]>: поле <имя> — <что не так>`.
// Все файлы — JSON UTF-8, пишутся как `JSON.stringify(x, null, 2) + "\n"`; неизвестное поле — ошибка.
//
// ─── Реестр (verify.rules, по умолчанию rules.json): { version: 1, project, rules: [Rule] } ───
//  Rule.id         ^R-\d{3,}$, уникален
//  Rule.refs       string[]; каждый ^(B-\d+|FR-\d[\w.-]*)$; может быть пустым
//  Rule.feature    непустая строка — название фичи карты
//  Rule.role       ^[a-z][a-z0-9-]*$; `system` — действие без пользователя
//  Rule.action, .result   непустые строки
//  Rule.stage      1 или 2
//  Rule.status     sourced | disputed | owner
//  Rule.sources    [Source]
//  Rule.result2    непустая строка; только у disputed — результат по стороне 2
//  Rule.decision   { id: ^D-\d{3,}$, date: реальная ГГГГ-ММ-ДД, choice: side1|side2|stage2|own|expected }
//  Source          { kind: bpmn|md|transcript|notes, path, at, quote, side? }
//    path   путь от корня репозитория источников (`\` -> `/`, без `..`)
//    at     bpmn — непустая строка, id элемента; остальные виды — целое >= 1, номер строки
//    quote  непустая строка; side — 1 или 2
//  kind notes — это и есть пометка «пересказ»; notes проигрывают transcript той же встречи (сверка — harness-9w7o.5).
//  Статусы:
//    sourced   источников >= 1; side, result2, decision нельзя
//    disputed  у каждого источника есть side, встречаются обе стороны; result2 обязателен; decision нельзя
//    owner     decision обязателен; источников может не быть; side допустим; result2 нельзя; choice stage2 — только при stage 2
//  Дословность: нормализация — `\r\n` -> `\n`, каждая серия `\s+` -> один пробел, обрезка краёв; регистр, ё/е, кавычки и
//  разметку md не трогаем. md, transcript, notes: нормализованная цитата — подстрока нормализованного текста от строки at
//  до конца файла, и совпадение начинается внутри нормализованной строки at. bpmn: тексты элемента с id = at — атрибут name
//  и текст дочерних text и documentation, сущности `&lt; &gt; &amp; &quot; &apos; &#N; &#xH;` раскрыты; цитата — подстрока одного из них.
//  Тексты проблем: «файла нет на коммите источников», «строки <at> нет (в файле <N>)», «элемента <id> нет», «цитата не найдена».
//
// ─── Результаты прогона (<фронт>/.ui-local/<id>/verify.json) ───
//  { version: 1, bead (id задачи из --task), project, stand: local|develop, startedAt, finishedAt (ISO UTC), results: [Result] }, results может быть пустым.
//  Result  { test: "<файл> > <название>", rules: [R-id] непустой, scenario: {feature, title}|null (API-проверка вне сценария),
//            status: passed|failed (skipped нет), review: boolean (true только у failed — «на разборе»),
//            error: непустая строка у failed, null у passed,
//            shot: у failed со scenario — ^verify/[A-Za-z0-9][A-Za-z0-9._-]*\.png$, иначе null,
//            trace: у failed — то же с .zip, у passed null, durationMs: целое >= 0 }
//
// ─── Решения владельца (verify.decisions, по умолчанию decisions.json): { version: 1, project, decisions: [Decision] } ───
//  Decision { id: ^D-\d{3,}$ уникален, date: реальная ГГГГ-ММ-ДД, kind: dispute|finding, rule: R-id,
//             choice: dispute — side1|side2|stage2|own; finding — bug|expected|stage2,
//             text: обязателен и непуст у own и expected, у остальных нельзя,
//             test: обязателен у finding, у dispute нельзя, bead: только у bug — строка (id задачи) или null }
//
// Счёт строк цитаты — как count_lines в harness/runtime/code_rules.py: число `\n` плюс 1, если текст не пуст и не кончается `\n`.
//
// «На разборе» (Result.review) = итог failed и нет решения находки (kind finding) с тем же test; Decision.test совпадает
// с Result.test (формат «<файл> > <название>»).
//
// Читатель источника read(relPath) -> string|null — шов проверки цитат: gitSourceReader (реальная работа) или файлы fixtures.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { UiError, loadProject, takeProjectFlag } from "./project.mjs";

export const RULE_ID_RE = /^R-\d{3,}$/;
export const SOURCE_KINDS = ["bpmn", "md", "transcript", "notes"];
const DECISION_ID_RE = /^D-\d{3,}$/;
const REF_RE = /^(B-\d+|FR-\d[\w.-]*)$/;
const ROLE_RE = /^[a-z][a-z0-9-]*$/;
const SHOT_RE = /^verify\/[A-Za-z0-9][A-Za-z0-9._-]*\.png$/;
const TRACE_RE = /^verify\/[A-Za-z0-9][A-Za-z0-9._-]*\.zip$/;
const ISO_UTC_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
const USAGE = "Использование: ui rules check [--project <имя>]";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v) => typeof v === "string" && v.trim() !== "";
const isInt = (v, min) => Number.isInteger(v) && v >= min;
const isDate = (v) => {
  if (typeof v !== "string" || !/^\d{4}-\d\d-\d\d$/.test(v)) return false;
  const [y, m, d] = v.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};

/** Замыкание ошибки: where — R-id, D-id, results[i] или (корень). */
function failer(file, where) {
  return (field, what) => {
    throw new UiError(`${file}: ${where}: поле ${field} — ${what}`, 2);
  };
}

/** Разбор JSON и общая шапка { version: 1, project, <listKey> }. */
function parseRoot(text, { file, listKey, extraKeys = [] }) {
  const fail = failer(file, "(корень)");
  let raw;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (err) {
    fail("(корень)", `не JSON: ${err.message}`);
  }
  if (!isObj(raw)) fail("(корень)", "ожидается объект JSON");
  const keys = ["version", "project", listKey, ...extraKeys];
  for (const key of Object.keys(raw)) if (!keys.includes(key)) fail(key, "неизвестное поле");
  if (raw.version !== 1) fail("version", "нужно 1");
  if (!isStr(raw.project)) fail("project", "ожидается непустая строка");
  if (!Array.isArray(raw[listKey])) fail(listKey, "ожидается массив");
  return raw;
}

/** Проверки с общим fail: exact — объект без лишних ключей, need — условие, oneOf — значение из списка. */
function checks(fail) {
  const need = (cond, field, what) => cond || fail(field, what);
  return {
    need,
    oneOf: (value, list, field) => need(list.includes(value), field, `«${value}» — нужно ${list.join(", ")}`),
    exact(value, keys, field = null) {
      if (!isObj(value)) fail(field ?? "(корень)", "ожидается объект");
      for (const key of Object.keys(value)) if (!keys.includes(key)) fail(field ? `${field}.${key}` : key, "неизвестное поле");
    },
  };
}

function parseSource(src, i, fail) {
  const { need, oneOf, exact } = checks(fail);
  const f = `sources[${i}]`;
  exact(src, ["kind", "path", "at", "quote", "side"], f);
  oneOf(src.kind, SOURCE_KINDS, `${f}.kind`);
  need(isStr(src.path), `${f}.path`, "ожидается непустая строка");
  const p = src.path.trim().replaceAll("\\", "/");
  need(!p.startsWith("/") && !/^[A-Za-z]:/.test(p) && !p.split("/").includes(".."), `${f}.path`, `путь «${src.path}» должен быть относительным, без ..`);
  if (src.kind === "bpmn") need(isStr(src.at), `${f}.at`, "у bpmn нужен id элемента (непустая строка)");
  else need(isInt(src.at, 1), `${f}.at`, "нужен номер строки (целое >= 1)");
  need(isStr(src.quote), `${f}.quote`, "ожидается непустая строка");
  if (src.side !== undefined) oneOf(src.side, [1, 2], `${f}.side`);
  return { ...src, path: p };
}

function parseRuleDecision(d, stage, fail) {
  const { need, oneOf, exact } = checks(fail);
  exact(d, ["id", "date", "choice"], "decision");
  need(typeof d.id === "string" && DECISION_ID_RE.test(d.id), "decision.id", "нужен вид D-001");
  need(isDate(d.date), "decision.date", `«${d.date}» — нужна реальная дата ГГГГ-ММ-ДД`);
  oneOf(d.choice, ["side1", "side2", "stage2", "own", "expected"], "decision.choice");
  need(d.choice !== "stage2" || stage === 2, "decision.choice", "stage2 требует stage 2");
}

function parseRule(rule, i, { file, seen }) {
  const where = isObj(rule) && typeof rule.id === "string" ? rule.id : `rules[${i}]`;
  const fail = failer(file, where);
  const { need, oneOf, exact } = checks(fail);
  exact(rule, ["id", "refs", "feature", "role", "action", "result", "stage", "status", "sources", "result2", "decision"]);
  need(typeof rule.id === "string" && RULE_ID_RE.test(rule.id), "id", "нужен вид R-001");
  need(!seen.has(rule.id), "id", "повтор");
  seen.add(rule.id);
  need(Array.isArray(rule.refs) && rule.refs.every((r) => typeof r === "string"), "refs", "ожидается массив строк");
  rule.refs.forEach((r, k) => need(REF_RE.test(r), `refs[${k}]`, `«${r}» — нужен вид B-1 или FR-1.2`));
  for (const key of ["feature", "action", "result"]) need(isStr(rule[key]), key, "ожидается непустая строка");
  need(typeof rule.role === "string" && ROLE_RE.test(rule.role), "role", "нужна роль вида initiator или system");
  oneOf(rule.stage, [1, 2], "stage");
  oneOf(rule.status, ["sourced", "disputed", "owner"], "status");
  need(Array.isArray(rule.sources), "sources", "ожидается массив");
  const sources = rule.sources.map((s, k) => parseSource(s, k, fail));
  if (rule.result2 !== undefined) need(isStr(rule.result2), "result2", "ожидается непустая строка");
  const { status } = rule;
  need(status === "disputed" || rule.result2 === undefined, "result2", `у ${status} нельзя`);
  need(status === "owner" || rule.decision === undefined, "decision", `у ${status} нельзя`);
  if (status === "sourced") {
    need(sources.length >= 1, "sources", "нужен хотя бы один источник");
    sources.forEach((s, k) => need(s.side === undefined, `sources[${k}].side`, "у sourced нельзя"));
  } else if (status === "disputed") {
    sources.forEach((s, k) => need(s.side !== undefined, `sources[${k}].side`, "у disputed обязательно"));
    need(sources.some((s) => s.side === 1) && sources.some((s) => s.side === 2), "sources", "нужны обе стороны (side 1 и 2)");
    need(rule.result2 !== undefined, "result2", "обязательное поле у disputed");
  } else {
    need(rule.decision !== undefined, "decision", "обязательное поле у owner");
    parseRuleDecision(rule.decision, rule.stage, fail);
  }
  return { ...rule, sources };
}

/** Текст реестра -> { version: 1, project, rules }. */
export function parseRegistry(text, file = "rules.json") {
  const raw = parseRoot(text, { file, listKey: "rules" });
  const seen = new Set();
  return { ...raw, rules: raw.rules.map((r, i) => parseRule(r, i, { file, seen })) };
}

function parseResult(res, i, file) {
  const fail = failer(file, `results[${i}]`);
  const { need, oneOf, exact } = checks(fail);
  exact(res, ["test", "rules", "scenario", "status", "review", "error", "shot", "trace", "durationMs"]);
  need(isStr(res.test), "test", "ожидается непустая строка");
  need(Array.isArray(res.rules) && res.rules.length > 0 && res.rules.every((r) => RULE_ID_RE.test(r)), "rules", "нужен непустой массив R-id");
  if (res.scenario !== null) {
    exact(res.scenario, ["feature", "title"], "scenario");
    need(isStr(res.scenario.feature) && isStr(res.scenario.title), "scenario", "нужны feature и title");
  }
  need(res.status !== "skipped", "status", "skipped не бывает: пропущенное в результат не попадает");
  oneOf(res.status, ["passed", "failed"], "status");
  const failed = res.status === "failed";
  need(typeof res.review === "boolean" && (!res.review || failed), "review", "boolean, true только у failed");
  need(failed ? isStr(res.error) : res.error === null, "error", failed ? "у failed нужна непустая строка" : "у passed только null");
  const shotWanted = failed && res.scenario !== null;
  need(shotWanted ? SHOT_RE.test(res.shot ?? "") : res.shot === null, "shot", shotWanted ? "нужен путь verify/<имя>.png" : "здесь только null");
  need(failed ? TRACE_RE.test(res.trace ?? "") : res.trace === null, "trace", failed ? "нужен путь verify/<имя>.zip" : "у passed только null");
  need(isInt(res.durationMs, 0), "durationMs", "нужно целое >= 0");
}

/** Текст результатов прогона -> { version: 1, bead, project, stand, startedAt, finishedAt, results }. */
export function parseResults(text, file = "verify.json") {
  const raw = parseRoot(text, { file, listKey: "results", extraKeys: ["bead", "stand", "startedAt", "finishedAt"] });
  const { need, oneOf } = checks(failer(file, "(корень)"));
  need(isStr(raw.bead), "bead", "ожидается непустая строка");
  oneOf(raw.stand, ["local", "develop"], "stand");
  for (const key of ["startedAt", "finishedAt"]) need(ISO_UTC_RE.test(raw[key] ?? "") && !Number.isNaN(Date.parse(raw[key])), key, "нужна дата ISO UTC");
  raw.results.forEach((r, i) => parseResult(r, i, file));
  return raw;
}

function parseDecision(d, i, { file, seen }) {
  const { need, oneOf, exact } = checks(failer(file, isObj(d) && typeof d.id === "string" ? d.id : `decisions[${i}]`));
  exact(d, ["id", "date", "kind", "rule", "choice", "text", "test", "bead"]);
  need(typeof d.id === "string" && DECISION_ID_RE.test(d.id), "id", "нужен вид D-001");
  need(!seen.has(d.id), "id", "повтор");
  seen.add(d.id);
  need(isDate(d.date), "date", `«${d.date}» — нужна реальная дата ГГГГ-ММ-ДД`);
  oneOf(d.kind, ["dispute", "finding"], "kind");
  need(typeof d.rule === "string" && RULE_ID_RE.test(d.rule), "rule", "нужен R-id");
  const dispute = d.kind === "dispute";
  oneOf(d.choice, dispute ? ["side1", "side2", "stage2", "own"] : ["bug", "expected", "stage2"], "choice");
  const wantText = d.choice === "own" || d.choice === "expected";
  need(wantText ? isStr(d.text) : d.text === undefined, "text", wantText ? "обязателен и непуст" : "нельзя");
  need(dispute ? d.test === undefined : isStr(d.test), "test", dispute ? "у dispute нельзя" : "у finding обязателен");
  need(d.bead === undefined || (d.choice === "bug" && (d.bead === null || isStr(d.bead))), "bead", "только у bug: строка или null");
}

/** Текст решений -> { version: 1, project, decisions }. */
export function parseDecisions(text, file = "decisions.json") {
  const raw = parseRoot(text, { file, listKey: "decisions" });
  const seen = new Set();
  raw.decisions.forEach((d, i) => parseDecision(d, i, { file, seen }));
  return raw;
}

/** Правило по R-id или null. */
export function findRule(registry, id) {
  return registry.rules.find((r) => r.id === id) ?? null;
}

/** Абсолютные пути проверки или null без verify. repo с `~` — от домашнего каталога, остальное — от projects/<имя>/. */
export function verifyPaths(project) {
  const v = project.verify;
  if (!v) return null;
  const { repo } = v.sources;
  const home = /^~(?:[\\/]|$)/.test(repo);
  return {
    repo: home ? path.join(os.homedir(), repo.slice(1)) : repo,
    commit: v.sources.commit,
    rules: path.join(project.projectDir, v.rules),
    decisions: path.join(project.projectDir, v.decisions),
    tests: path.join(project.projectDir, v.tests),
  };
}

/** Реестр проекта или null без verify; нет файла или чужой project — UiError 2. */
export function loadRegistry(project) {
  const paths = verifyPaths(project);
  if (!paths) return null;
  let text;
  try {
    text = fs.readFileSync(paths.rules, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") throw new UiError(`${paths.rules}: нет файла реестра`, 2);
    throw new UiError(`${paths.rules}: не читается — ${err.message}`, 2);
  }
  const registry = parseRegistry(text, paths.rules);
  if (registry.project !== project.name) {
    failer(paths.rules, "(корень)")("project", `«${registry.project}», а проект «${project.name}»`);
  }
  return registry;
}

/** read(relPath) по коммиту: `git cat-file blob <commit>:<relPath>`; любой сбой — null. */
export function gitSourceReader(repo, commit, exec = execFileSync) {
  const cache = new Map();
  return (relPath) => {
    const rel = relPath.normalize("NFC"); // дерево источников в NFC, на macOS путь может прийти в NFD
    if (cache.has(rel)) return cache.get(rel);
    let text = null;
    try {
      text = exec("git", ["-C", repo, "cat-file", "blob", `${commit}:${rel}`], {
        encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      text = null;
    }
    cache.set(rel, text);
    return text;
  };
}

/** Есть ли коммит в репозитории источников (нет репозитория или git — тоже false). */
function hasCommit(repo, commit) {
  try {
    execFileSync("git", ["-C", repo, "cat-file", "-e", `${commit}^{commit}`], { windowsHide: true, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const normalize = (s) => s.replaceAll("\r\n", "\n").replace(/\s+/g, " ").trim();

const ENTITIES = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const decodeEntities = (s) =>
  s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (m, e) => {
    if (e[0] !== "#") return ENTITIES[e];
    const code = e[1] === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });

/** Тексты bpmn-элемента с id: name и дочерние text/documentation. null — элемента нет. */
function bpmnTexts(xml, id) {
  const esc = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const open = new RegExp(`<([\\w:.-]+)((?:\\s[^>]*?)?\\sid=(["'])${esc}\\3[^>]*?)(/?)>`).exec(xml);
  if (!open) return null;
  const texts = [];
  const name = /\sname=(?:"([^"]*)"|'([^']*)')/.exec(open[2]);
  if (name) texts.push(name[1] ?? name[2]);
  if (open[4] !== "/") {
    const end = xml.indexOf(`</${open[1]}>`, open.index + open[0].length);
    const body = xml.slice(open.index + open[0].length, end === -1 ? xml.length : end);
    for (const m of body.matchAll(/<(?:[\w.-]+:)?(?:text|documentation)\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?(?:text|documentation)>/g)) texts.push(m[1]);
  }
  return texts.map((t) => normalize(decodeEntities(t)));
}

/** Текст проблемы цитаты в источнике или null, если цитата дословно найдена. */
function sourceProblem(src, text) {
  if (text === null) return "файла нет на коммите источников";
  const quote = normalize(src.quote);
  if (src.kind === "bpmn") {
    const texts = bpmnTexts(text, src.at);
    if (texts === null) return `элемента ${src.at} нет`;
    return texts.some((t) => t.includes(quote)) ? null : "цитата не найдена";
  }
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  if (src.at > lines.length) return `строки ${src.at} нет (в файле ${lines.length})`;
  const idx = normalize(lines.slice(src.at - 1).join("\n")).indexOf(quote);
  return idx !== -1 && idx < normalize(lines[src.at - 1]).length ? null : "цитата не найдена";
}

/** Проблемные цитаты реестра: [{ rule, source (с 1), address, text }]. */
export function quoteProblems(registry, read) {
  const cache = new Map();
  const get = (rel) => {
    if (!cache.has(rel)) cache.set(rel, read(rel));
    return cache.get(rel);
  };
  const problems = [];
  for (const rule of registry.rules) {
    rule.sources.forEach((src, i) => {
      const text = sourceProblem(src, get(src.path));
      if (text) problems.push({ rule: rule.id, source: i + 1, address: `${src.path}:${src.at}`, text });
    });
  }
  return problems;
}

/** Проверка цитат проекта: { file, rules, problems }. read по умолчанию — gitSourceReader на коммите verify. */
export function checkQuotes(project, { read } = {}) {
  const registry = loadRegistry(project);
  if (!registry) throw new UiError(`у проекта ${project.name} нет verify в project.json`, 2);
  const paths = verifyPaths(project);
  if (!read && !hasCommit(paths.repo, paths.commit)) {
    throw new UiError(`нет коммита источников ${paths.commit} в ${paths.repo}`, 2);
  }
  const reader = read ?? gitSourceReader(paths.repo, paths.commit);
  return { file: paths.rules, rules: registry.rules.length, problems: quoteProblems(registry, reader) };
}

/** `rules check [--project <имя>]`: 0 — проблем нет, 1 — есть, 2 — неверный вызов, нет verify или реестра. */
export function cli(argv, ctx = {}) {
  const { name, rest } = takeProjectFlag(argv);
  if (rest.length !== 1 || rest[0] !== "check") throw new UiError(USAGE, 2);
  const project = ctx.project ?? loadProject({ cwd: ctx.cwd ?? process.cwd(), name, projectsDir: ctx.projectsDir });
  const write = ctx.write ?? ((s) => process.stdout.write(s));
  const { file, rules, problems } = checkQuotes(project, { read: ctx.read });
  const lines = problems.map((p) => `${file}: ${p.rule} источник ${p.source} (${p.address}): ${p.text}`);
  write(`${[...lines, `Правил: ${rules}, отклонено: ${new Set(problems.map((p) => p.rule)).size}`].join("\n")}\n`);
  return problems.length === 0 ? 0 : 1;
}
