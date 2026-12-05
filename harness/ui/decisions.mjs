// decisions — страницы решений и находок для владельца и забор его ответов в реестр (harness-9w7o.7).
// `decisions build --task <id>`     <фронт>/.ui-local/<id>/decisions.html и findings.html (вёрстка — decisions-page.mjs);
// `decisions pull <ответы.json>... [--apply]`  ответы владельца -> реестр правил и decisions.json; без --apply файлы не меняются.
// ctx = { cwd, projectsDir, project, write }. Коды: 0; 1 — есть проблемы (R-id нет в реестре, спор по правилу без спора), файлы не пишутся;
// 2 — неверный вызов, нет verify или реестра, неверный формат ответов.
// Формат ответов (AnswersFile и Answer), parseAnswers и applyAnswers — decisions-answers.mjs (здесь реэкспорт); форматы реестра,
// результатов и решений — rules.mjs. docId карточки считается при сборке и кладётся в JSON карточек (поле doc): в браузере синхронного sha1 нет.

import fs from "node:fs";
import path from "node:path";

import { applyAnswers, parseAnswers } from "./decisions-answers.mjs";
import { docId, renderDecisionsPage, renderFindingsPage } from "./decisions-page.mjs";
import { RESERVED, ensureUiLocal } from "./layout.mjs";
import { UiError, loadProject, takeProjectFlag } from "./project.mjs";
import { findRule, loadRegistry, parseDecisions, parseRegistry, parseResults, verifyPaths } from "./rules.mjs";

export { applyAnswers, parseAnswers };

export const USAGE = [
  "Использование: node ~/.harness/ui/cli.mjs decisions build --task <id> [--project <имя>]",
  "               node ~/.harness/ui/cli.mjs decisions pull <ответы.json>... [--apply] [--project <имя>]",
].join("\n");

const TASK_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ser = (x) => `${JSON.stringify(x, null, 2)}\n`;

// ─── карточки ───────────────────────────────────────────────────────────────────

const sourceView = (s) => ({ kind: s.kind, address: `${s.path}${s.kind === "bpmn" ? "#" : ":"}${s.at}`, quote: s.quote });

/** Реестр, решения (или null) и результаты прогона (или null) -> { disputes, findings } — карточки страниц. */
export function collectCards({ registry, decisions, results }) {
  const disputes = registry.rules
    .filter((r) => r.status === "disputed")
    .map((r) => {
      const card = `dispute:${r.id}`;
      const side = (n, result) => ({ result, sources: r.sources.filter((s) => s.side === n).map(sourceView) });
      return { card, doc: docId(card), kind: "dispute", rule: r.id, feature: r.feature, role: r.role, stage: r.stage, action: r.action, sides: [side(1, r.result), side(2, r.result2)] };
    });
  const findings = (results?.results ?? [])
    .filter((x) => x.status === "failed")
    .map((x) => {
      const card = `finding:${x.test}`;
      const done = decisions?.decisions.find((d) => d.kind === "finding" && d.test === x.test);
      const rules = x.rules.map((id) => {
        const r = findRule(registry, id);
        return { id, action: r?.action ?? null, result: r?.result ?? null, source: r?.sources[0] ? sourceView(r.sources[0]) : null };
      });
      const decision = done ? { id: done.id, date: done.date, choice: done.choice } : null;
      return { card, doc: docId(card), kind: "finding", test: x.test, error: x.error, shot: x.shot, trace: x.trace, rules, decision };
    });
  return { disputes, findings };
}

// ─── диск и cli ─────────────────────────────────────────────────────────────────

function readOptional(file, parse) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw new UiError(`${file}: не читается — ${err.message}`, 2);
  }
  return parse(text, file);
}

function readDecisions(project, file) {
  const dec = readOptional(file, parseDecisions);
  if (dec && dec.project !== project.name) throw new UiError(`${file}: (корень): поле project — «${dec.project}», а проект «${project.name}»`, 2);
  return dec;
}

function needRegistry(project) {
  const registry = loadRegistry(project);
  if (!registry) throw new UiError(`у проекта ${project.name} нет verify в project.json`, 2);
  return registry;
}

/** Страницы задачи на диск -> { files: [decisions.html, findings.html], disputes, failed, verifyFile (путь, если прогона нет) }. */
export function buildPages(project, { task }) {
  const registry = needRegistry(project);
  const verifyFile = path.join(project.uiLocal, task, "verify.json");
  const results = readOptional(verifyFile, parseResults);
  const decisions = readDecisions(project, verifyPaths(project).decisions);
  const cards = collectCards({ registry, decisions, results });
  const pages = [
    ["decisions.html", renderDecisionsPage({ project, disputes: cards.disputes })],
    ["findings.html", renderFindingsPage({ project, task, findings: results ? cards.findings : null, verifyFile })],
  ];
  ensureUiLocal(project);
  const files = pages.map(([name, html]) => {
    const file = path.join(project.uiLocal, task, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, html);
    return file;
  });
  return { files, disputes: cards.disputes.length, failed: cards.findings.length, verifyFile: results ? null : verifyFile };
}

/** Временные файлы рядом, затем rename: до записи всех не меняется ни один. */
function writeAll(entries) {
  const tmps = [];
  try {
    for (const [file, text] of entries) {
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, text);
      tmps.push([tmp, file]);
    }
  } catch (err) {
    for (const [tmp] of tmps) fs.rmSync(tmp, { force: true });
    throw err;
  }
  for (const [tmp, file] of tmps) fs.renameSync(tmp, file);
}

function pull(project, { files, apply }, write) {
  const registry = needRegistry(project);
  const paths = verifyPaths(project);
  const decisions = readDecisions(project, paths.decisions) ?? { version: 1, project: project.name, decisions: [] };
  const answers = files.flatMap((f) => {
    const text = readOptional(f, (t) => t);
    if (text === null) throw new UiError(`${f}: нет файла ответов`, 2);
    return parseAnswers(text, f).answers;
  });
  const res = applyAnswers({ registry, decisions, answers });
  if (res.problems.length > 0) {
    write(`${[...res.problems.map((p) => `проблема: ${p}`), `Проблем: ${res.problems.length}, файлы не изменены`].join("\n")}\n`);
    return 1;
  }
  const entries = [[paths.rules, res.registry, registry], [paths.decisions, res.decisions, decisions]]
    .filter(([, after, before]) => ser(after) !== ser(before))
    .map(([file, after]) => [file, ser(after)]);
  parseRegistry(ser(res.registry), paths.rules);
  parseDecisions(ser(res.decisions), paths.decisions);
  write(res.lines.map((l) => `${l}\n`).join(""));
  if (!apply) write("пробный прогон: файлы не изменены (добавь --apply)\n");
  else if (entries.length === 0) write("изменений нет, файлы не тронуты\n");
  else {
    writeAll(entries);
    write(`записано: ${entries.map(([file]) => file).join(", ")}\n`);
  }
  return 0;
}

function parseArgs(sub, args) {
  const usage = new UiError(USAGE, 2);
  if (sub === "build") {
    const task = args[0] === "--task" ? args[1] : /^--task=(.+)$/.exec(args[0] ?? "")?.[1];
    const extra = args[0] === "--task" ? args.length > 2 : args.length > 1;
    if (!task || extra || !TASK_RE.test(task) || task.includes("..") || RESERVED.includes(task)) throw usage;
    return { task };
  }
  if (sub === "pull") {
    const files = args.filter((a) => !a.startsWith("--"));
    const flags = args.filter((a) => a.startsWith("--"));
    if (files.length === 0 || flags.some((a) => a !== "--apply")) throw usage;
    return { files, apply: flags.length > 0 };
  }
  throw usage;
}

export async function cli(argv, ctx = {}) {
  const { name, rest } = takeProjectFlag(argv);
  const [sub, ...args] = rest;
  const opts = parseArgs(sub, args);
  const project = ctx.project ?? loadProject({ cwd: ctx.cwd ?? process.cwd(), name, projectsDir: ctx.projectsDir });
  const write = ctx.write ?? ((s) => process.stdout.write(s));
  if (sub === "pull") return pull(project, opts, write);
  const res = buildPages(project, opts);
  const missing = res.verifyFile ? [`Прогона нет: ${res.verifyFile}`] : [];
  write(`${[...res.files, ...missing, `споров ${res.disputes}, красных ${res.failed}`].join("\n")}\n`);
  return 0;
}
