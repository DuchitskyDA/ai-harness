// coverage check: правила этапа 1 и пути BPMN против сценариев карты (harness-9w7o.8).
// Карты собираются строками в памяти, реестр — fixtures/rules/rules.json (R-001…R-004 этап 1, R-005 этап 2, R-006 спор).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { cli } from "./coverage.mjs";
import { UiError } from "./project.mjs";
import { makeProjectsDir, makeRepo } from "./testkit.mjs";

const REGISTRY = fs.readFileSync(path.join(import.meta.dirname, "fixtures", "rules", "rules.json"), "utf8");
const LOGIN = (role) => ({ user: `${role}@x.invalid`, passwordKey: "PW" });
const DEMO = {
  name: "demo",
  match: { dirs: ["demo"] },
  frontDir: "app",
  productMap: { from: "project", path: "product-map.md" },
  verify: { sources: { repo: "~/docs", commit: "a".repeat(40) } },
  stands: {
    local: {
      compose: "c.yml",
      migrate: ["m"],
      seed: ["s"],
      api: { start: ["a"], url: "http://localhost:3000", ready: "http://localhost:3000/h" },
      web: { start: ["w"], url: "http://localhost:5173" },
      login: { url: "http://localhost:5173/login", roles: { admin: LOGIN("a"), initiator: LOGIN("i"), approver: LOGIN("p") } },
    },
  },
};

const scenario = (title, given, source) =>
  `### Сценарий: ${title}\n- Дано: ${given}\n- Когда: шаг\n- Тогда: итог\n${source === null ? "" : `- Источник: ${source}\n`}\n`;
const mapOf = (...parts) =>
  `# Карта продукта: demo\n\n## Фича: Объекты\nСтатус: не проверено\nСтенд: —\nПроверено: —\nКод:\n- app\n\n${parts.join("")}`;
const GOOD_NOTE = "> Без сценария: R-006 — спор источников — ждёт решения владельца\n\n";
const GOOD = mapOf(
  scenario("Путь объекта (paths[0])", "роль initiator; список", "R-001, R-002, R-003"),
  scenario("Склад", "роль approver; склад", "R-004"),
  GOOD_NOTE,
);
const pathOf = (status, rules, extra = {}) => ({ file: "f.bpmn", process: "P1", key: "k", stage: 1, status, rules, ...extra });
const PATHS = [pathOf("covered", ["R-001", "R-003"]), pathOf("gap", []), pathOf("covered", ["R-001"], { stage: 2 }), pathOf("outside", [])];

/** Прогон cli check: paths — массив путей, null — файла bpmn-paths.json нет. */
async function run(mapText, { paths = PATHS, project = DEMO } = {}) {
  const repo = makeRepo();
  const files = { "demo/product-map.md": mapText, "demo/rules.json": REGISTRY };
  if (paths) files["demo/bpmn-paths.json"] = JSON.stringify({ version: 1, paths });
  const pd = makeProjectsDir({ demo: project }, files);
  try {
    const out = [];
    let code;
    try {
      code = await cli(["check", "--project", "demo"], { cwd: repo.root, projectsDir: pd.dir, write: (t) => out.push(t) });
    } catch (err) {
      assert.ok(err instanceof UiError, String(err?.stack));
      code = err.code;
    }
    return { code, lines: out.join("").split("\n").filter(Boolean) };
  } finally {
    repo.cleanup();
    pd.cleanup();
  }
}
const has = (r, part) => r.lines.some((l) => l.includes(part));

test("all_covered_exit_0", async () => {
  const r = await run(GOOD);
  assert.equal(r.code, 0, r.lines.join("\n"));
  assert.match(r.lines[0], /правил этапа 1 5 — в сценариях 4, в пометках 1; путей covered 1 — все со сценарием; gap 1$/);
  assert.equal(r.lines[1], "на владельца: paths[1] — путь без правил (f.bpmn, P1)");
});

test("rule_without_scenario", async () => {
  const r = await run(mapOf(scenario("Путь (paths[0])", "роль initiator; х", "R-001, R-003"), GOOD_NOTE));
  assert.equal(r.code, 1);
  assert.ok(has(r, "rules.json: R-004 (Объекты, approver): нет сценария и пометки «> Без сценария»"), r.lines.join("\n"));
  assert.ok(has(r, "rules.json: R-002 (Объекты, initiator): нет сценария"), r.lines.join("\n"));
});

test("path_without_scenario", async () => {
  const r = await run(mapOf(scenario("Всё без пути", "роль initiator; х", "R-001, R-002, R-003, R-004"), GOOD_NOTE));
  assert.equal(r.code, 1);
  assert.ok(has(r, "bpmn-paths.json: paths[0] (f.bpmn, P1): нет сценария"), r.lines.join("\n"));
});

test("path_rules_subset", async () => {
  const r = await run(
    mapOf(scenario("Путь (paths[0])", "роль initiator; х", "R-001, R-002"), scenario("Склад", "роль approver; х", "R-003, R-004"), GOOD_NOTE),
  );
  assert.equal(r.code, 1);
  assert.ok(has(r, "не содержит R-003"), r.lines.join("\n"));
});

test("disputed_in_source", async () => {
  const r = await run(mapOf(scenario("Всё", "роль initiator; х", "R-001, R-002, R-003, R-004, R-006"), scenario("Путь (paths[0])", "роль initiator; х", "R-001, R-003")));
  assert.equal(r.code, 1);
  assert.ok(has(r, "сценарий «Всё»: правило R-006 — спор, до решения владельца только «> Без сценария»"), r.lines.join("\n"));
});

test("bad_and_unknown_notes", async () => {
  const notes = "> Без сценария: R-1 — x\n> Без сценария: R-004\n> Без сценария: R-099 — x\n> Без сценария: R-005 — x\n";
  const r = await run(mapOf(scenario("Путь (paths[0])", "роль initiator; х", "R-001, R-003"), notes));
  const text = r.lines.join("\n");
  assert.equal(r.code, 1);
  assert.ok(text.includes("«> Без сценария[ в paths[<i>], …]:» — R-id через «, », затем « — <причина>»"), text);
  assert.ok(text.includes("правила R-099 нет в реестре") && text.includes("правило R-005 — этап 2"), text);
  assert.equal(r.lines.filter((l) => l.includes("«> Без сценария[ в paths[<i>], …]:» — R-id")).length, 2);
});

test("feature_scenario_needs_source", async () => {
  const r = await run(`${GOOD}${scenario("Без источника", "роль initiator; х", null)}`);
  assert.equal(r.code, 1);
  assert.ok(has(r, "фича «Объекты»: сценарий «Без источника» без строки «- Источник:»"), r.lines.join("\n"));
});

test("role_not_on_local", async () => {
  const r = await run(`${GOOD}${scenario("Системный", "роль system; х", "реализационный")}`);
  assert.equal(r.code, 1);
  assert.ok(has(r, "сценарий «Системный»: роли «system» нет в stands.local.login.roles"), r.lines.join("\n"));
});

test("no_bpmn_paths", async () => {
  const r = await run(mapOf(scenario("Всё", "роль initiator; х", "R-001, R-002, R-003, R-004"), GOOD_NOTE), { paths: null });
  assert.equal(r.code, 0, r.lines.join("\n"));
  assert.ok(has(r, "bpmn-paths.json нет — пути не проверены"), r.lines.join("\n"));
});

test("dispute_note_needs_disputed", async () => {
  const note = "> Без сценария: R-004 — спор источников — ждёт решения владельца\n\n";
  const r = await run(mapOf(scenario("Путь (paths[0])", "роль initiator; х", "R-001, R-002, R-003"), note, GOOD_NOTE));
  assert.equal(r.code, 1);
  assert.ok(has(r, "правило R-004 — статус sourced, пометка «спор» только у disputed"), r.lines.join("\n"));
  assert.ok(!has(r, "правило R-006 — статус"), r.lines.join("\n"));
});

test("dispute_word_not_substring", async () => {
  const note = "> Без сценария: R-004 — нужен транспорт ERP\n\n";
  const r = await run(mapOf(scenario("Путь (paths[0])", "роль initiator; х", "R-001, R-002, R-003"), note, GOOD_NOTE));
  assert.equal(r.code, 0, r.lines.join("\n"));
});

test("scoped_note_counts_as_coverage", async () => {
  const note = "> Без сценария в paths[0], paths[1]: R-004 — нужен транспорт ERP\n\n";
  const r = await run(mapOf(scenario("Путь (paths[0])", "роль initiator; х", "R-001, R-002, R-003"), note, GOOD_NOTE));
  assert.equal(r.code, 0, r.lines.join("\n"));
});

test("no_verify_exit_2", async () => {
  const { verify, ...noVerify } = DEMO;
  const r = await run(GOOD, { project: noVerify });
  assert.equal(r.code, 2);
});
