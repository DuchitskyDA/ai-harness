// Тесты decisions.mjs и decisions-page.mjs: node --test harness/ui/decisions.test.mjs
// harness-9w7o.7: лёгкие — строки HTML и JSON, браузера нет. Скрипт страницы в claude.ai (db, отметка выбранного,
// disabled без db) тестом не закрыт: его проверяют живой прогон и владелец на опубликованной странице.
// Исключение из лёгких: один git-репозиторий на файл (testkit.makeRepo) — loadProject и ensureUiLocal требуют настоящий git; design тикета.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { cli } from "./decisions.mjs";
import { UiError } from "./project.mjs";
import { makeProjectsDir, makeRepo } from "./testkit.mjs";
import { encodePng } from "./visual.mjs";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const ANSWERS = path.join(FIX, "decisions", "answers.json");
const fixture = (...p) => fs.readFileSync(path.join(FIX, ...p), "utf8");
const REPO = makeRepo();
after(() => REPO.cleanup());
let counter = 0;

const PROJECT = {
  name: "demo",
  match: { remotes: ["example.invalid/harness/ui-fixture"] },
  frontDir: "app",
  verify: { sources: { repo: "~/sources", commit: "a".repeat(40) } },
};
const assertHas = (html, ...parts) => parts.forEach((p) => assert.ok(html.includes(p), `нет «${p}»`));
const cardsOf = (html) => JSON.parse(/id="cards">([^]*?)<\/script>/.exec(html)[1]);

/** Проект demo с реестром фикстур. edit правит реестр, decisions кладёт fixtures/decisions.json, verify — verify.json, png — снимок. */
function setup({ edit = null, decisions = false, verify = true, png = false } = {}) {
  const registry = JSON.parse(fixture("rules", "rules.json"));
  if (edit) edit(registry);
  const files = { "demo/rules.json": edit ? JSON.stringify(registry, null, 2) : fixture("rules", "rules.json") };
  if (decisions) files["demo/decisions.json"] = fixture("decisions.json");
  const projects = makeProjectsDir({ demo: PROJECT }, files);
  const task = `b${++counter}`;
  const dir = path.join(REPO.root, "app", ".ui-local", task);
  fs.mkdirSync(path.join(dir, "verify"), { recursive: true });
  if (verify) fs.writeFileSync(path.join(dir, "verify.json"), fixture("verify.json"));
  if (png) fs.writeFileSync(path.join(dir, "verify", "objects-code.png"), encodePng({ width: 2, height: 2, data: Buffer.alloc(16, 200) }));
  const projDir = path.join(projects.dir, "demo");
  const out = [];
  const run = async (...argv) => {
    out.length = 0;
    const code = await cli(["--project", "demo", ...argv], { cwd: REPO.root, projectsDir: projects.dir, write: (s) => out.push(s) });
    return { code, text: out.join("") };
  };
  const file = (name) => path.join(projDir, name);
  return {
    task, dir, projDir, run, file,
    page: (name) => fs.readFileSync(path.join(dir, name), "utf8"),
    raw: (name) => fs.readFileSync(file(name), "utf8"),
    json: (name) => JSON.parse(fs.readFileSync(file(name), "utf8")),
    answers: (name, list) => {
      fs.writeFileSync(file(name), JSON.stringify({ version: 1, answers: list }));
      return file(name);
    },
    cleanup: projects.cleanup,
  };
}

const BUG_TEST = "objects.spec.ts > код объекта";
const API_TEST = "api.spec.ts > список объектов";
const ruleOf = (kit, id) => kit.json("rules.json").rules.find((r) => r.id === id);

test("build_decisions_page", async (t) => {
  const kit = setup();
  t.after(kit.cleanup);
  const { code, text } = await kit.run("build", "--task", kit.task);
  const html = kit.page("decisions.html");
  assert.equal(code, 0);
  assert.match(text, /споров 1, красных 2/);
  assertHas(html, "docs/spec.md:4", "notes/2026-09-11-note.md:2", "Код объекта уникален в справочнике", "Склады заводятся как объекты с типом «склад».");
  assert.equal(html.match(/<button[^>]*data-choice/g).length, 4);
  assert.equal(cardsOf(html)[0].card, "dispute:R-006");
});

test("build_findings_page", async (t) => {
  const kit = setup({ png: true });
  t.after(kit.cleanup);
  await kit.run("build", "--task", kit.task);
  const html = kit.page("findings.html");
  assertHas(html, "objects.spec.ts &gt; код объекта", "api.spec.ts &gt; список объектов", "docs/spec.md:3", "meetings/2026-09-11-transcript.txt:2", "verify/api-list.zip");
  assert.ok(!html.includes("создаёт объект"));
  assert.equal(html.match(/<article/g).length, 2);
  assert.equal(html.match(/<img /g).length, 1);
  assert.match(html, /<img [^>]*src="data:image\/png;base64,[^>]*data-zoom/);
});

test("decided_finding_no_buttons", async (t) => {
  const kit = setup({ decisions: true });
  t.after(kit.cleanup);
  await kit.run("build", "--task", kit.task);
  const html = kit.page("findings.html");
  assertHas(html, "Решено: bug (D-003, 2026-10-15)", "Решено: expected (D-004, 2026-10-15)");
  assert.ok(!html.includes('data-choice="'));
});

test("html_escaped", async (t) => {
  const xss = "<script>alert(1)</script><img src=x onerror=alert(2)>";
  const kit = setup({ edit: (reg) => (reg.rules[5].sources[0].quote = xss) });
  t.after(kit.cleanup);
  await kit.run("build", "--task", kit.task);
  const html = kit.page("decisions.html");
  const block = /id="cards">([^]*?)<\/script>/.exec(html)[1];
  assert.ok(!html.includes("<script>alert") && !html.includes("<img src=x"));
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(2)&gt;"));
  assert.ok(block.includes("\\u003cscript>alert(1)\\u003c/script>\\u003cimg src=x"));
  assert.equal(JSON.parse(block)[0].sides[0].sources[0].quote, xss);
});

test("build_without_run", async (t) => {
  const kit = setup({ verify: false });
  t.after(kit.cleanup);
  const { code, text } = await kit.run("build", "--task", kit.task);
  assert.equal(code, 0);
  assert.match(text, /Прогона нет: .*verify\.json/);
  assert.match(kit.page("findings.html"), /Прогона нет: /);
});

test("pull_dry_run", async (t) => {
  const kit = setup();
  t.after(kit.cleanup);
  const before = kit.raw("rules.json");
  const { code, text } = await kit.run("pull", ANSWERS);
  assert.equal(code, 0);
  assert.equal(text, [
    "D-003: dispute:R-006 — side2",
    `D-004: finding:${BUG_TEST} — bug`,
    `баг: ${BUG_TEST} — R-002`,
    `D-005: finding:${API_TEST} — expected`,
    "пробный прогон: файлы не изменены (добавь --apply)",
  ].join("\n") + "\n");
  assert.equal(kit.raw("rules.json"), before);
  assert.ok(!fs.existsSync(kit.file("decisions.json")));
});

test("pull_apply", async (t) => {
  const kit = setup();
  t.after(kit.cleanup);
  const { result2, ...base } = ruleOf(kit, "R-006");
  const { code, text } = await kit.run("pull", ANSWERS, "--apply");
  assert.equal(code, 0);
  assert.ok(text.includes(`баг: ${BUG_TEST} — R-002\n`) && text.endsWith(`записано: ${kit.file("rules.json")}, ${kit.file("decisions.json")}\n`));
  assert.deepEqual(ruleOf(kit, "R-006"), { ...base, status: "owner", result: result2, decision: { id: "D-003", date: "2026-10-16", choice: "side2" } });
  assert.deepEqual(
    [ruleOf(kit, "R-004").status, ruleOf(kit, "R-004").result, ruleOf(kit, "R-004").decision],
    ["owner", "Список пуст до синхронизации", { id: "D-005", date: "2026-10-16", choice: "expected" }],
  );
  assert.deepEqual(kit.json("decisions.json"), {
    version: 1,
    project: "demo",
    decisions: [
      { id: "D-003", date: "2026-10-16", kind: "dispute", rule: "R-006", choice: "side2" },
      { id: "D-004", date: "2026-10-16", kind: "finding", rule: "R-002", choice: "bug", test: BUG_TEST, bead: null },
      { id: "D-005", date: "2026-10-16", kind: "finding", rule: "R-004", choice: "expected", text: "Список пуст до синхронизации", test: API_TEST },
    ],
  });
});

test("pull_idempotent", async (t) => {
  const kit = setup();
  t.after(kit.cleanup);
  await kit.run("pull", ANSWERS, "--apply");
  const snapshot = [kit.raw("rules.json"), kit.raw("decisions.json")];
  const again = await kit.run("pull", ANSWERS, "--apply");
  assert.equal(again.code, 0);
  assert.equal(again.text, [
    "уже решено: dispute:R-006 (D-003)",
    `уже решено: finding:${BUG_TEST} (D-004)`,
    `уже решено: finding:${API_TEST} (D-005)`,
    "изменений нет, файлы не тронуты",
  ].join("\n") + "\n");
  assert.deepEqual([kit.raw("rules.json"), kit.raw("decisions.json")], snapshot);
});

test("answers_format_exit_2", async (t) => {
  const kit = setup();
  t.after(kit.cleanup);
  const one = { card: "dispute:R-006", choice: "side1", date: "2026-10-16" };
  const fails = (file, re) => assert.rejects(kit.run("pull", file), (e) => e instanceof UiError && e.code === 2 && re.test(e.message));
  await fails(kit.answers("a1.json", [{ ...one, choice: "own" }]), /a1\.json: answers\[0\]: поле text — обязателен и непуст/);
  await fails(kit.answers("a2.json", [one, { ...one, extra: 1 }]), /answers\[1\]: поле extra — неизвестное поле/);
  await fails(kit.answers("a3.json", [{ card: `finding:${BUG_TEST}`, choice: "bug", date: "2026-10-16" }]), /answers\[0\]: поле rule — у finding обязателен/);
  await fails(kit.answers("a4.json", [one, one]), /answers\[1\]: поле card — повтор/);
  await fails(kit.answers("a5.json", [{ version: 1, answers: [one] }]), /answers\[0\]: поле version — неизвестное поле.*вложенный файл ответов/);
});

test("unknown_rule_atomic", async (t) => {
  const kit = setup();
  t.after(kit.cleanup);
  const before = kit.raw("rules.json");
  const file = kit.answers("bad.json", [
    { card: "dispute:R-006", choice: "side2", date: "2026-10-16" },
    { card: "dispute:R-999", choice: "side1", date: "2026-10-16" },
    { card: "dispute:R-001", choice: "side1", date: "2026-10-16" },
  ]);
  const { code, text } = await kit.run("pull", file, "--apply");
  assert.equal(code, 1);
  assert.match(text, /проблема: dispute:R-999 — правила R-999 нет в реестре/);
  assert.match(text, /проблема: dispute:R-001 — правило R-001 не спорное/);
  assert.equal(kit.raw("rules.json"), before);
  assert.ok(!fs.existsSync(kit.file("decisions.json")));
});

test("dispute_stage2", async (t) => {
  const kit = setup();
  t.after(kit.cleanup);
  const file = kit.answers("s2.json", [{ card: "dispute:R-006", choice: "stage2", date: "2026-10-16" }]);
  const { code, text } = await kit.run("pull", file, "--apply");
  const rule = ruleOf(kit, "R-006");
  assert.equal(code, 0);
  assert.match(text, /правило R-006 стало этапом 2: сценарии карты с ним правит оркестратор/);
  assert.deepEqual([rule.stage, rule.status, rule.decision], [2, "owner", { id: "D-003", date: "2026-10-16", choice: "stage2" }]);
  assert.deepEqual(kit.json("decisions.json").decisions, [{ id: "D-003", date: "2026-10-16", kind: "dispute", rule: "R-006", choice: "stage2" }]);
});

test("finding_on_disputed_rule_drops_result2", async (t) => {
  const kit = setup();
  t.after(kit.cleanup);
  const file = kit.answers("f.json", [{ card: `finding:${BUG_TEST}`, choice: "expected", rule: "R-006", text: "Склад не меняет код", date: "2026-10-16" }]);
  const { code } = await kit.run("pull", file, "--apply");
  const rule = ruleOf(kit, "R-006");
  assert.equal(code, 0);
  assert.equal(Object.hasOwn(rule, "result2"), false);
  assert.deepEqual([rule.status, rule.result, rule.decision.choice], ["owner", "Склад не меняет код", "expected"]);
});

test("own_text_and_finding_stage2", async (t) => {
  const kit = setup();
  t.after(kit.cleanup);
  const file = kit.answers("own.json", [
    { card: "dispute:R-006", choice: "own", text: "Склад заводится, код не меняется", date: "2026-10-16" },
    { card: `finding:${API_TEST}`, choice: "stage2", rule: "R-004", date: "2026-10-16" },
  ]);
  const { code } = await kit.run("pull", file, "--apply");
  assert.equal(code, 0);
  assert.deepEqual([ruleOf(kit, "R-006").result, ruleOf(kit, "R-006").decision.choice], ["Склад заводится, код не меняется", "own"]);
  assert.deepEqual([ruleOf(kit, "R-004").stage, ruleOf(kit, "R-004").decision], [2, { id: "D-004", date: "2026-10-16", choice: "stage2" }]);
  assert.equal(kit.json("decisions.json").decisions[0].text, "Склад заводится, код не меняется");
});
