// decisions-answers — разбор файла ответов владельца и чистое применение ответов к реестру и решениям (harness-9w7o.7).
// Вынесено из decisions.mjs; его экспорты parseAnswers и applyAnswers — отсюда. Форматы реестра и решений — rules.mjs.
//
// AnswersFile — файл ответов `{ version: 1, answers: [Answer] }` (его собирает оркестратор из выгрузки db).
// Answer — тело ОДНОГО документа db-коллекции answers (id документа — docId(card)); своего `answers` и `version` у Answer нет:
//  Answer { card: "dispute:<R-id>" | "finding:<Result.test>", choice, date: ГГГГ-ММ-ДД,
//           text: обязателен и непуст у own и expected, у остальных нельзя; rule: R-id, обязателен у finding, у dispute нельзя }
//  choice: dispute — side1|side2|stage2|own; finding — bug|expected|stage2. Неизвестное поле или повтор card — UiError 2
//  `<файл>: answers[i]: поле <имя> — <что не так>`.
// Любой переход правила в owner (спор, находка expected или stage2) удаляет result2: owner с result2 parseRegistry отвергает.

import { UiError } from "./project.mjs";
import { RULE_ID_RE, findRule } from "./rules.mjs";

const ANSWER_KEYS = ["card", "choice", "date", "text", "rule"];
const CHOICES = { dispute: ["side1", "side2", "stage2", "own"], finding: ["bug", "expected", "stage2"] };
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v) => typeof v === "string" && v.trim() !== "";
const isDate = (v) => {
  if (typeof v !== "string" || !/^\d{4}-\d\d-\d\d$/.test(v)) return false;
  const [y, m, d] = v.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};

/** card -> вид карточки (dispute | finding); неверный вид, повтор или dispute без R-id — ошибка. */
function cardKind(a, seen, f) {
  const m = typeof a.card === "string" ? /^(dispute|finding):([^]+)$/.exec(a.card) : null;
  if (!m) f("card", "нужен вид dispute:R-001 или finding:<файл> > <название>");
  if (seen.has(a.card)) f("card", "повтор");
  seen.add(a.card);
  if (m[1] === "dispute" && !RULE_ID_RE.test(m[2])) f("card", `«${a.card}» — после dispute: нужен R-id`);
  return m[1];
}

function checkAnswer(a, i, { seen, fail }) {
  const f = (field, what) => fail(`answers[${i}]`, field, what);
  if (!isObj(a)) f("(корень)", "ожидается объект");
  const nested = "version" in a || "answers" in a ? " (вложенный файл ответов: в answers кладут тела документов db, а не файлы)" : "";
  for (const key of Object.keys(a)) if (!ANSWER_KEYS.includes(key)) f(key, `неизвестное поле${nested}`);
  const kind = cardKind(a, seen, f);
  const dispute = kind === "dispute";
  if (!CHOICES[kind].includes(a.choice)) f("choice", `«${a.choice}» — нужно ${CHOICES[kind].join(", ")}`);
  if (!isDate(a.date)) f("date", `«${a.date}» — нужна реальная дата ГГГГ-ММ-ДД`);
  const wantText = a.choice === "own" || a.choice === "expected";
  if (wantText ? !isStr(a.text) : a.text !== undefined) f("text", wantText ? "обязателен и непуст" : "нельзя");
  if (dispute ? a.rule !== undefined : !RULE_ID_RE.test(a.rule ?? "")) f("rule", dispute ? "у dispute нельзя" : "у finding обязателен R-id");
}

/** Текст файла ответов -> AnswersFile { version: 1, answers: [Answer] }; нарушение формата — UiError 2. */
export function parseAnswers(text, file = "answers.json") {
  const fail = (where, field, what) => {
    throw new UiError(`${file}: ${where}: поле ${field} — ${what}`, 2);
  };
  let raw;
  try {
    raw = JSON.parse(text.replace(/^﻿/, ""));
  } catch (err) {
    fail("(корень)", "(корень)", `не JSON: ${err.message}`);
  }
  if (!isObj(raw)) fail("(корень)", "(корень)", "ожидается объект JSON");
  for (const key of Object.keys(raw)) if (key !== "version" && key !== "answers") fail("(корень)", key, "неизвестное поле");
  if (raw.version !== 1) fail("(корень)", "version", "нужно 1");
  if (!Array.isArray(raw.answers)) fail("(корень)", "answers", "ожидается массив");
  const seen = new Set();
  raw.answers.forEach((a, i) => checkAnswer(a, i, { seen, fail }));
  return raw;
}

const stage2Line = (id) => `правило ${id} стало этапом 2: сценарии карты с ним правит оркестратор`;
const withText = (a) => (a.text === undefined ? {} : { text: a.text });

function toOwner(rule, decision) {
  delete rule.result2;
  rule.status = "owner";
  rule.decision = decision;
  if (decision.choice === "stage2") rule.stage = 2;
}

function applyDispute({ reg, dec, lines, problems, newId }, a) {
  const id = a.card.slice("dispute:".length);
  const rule = findRule(reg, id);
  if (!rule) return void problems.push(`${a.card} — правила ${id} нет в реестре`);
  if (rule.status === "owner") return void lines.push(`уже решено: ${a.card} (${rule.decision.id})`);
  if (rule.status !== "disputed") return void problems.push(`${a.card} — правило ${id} не спорное (status ${rule.status}), решать нечего`);
  const did = newId();
  if (a.choice === "side2") rule.result = rule.result2;
  if (a.choice === "own") rule.result = a.text;
  toOwner(rule, { id: did, date: a.date, choice: a.choice });
  dec.decisions.push({ id: did, date: a.date, kind: "dispute", rule: id, choice: a.choice, ...withText(a) });
  lines.push(`${did}: ${a.card} — ${a.choice}`);
  if (a.choice === "stage2") lines.push(stage2Line(id));
}

function applyFinding({ reg, dec, lines, problems, newId }, a) {
  const test = a.card.slice("finding:".length);
  const prior = dec.decisions.find((d) => d.kind === "finding" && d.test === test);
  if (prior) return void lines.push(`уже решено: ${a.card} (${prior.id})`);
  const rule = findRule(reg, a.rule);
  if (!rule) return void problems.push(`${a.card} — правила ${a.rule} нет в реестре`);
  const did = newId();
  const bug = a.choice === "bug";
  if (a.choice === "expected") rule.result = a.text;
  if (!bug) toOwner(rule, { id: did, date: a.date, choice: a.choice });
  dec.decisions.push({ id: did, date: a.date, kind: "finding", rule: a.rule, choice: a.choice, ...withText(a), test, ...(bug ? { bead: null } : {}) });
  lines.push(`${did}: ${a.card} — ${a.choice}`);
  if (bug) lines.push(`баг: ${test} — ${a.rule}`);
  if (a.choice === "stage2") lines.push(stage2Line(a.rule));
}

/** Следующий номер D-NNN: max по decisions.json и rule.decision реестра, плюс 1. */
function nextNumber(registry, decisions) {
  const ids = [...decisions.decisions.map((d) => d.id), ...registry.rules.map((r) => r.decision?.id).filter(Boolean)];
  return Math.max(0, ...ids.map((id) => Number(id.slice(2)))) + 1;
}

/** Чистая: Answer по порядку файла -> { registry, decisions, lines, problems }; входные объекты не меняются. */
export function applyAnswers({ registry, decisions, answers }) {
  const reg = structuredClone(registry);
  const dec = structuredClone(decisions);
  let next = nextNumber(reg, dec);
  const state = { reg, dec, lines: [], problems: [], newId: () => `D-${String(next++).padStart(3, "0")}` };
  for (const a of answers) (a.card.startsWith("dispute:") ? applyDispute : applyFinding)(state, a);
  return { registry: reg, decisions: dec, lines: state.lines, problems: state.problems };
}
