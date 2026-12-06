// sources-sync — что изменилось в источниках (отдельный репозиторий) после коммита verify.sources.commit (harness-9w7o.13).
// `sources-sync [--project <имя>] [--to <ref>] [--no-fetch] [--apply]`; ctx = { cwd, projectsDir, project, write, exec }.
// Только чтение репозитория источников: fetch, rev-parse, diff, cat-file. --apply меняет лишь project.json проекта.
// Коды: 0 — изменений нет или коммит сдвинут; 1 — есть изменения / изменённые источники / пропавшие пути BPMN / fetch не удался;
// 2 — неверный вызов или настройки.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parseArgs as parseFlags } from "./common.mjs";
import { bpmnPaths } from "./bpmn.mjs";
import { UiError, loadProject, takeProjectFlag } from "./project.mjs";
import { gitSourceReader, loadRegistry, quoteProblems, verifyPaths } from "./rules.mjs";

export const USAGE = "Использование: node ~/.harness/ui/cli.mjs sources-sync [--project <имя>] [--to <ref>] [--no-fetch] [--apply]";
export const SOURCE_EXT = [".md", ".txt", ".bpmn"];

const byCode = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isSource = (p) => SOURCE_EXT.includes(path.extname(p).toLowerCase());
const nfc = (s) => s.normalize("NFC");

/** Разбор `git diff --name-status -z -M`: T — M, C — A (путь назначения); from только у R. */
export function parseNameStatus(text) {
  const parts = text.split("\0");
  const entries = [];
  for (let i = 0; i < parts.length && parts[i] !== ""; ) {
    const code = parts[i][0];
    if (code === "R" || code === "C") {
      const [src, dst] = [parts[i + 1], parts[i + 2]];
      entries.push(code === "R" ? { status: "R", path: dst, from: src } : { status: "A", path: dst, from: null });
      i += 3;
    } else {
      entries.push({ status: code === "T" ? "M" : code, path: parts[i + 1], from: null });
      i += 2;
    }
  }
  return entries;
}

/** Пути BPMN из bpmn-paths.json, которых нет на новом коммите: [{ file, process, key }]. */
export function missingBpmnPaths(entries, files, read) {
  const state = new Map();
  for (const f of files) {
    if (f.status === "D" || f.status === "M") state.set(f.path, f.status);
    else if (f.status === "R") state.set(f.from, "D");
  }
  const alive = new Map();
  const keysOf = (file) => {
    if (!alive.has(file)) {
      let keys = null;
      try {
        const xml = read(file);
        if (xml !== null) keys = new Set(bpmnPaths(xml).flatMap((p) => p.paths.map((x) => `${p.id}\0${x.key}`)));
      } catch {
        keys = null;
      }
      alive.set(file, keys);
    }
    return alive.get(file);
  };
  return entries
    .filter((e) => state.has(e.file) && (state.get(e.file) === "D" || !keysOf(e.file)?.has(`${e.process}\0${e.key}`)))
    .map((e) => ({ file: e.file, process: e.process, key: e.key }));
}

function parseArgs(argv) {
  const { name, rest } = takeProjectFlag(argv);
  const opts = { name, to: "origin/HEAD", fetch: true, apply: false };
  const fail = () => new UiError(USAGE, 2);
  parseFlags(rest, {
    values: {
      "--to": (value) => {
        if (value.startsWith("-")) throw fail();
        opts.to = value;
      },
    },
    switches: { "--no-fetch": () => { opts.fetch = false; }, "--apply": () => { opts.apply = true; } },
    equals: false,
    allowEmpty: true,
    missing: fail,
    onUnknown: () => { throw fail(); },
  });
  return opts;
}

function loadBpmnEntries(projectDir) {
  const file = path.join(projectDir, "bpmn-paths.json");
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw new UiError(`${file}: неверный bpmn-paths.json — не читается: ${err.message}`, 2);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new UiError(`${file}: неверный bpmn-paths.json — не JSON: ${err.message}`, 2);
  }
  if (!raw || !Array.isArray(raw.paths)) throw new UiError(`${file}: неверный bpmn-paths.json — нет массива paths`, 2);
  return raw.paths;
}

/** Единственное вхождение `"<from>"` в project.json -> `"<to>"`, атомарно (временный файл рядом + rename). */
function shiftCommit(projectDir, from, to) {
  const file = path.join(projectDir, "project.json");
  const text = fs.readFileSync(file, "utf8");
  const needle = `"${from}"`;
  const count = text.split(needle).length - 1;
  if (count !== 1) throw new UiError(`в ${file} коммит ${from} встречается ${count} раз`, 2);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text.replace(needle, () => `"${to}"`));
  fs.renameSync(tmp, file);
  return file;
}

/** Файлы источников между коммитами с числом правил и признаком «новый без правил». */
function describeFiles(registry, entries) {
  const count = new Map();
  for (const rule of registry.rules) {
    for (const p of new Set(rule.sources.map((s) => nfc(s.path)))) count.set(p, (count.get(p) ?? 0) + 1);
  }
  const rulesOn = (p) => count.get(nfc(p)) ?? 0;
  return entries
    .filter((e) => isSource(e.path))
    .sort((a, b) => byCode(a.path, b.path))
    .map((e) => ({
      ...e,
      rules: rulesOn(e.from ?? e.path),
      fresh: (e.status === "A" || e.status === "R") && rulesOn(e.path) === 0,
    }));
}

/**
 * Сверка источников: { repo, from, to, files, changed, lostPaths, applied, note }.
 * note — итоговая строка блокировки или сдвига при --apply.
 */
export function sourcesSync(project, { to = "origin/HEAD", fetch = true, apply = false, exec = execFileSync } = {}) {
  const registry = loadRegistry(project);
  if (!registry) throw new UiError(`у проекта ${project.name} нет verify в project.json`, 2);
  const { repo, commit: from } = verifyPaths(project);
  const git = (...args) => exec("git", ["-C", repo, ...args], { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  if (fetch) {
    try {
      git("fetch", "--quiet", "origin");
    } catch {
      throw new UiError(`git fetch в ${repo} не удался`, 1);
    }
  }
  let target;
  try {
    target = git("rev-parse", "--verify", `${to}^{commit}`).trim();
  } catch {
    throw new UiError(`нет ${to} в ${repo}`, 2);
  }
  try {
    git("cat-file", "-e", `${from}^{commit}`);
  } catch {
    throw new UiError(`нет коммита источников ${from} в ${repo}`, 2);
  }
  const result = { repo, from, to: target, files: [], changed: [], lostPaths: [], applied: false, note: null };
  if (from === target) return result;
  result.files = describeFiles(registry, parseNameStatus(git("diff", "--name-status", "-z", "-M", from, target)));
  result.changed = quoteProblems(registry, gitSourceReader(repo, target, exec));
  if (!apply) return result;
  const rulesChanged = new Set(result.changed.map((c) => c.rule)).size;
  if (rulesChanged > 0) {
    result.note = `Коммит не сдвинут: правил с изменённым источником — ${rulesChanged}`;
    return result;
  }
  const entries = loadBpmnEntries(project.projectDir);
  if (entries) result.lostPaths = missingBpmnPaths(entries, result.files, gitSourceReader(repo, target, exec));
  if (result.lostPaths.length > 0) {
    result.note = `Коммит не сдвинут: путей BPMN пропало — ${result.lostPaths.length}`;
    return result;
  }
  const file = shiftCommit(project.projectDir, from, target);
  result.applied = true;
  result.note = `Коммит источников сдвинут: ${from.slice(0, 12)} -> ${target.slice(0, 12)} (${file})`;
  return result;
}

const fileLine = (f) => {
  if (f.status === "R") return `R ${f.from} -> ${f.path} — правил: ${f.rules}`;
  if (f.status === "A" && f.rules === 0) return `A ${f.path} — новый, правил нет`;
  return `${f.status} ${f.path} — правил: ${f.rules}`;
};

export function formatSync(result) {
  const { repo, from, to, files, changed, lostPaths, note } = result;
  if (from === to) return `Источники ${repo}: изменений нет (${from.slice(0, 12)})\n`;
  const rules = new Set(changed.map((c) => c.rule)).size;
  const lines = [`Источники ${repo}: ${from.slice(0, 12)}..${to.slice(0, 12)}`, ...files.map(fileLine)];
  for (const c of changed) lines.push(`Источник изменился: ${c.rule} источник ${c.source} (${c.address}): ${c.text}`);
  lines.push(`Файлов: ${files.length}, правил с изменённым источником: ${rules}, новых файлов без правил: ${files.filter((f) => f.fresh).length}`);
  for (const l of lostPaths) lines.push(`Путь BPMN пропал: ${l.file} ${l.process} ${l.key}`);
  if (note) lines.push(note);
  return `${lines.join("\n")}\n`;
}

export async function cli(argv, ctx = {}) {
  const opts = parseArgs(argv);
  const project = ctx.project ?? loadProject({ cwd: ctx.cwd ?? process.cwd(), name: opts.name, projectsDir: ctx.projectsDir });
  const write = ctx.write ?? ((s) => process.stdout.write(s));
  const result = sourcesSync(project, { to: opts.to, fetch: opts.fetch, apply: opts.apply, exec: ctx.exec });
  write(formatSync(result));
  if (result.applied) return 0;
  return result.files.length + result.changed.length > 0 || result.note ? 1 : 0;
}
