// tests-run — прогон тестов проекта на стенде задачи без LLM (harness-9w7o.6).
//
// `tests-run --task <id> [--base <ref>]`: файлы <verify.tests>/*.verify.mjs гоняются через node:test run();
// с --base — только фичи карты, чей путь «Код:» задет `git diff --name-only <ref>`, отбор по имени теста
// «<фича> › …». Итог — <фронт>/.ui-local/<id>/verify.json (формат — rules.mjs), снимок и trace — verify/<slug>.{png,zip}.
// Коды: 0 — красных нет, кроме «на разборе»; 1 — красный с решением владельца или файл тестов не выполнился;
// 2 — неверный вызов, настройки, имя теста вне грамматики. Стенд — только local (поднимает stand up).
// События node:test подаёт deps.runTests; deps = { runTests, changedFiles, now, write }.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { run as nodeTestRun } from "node:test";

import { parseArgs as parseFlags, extraArg } from "./common.mjs";
import { ensureUiLocal } from "./layout.mjs";
import { parseMap } from "./map.mjs";
import { UiError, loadProject, takeProjectFlag } from "./project.mjs";
import { parseDecisions, parseResults, verifyPaths } from "./rules.mjs";
import { resolveStandTask } from "./stand.mjs";
import { artifactSlug, parseTestName } from "./verify-kit.mjs";

export const USAGE = "Использование: node ~/.harness/ui/cli.mjs tests-run --task <id> [--base <ref>] [--grep <шаблон>] [--project <имя>]";
const TASK_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** argv (без --project) -> { task, base | null, grep | null }. */
export function parseArgs(argv) {
  const fail = (what) => new UiError(`${what}\n${USAGE}`, 2);
  const out = { task: null, base: null, grep: null };
  parseFlags(argv, {
    values: {
      "--task": (value) => { out.task = value; },
      "--base": (value) => { out.base = value; },
      "--grep": (value) => { out.grep = value; },
    },
    missing: (flag) => fail(`Нужно значение для ${flag}.`),
    onUnknown: extraArg(fail),
  });
  if (out.task === null || !TASK_RE.test(out.task)) throw fail("Нужен --task <id>.");
  return out;
}

/** Файлы, изменённые относительно base (пути от git-корня, через /). */
export function changedFiles(repoRoot, base) {
  try {
    const text = execFileSync("git", ["-C", repoRoot, "-c", "core.quotepath=off", "diff", "--name-only", base], {
      encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    return text.split(/\r?\n/).filter(Boolean);
  } catch {
    throw new UiError(`--base «${base}»: не git-ссылка`, 2);
  }
}

const norm = (p) => p.replaceAll("\\", "/").replace(/\/+$/, "");

/** Названия фич карты, чей путь «Код:» равен изменённому файлу или содержит его. */
export function selectFeatures(map, changed) {
  const files = changed.map(norm);
  return map.features
    .filter((f) => f.code.some((c) => files.some((file) => file === norm(c.path) || file.startsWith(`${norm(c.path)}/`))))
    .map((f) => f.name);
}

/** Первая строка; строка с «:» в конце (assert без сообщения) дополняется следующей непустой — значениями сравнения. */
function firstLine(s) {
  const lines = String(s ?? "").split(/\r?\n/).map((l) => l.trim());
  const next = lines.slice(1).find(Boolean);
  return lines[0].endsWith(":") && next ? `${lines[0]} ${next}` : lines[0];
}
/** Первая строка «Error: …» из stderr файла (событий test:stderr), если есть. */
function stderrError(chunks) {
  return (chunks ?? []).join("").split(/\r?\n/).map((l) => l.trim()).find((l) => /^\w*Error\b/.test(l)) ?? null;
}
const errorText = (data) => firstLine(data.details?.error?.cause?.message) || firstLine(data.details?.error?.message) || "тест упал";

/** stderr файлов тестов: абсолютный путь файла -> куски из событий test:stderr. */
function stderrByFile(events) {
  const stderr = new Map();
  for (const { type, data } of events) {
    if (type !== "test:stderr" || !data.file) continue;
    const key = path.resolve(data.file);
    stderr.set(key, [...(stderr.get(key) ?? []), data.message ?? ""]);
  }
  return stderr;
}

const isFileEvent = (data) => Boolean(data.file) && path.resolve(data.name) === path.resolve(data.file);

/** Событие -> null (в итог не идёт), { problem } или { parsed } — разобранное имя теста. */
function classify({ type, data }, stderr) {
  if ((type !== "test:pass" && type !== "test:fail") || (data.nesting ?? 0) !== 0) return null;
  if (type === "test:pass" && isFileEvent(data)) return null; // name = файл: ни один тест не подошёл под шаблон
  if (type === "test:pass" && (data.skip || data.todo)) {
    return { problem: { code: 1, text: `тест ${data.name} пропущен (skip/todo) без согласия владельца` } };
  }
  const parsed = parseTestName(data.name);
  if (parsed) return { parsed };
  return {
    problem: type === "test:fail" && isFileEvent(data)
      ? { code: 1, text: `файл ${data.name} не выполнился: ${stderrError(stderr.get(path.resolve(data.file))) ?? errorText(data)}` }
      : { code: 2, text: `тест «${data.name}» без правил: нужно «<фича> › <название> [R-…]»` },
  };
}

/** Тест верхнего уровня с разобранным именем -> Result (формат — rules.mjs). */
function toResult({ type, data }, parsed, { testsDir, map, decisions }) {
  const failed = type === "test:fail";
  const test = `${path.relative(testsDir, data.file).split(path.sep).join("/")} > ${data.name}`;
  const feature = map.features.find((f) => f.name === parsed.feature);
  const scenario = feature?.scenarios.some((s) => s.title === parsed.title) ? { feature: parsed.feature, title: parsed.title } : null;
  const slug = artifactSlug(data.name);
  return {
    test,
    rules: parsed.rules,
    scenario,
    status: failed ? "failed" : "passed",
    review: failed && !decisions.some((d) => d.kind === "finding" && d.test === test),
    error: failed ? errorText(data) : null,
    shot: failed && scenario ? `verify/${slug}.png` : null,
    trace: failed ? `verify/${slug}.zip` : null,
    durationMs: Math.round(data.details?.duration_ms ?? 0),
  };
}

/** События node:test -> { results, problems: [{ code, text }] }. Вложенные и пропущенные тесты в результат не идут;
 * явный skip/todo — проблема (код 1); файл, упавший при импорте (name = путь файла), — проблема с причиной из test:stderr. */
export function toResults(events, { testsDir, map, decisions }) {
  const results = [];
  const problems = [];
  const stderr = stderrByFile(events);
  for (const event of events) {
    const kind = classify(event, stderr);
    if (kind?.problem) problems.push(kind.problem);
    else if (kind) results.push(toResult(event, kind.parsed, { testsDir, map, decisions }));
  }
  return { results, problems };
}

/** node:test run() с HARNESS_VERIFY_DIR на время прогона. */
async function* nodeRunTests({ files, testNamePatterns, verifyDir, standDir = verifyDir }) {
  const prev = { verify: process.env.HARNESS_VERIFY_DIR, stand: process.env.HARNESS_STAND_DIR };
  process.env.HARNESS_VERIFY_DIR = verifyDir;
  process.env.HARNESS_STAND_DIR = standDir;
  try {
    yield* nodeTestRun({ files, concurrency: 1, timeout: 120000, ...(testNamePatterns ? { testNamePatterns } : {}) });
  } finally {
    if (prev.verify === undefined) delete process.env.HARNESS_VERIFY_DIR;
    else process.env.HARNESS_VERIFY_DIR = prev.verify;
    if (prev.stand === undefined) delete process.env.HARNESS_STAND_DIR;
    else process.env.HARNESS_STAND_DIR = prev.stand;
  }
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** --grep: RegExp по имени теста, не RegExp — подстрока. Условие стоит в начале шаблона и складывается с отбором по фиче. */
function grepLookahead(grep) {
  try {
    new RegExp(grep);
    return `(?=.*(?:${grep}))`;
  } catch {
    return `(?=.*${escapeRe(grep)})`;
  }
}

/** Проверки до прогона -> { paths, map, files, uiDir }. */
function prepare(project, task) {
  const paths = verifyPaths(project);
  if (!paths) throw new UiError(`у проекта ${project.name} нет verify в project.json`, 2);
  if (!project.productMapPath) throw new UiError(`у проекта ${project.name} нет productMap в project.json`, 2);
  let files = [];
  try {
    files = fs.readdirSync(paths.tests).filter((f) => f.endsWith(".verify.mjs")).sort().map((f) => path.join(paths.tests, f));
  } catch {
    // каталога нет — то же, что пустой
  }
  if (files.length === 0) throw new UiError(`нет тестов: ${path.join(paths.tests, "*.verify.mjs")}`, 2);
  const uiDir = path.join(project.uiLocal, task);
  const standTask = resolveStandTask(project, task);
  const standDir = path.join(project.uiLocal, standTask);
  const standFile = path.join(standDir, "stand.json");
  if (!fs.existsSync(standFile)) throw new UiError(`нет ${standFile}: сначала stand up`, 1);
  const stand = JSON.parse(fs.readFileSync(standFile, "utf8")).stand;
  if (stand !== "local") throw new UiError(`tests-run: только стенд local, а в ${standFile} — ${stand}`, 2);
  const map = parseMap(fs.readFileSync(project.productMapPath, "utf8"));
  return { paths, map, files, uiDir, standDir, standTask };
}

function cleanArtifacts(dir) {
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir)) if (/\.(png|zip)$/.test(f)) fs.rmSync(path.join(dir, f));
}

/** Прогон -> код выхода. */
export async function run(project, { task, base, grep = null }, deps = {}) {
  const write = deps.write ?? ((t) => process.stdout.write(t));
  const { paths, map, files, uiDir, standDir, standTask } = prepare(project, task);
  if (standTask !== task) write(`стенд эпика ${standTask}\n`);
  const verifyFile = path.join(uiDir, "verify.json");
  const startedAt = (deps.now ?? (() => new Date()))();
  let testNamePatterns;
  let events = [];
  if (base !== null) {
    const features = selectFeatures(map, (deps.changedFiles ?? changedFiles)(project.repoRoot, base));
    testNamePatterns = features.map((f) => `^${grep === null ? "" : grepLookahead(grep)}${escapeRe(f)} › `);
    if (features.length === 0) write(`Задетых фич нет (база ${base}) — ${verifyFile}\n`);
  } else if (grep !== null) {
    testNamePatterns = [`^${grepLookahead(grep)}`];
  }
  if (testNamePatterns === undefined || testNamePatterns.length > 0) {
    cleanArtifacts(path.join(uiDir, "verify"));
    for await (const ev of (deps.runTests ?? nodeRunTests)({ files, testNamePatterns, verifyDir: uiDir, standDir })) events.push(ev);
  }
  const decisions = fs.existsSync(paths.decisions) ? parseDecisions(fs.readFileSync(paths.decisions, "utf8"), paths.decisions).decisions : [];
  const { results, problems } = toResults(events, { testsDir: paths.tests, map, decisions });
  const fatal = problems.find((p) => p.code === 2);
  if (fatal) throw new UiError(fatal.text, 2);
  const text = `${JSON.stringify({
    version: 1, bead: task, project: project.name, stand: "local",
    startedAt: startedAt.toISOString(), finishedAt: (deps.now ?? (() => new Date()))().toISOString(), results,
  }, null, 2)}\n`;
  parseResults(text, verifyFile);
  ensureUiLocal(project);
  fs.writeFileSync(verifyFile, text);
  return report(results, problems, { uiDir, verifyFile, decisions, write });
}

/** Печатает красные и итог -> код выхода. */
function report(results, problems, { uiDir, verifyFile, decisions, write }) {
  for (const p of problems) write(`${p.text}\n`);
  const reds = results.filter((r) => r.status === "failed");
  for (const r of reds) {
    for (const rel of [r.shot, r.trace]) {
      if (rel && !fs.existsSync(path.join(uiDir, rel))) write(`нет файла: ${path.join(uiDir, rel)}\n`);
    }
    const d = decisions.find((x) => x.kind === "finding" && x.test === r.test);
    write(`красный: ${r.test} — ${r.error}${r.review ? " (на разборе)" : ` (решение ${d.id}: ${d.choice})`}\n`);
  }
  const review = reds.filter((r) => r.review).length;
  write(`Тестов ${results.length}: зелёных ${results.length - reds.length}, красных ${reds.length} (на разборе ${review}) — ${verifyFile}\n`);
  return reds.length > review || problems.length > 0 ? 1 : 0;
}

export async function cli(argv, ctx = {}) {
  const { name, rest } = takeProjectFlag(argv);
  const args = parseArgs(rest);
  const project = loadProject({ cwd: ctx.cwd ?? process.cwd(), name, projectsDir: ctx.projectsDir });
  return run(project, args, ctx.deps ?? {});
}
