// coverage — покрытие реестра правил и путей BPMN сценариями карты продукта (harness-9w7o.8).
//
// `coverage check [--project <имя>]`: каждое правило этапа 1 стоит в «- Источник:» сценария или в пометке
// «> Без сценария[ в paths[<i>], …]: R-…, R-… — <причина>»; каждый covered-путь bpmn-paths.json назван в сценарии токеном paths[<i>].
// Коды: 0 — проблем нет; 1 — есть; 2 — неверный вызов, нет verify, реестра или карты (UiError 2).
//
// API: coverageProblems({ map, mapText, registry, paths, roles, files? }) -> { problems: string[], owner: string[], counts };
// map — parseMap, mapText — текст карты (пометки в нём parseMap пропускает), paths — массив путей или null,
// roles — ключи stands.local.login.roles или null, files — { map, rules, paths } для префиксов строк;
// runCoverage(project) -> { lines, code }; cli(argv, ctx = {}), ctx = { cwd?, projectsDir?, project?, write? | deps.write? }.

import fs from "node:fs";
import path from "node:path";

import { parseMap } from "./map.mjs";
import { NOTE_FORMAT, NOTE_HEAD, parseNoteLine } from "./notes.mjs";
import { UiError, loadProject, takeProjectFlag } from "./project.mjs";
import { findRule, loadRegistry, verifyPaths } from "./rules.mjs";

export const USAGE = "Использование: node ~/.harness/ui/cli.mjs coverage check [--project <имя>]";

const NO_PATHS = "bpmn-paths.json нет — пути не проверены";

/** Пометки карты: [{ line, ids }] и проблемы формата/реестра. */
function readNotes(mapText, registry, at) {
  const notes = [];
  const problems = [];
  mapText.split(/\r?\n/).forEach((raw, i) => {
    const t = raw.trim();
    if (!t.startsWith(NOTE_HEAD)) return;
    const m = parseNoteLine(t);
    if (!m) {
      problems.push(`${at.map}:${i + 1}: ${NOTE_FORMAT}`);
      return;
    }
    const ids = m.ids;
    for (const id of ids) {
      const rule = findRule(registry, id);
      if (!rule) problems.push(`${at.map}:${i + 1}: правила ${id} нет в реестре`);
      else if (rule.stage === 2) problems.push(`${at.map}:${i + 1}: правило ${id} — этап 2`);
      else if (/(^|[^а-яё])спор/i.test(m.reason) && rule.status !== "disputed") {
        problems.push(`${at.map}:${i + 1}: правило ${id} — статус ${rule.status}, пометка «спор» только у disputed`);
      }
    }
    notes.push({ line: i + 1, ids });
  });
  return { notes, problems };
}

/** Правила 2-4: каждое правило этапа 1 в источнике или пометке; спор только в пометке; фича правила есть в карте. */
function ruleProblems({ map, registry, at }, notes) {
  const problems = [];
  const inSource = new Set();
  const features = new Set(map.features.map((f) => f.name));
  for (const f of map.features) {
    for (const s of f.scenarios) {
      for (const id of s.source?.rules ?? []) {
        inSource.add(id);
        if (findRule(registry, id)?.status === "disputed") {
          problems.push(`${at.map}:${s.source.line}: сценарий «${s.title}»: правило ${id} — спор, до решения владельца только «> Без сценария»`);
        }
      }
    }
  }
  const inNote = new Set(notes.flatMap((n) => n.ids));
  const stage1 = registry.rules.filter((r) => r.stage === 1);
  for (const r of registry.rules) {
    if (!features.has(r.feature)) problems.push(`${at.rules}: ${r.id}: фичи «${r.feature}» нет в карте`);
  }
  for (const r of stage1) {
    if (!inSource.has(r.id) && !inNote.has(r.id)) {
      problems.push(`${at.rules}: ${r.id} (${r.feature}, ${r.role}): нет сценария и пометки «> Без сценария»`);
    }
  }
  const withSource = stage1.filter((r) => inSource.has(r.id)).length;
  const noteOnly = stage1.filter((r) => !inSource.has(r.id) && inNote.has(r.id)).length;
  return { problems, stage1: stage1.length, withSource, noteOnly };
}

/** Правила 5-6: у сценариев фич с правилами реестра есть «- Источник:»; роль «Дано» есть на стенде local. */
function scenarioProblems({ map, registry, roles, at }) {
  const problems = [];
  const linked = new Set(registry.rules.map((r) => r.feature));
  for (const f of map.features) {
    for (const s of f.scenarios) {
      if (linked.has(f.name) && !s.source) {
        problems.push(`${at.map}:${s.line}: фича «${f.name}»: сценарий «${s.title}» без строки «- Источник:»`);
      }
      const role = /^роль ([a-z][a-z0-9-]*);/.exec(s.given)?.[1];
      if (role && roles && !roles.includes(role)) {
        problems.push(`${at.map}:${s.line}: сценарий «${s.title}»: роли «${role}» нет в stands.local.login.roles`);
      }
    }
  }
  return problems;
}

/** Правило 7: сценарий с токенами paths[<i>] в названии против covered-путей. */
function pathProblems(map, paths, at) {
  const problems = [];
  const mentioned = new Set();
  const covered = (i) => paths[i]?.status === "covered" && paths[i].stage === 1;
  for (const f of map.features) {
    for (const s of f.scenarios) {
      const idx = [...s.title.matchAll(/paths\[(\d+)\]/g)].map((m) => Number(m[1]));
      if (idx.length === 0) continue;
      const who = `${at.map}:${s.line}: сценарий «${s.title}»`;
      const have = new Set(s.source?.rules ?? []);
      const sets = new Set();
      for (const i of idx) {
        if (!covered(i)) {
          problems.push(`${who}: paths[${i}] — нет такого пути covered`);
          continue;
        }
        mentioned.add(i);
        sets.add([...paths[i].rules].sort().join(","));
        for (const id of paths[i].rules.filter((r) => !have.has(r))) problems.push(`${who}: paths[${i}] — «- Источник:» не содержит ${id}`);
      }
      if (sets.size > 1) problems.push(`${who}: пути с разными правилами`);
    }
  }
  const owner = [];
  let coveredCount = 0;
  let gapCount = 0;
  paths.forEach((p, i) => {
    const label = `${path.basename(p.file)}, ${p.process}`;
    if (covered(i)) {
      coveredCount++;
      if (!mentioned.has(i)) problems.push(`${at.paths}: paths[${i}] (${label}): нет сценария`);
    } else if (p.status === "gap" && p.stage === 1) {
      gapCount++;
      owner.push(`на владельца: paths[${i}] — путь без правил (${label})`);
    }
  });
  return { problems, owner, covered: coveredCount, gap: gapCount };
}

/** Проблемы покрытия, строки на владельца и счётчики. */
export function coverageProblems({ map, mapText, registry, paths, roles, files = {} }) {
  const at = { map: files.map ?? "product-map.md", rules: files.rules ?? "rules.json", paths: files.paths ?? "bpmn-paths.json" };
  const noted = readNotes(mapText, registry, at);
  const ctx = { map, registry, roles, at };
  const rules = ruleProblems(ctx, noted.notes);
  const problems = [...noted.problems, ...rules.problems, ...scenarioProblems(ctx)];
  const counts = { stage1: rules.stage1, withSource: rules.withSource, noteOnly: rules.noteOnly, covered: 0, gap: 0 };
  let owner = [];
  if (paths) {
    const p = pathProblems(map, paths, at);
    problems.push(...p.problems);
    owner = p.owner;
    Object.assign(counts, { covered: p.covered, gap: p.gap });
  }
  return { problems, owner, counts };
}

/** Читает карту, реестр и пути проекта: { lines, code }. */
export function runCoverage(project) {
  const paths = verifyPaths(project);
  if (!paths) throw new UiError(`у проекта ${project.name} нет verify в project.json`, 2);
  const registry = loadRegistry(project);
  const mapFile = project.productMapPath;
  if (!mapFile) throw new UiError(`у проекта ${project.name} нет productMap в project.json`, 2);
  let mapText;
  try {
    mapText = fs.readFileSync(mapFile, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") throw new UiError(`нет файла карты ${mapFile}`, 2);
    throw err;
  }
  const map = parseMap(mapText);
  const pathsFile = path.join(project.projectDir, "bpmn-paths.json");
  const pathsRaw = fs.existsSync(pathsFile) ? JSON.parse(fs.readFileSync(pathsFile, "utf8")).paths : null;
  const roles = project.stands?.local ? Object.keys(project.stands.local.login.roles) : null;
  const files = { map: mapFile, rules: paths.rules, paths: pathsFile };
  const r = coverageProblems({ map, mapText, registry, paths: pathsRaw, roles, files });
  if (r.problems.length > 0) return { code: 1, lines: [...r.problems, `Проблем: ${r.problems.length}`] };
  const c = r.counts;
  const head = `Покрытие ${mapFile}: правил этапа 1 ${c.stage1} — в сценариях ${c.withSource}, в пометках ${c.noteOnly}`;
  const tail = pathsRaw ? `путей covered ${c.covered} — все со сценарием; gap ${c.gap}` : NO_PATHS;
  return { code: 0, lines: [`${head}; ${tail}`, ...r.owner] };
}

export async function cli(argv, ctx = {}) {
  const { name, rest } = takeProjectFlag(argv);
  if (rest.length !== 1 || rest[0] !== "check") throw new UiError(USAGE, 2);
  const project = ctx.project ?? loadProject({ cwd: ctx.cwd ?? process.cwd(), name, projectsDir: ctx.projectsDir });
  const write = ctx.write ?? ctx.deps?.write ?? ((s) => process.stdout.write(s));
  const { code, lines } = runCoverage(project);
  write(`${lines.join("\n")}\n`);
  return code;
}
