// Тесты rules.mjs: node --test harness/ui/rules.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { UiError } from "./project.mjs";
import {
  checkQuotes,
  cli,
  findRule,
  gitSourceReader,
  loadRegistry,
  parseDecisions,
  parseRegistry,
  parseResults,
  quoteProblems,
  verifyPaths,
} from "./rules.mjs";
import { git, makeProjectsDir, makeRepo } from "./testkit.mjs";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const SOURCES = path.join(FIX, "rules", "sources");
const fixtureText = (...p) => fs.readFileSync(path.join(FIX, ...p), "utf8");
const fixtureRegistry = () => parseRegistry(fixtureText("rules", "rules.json"));
/** Читатель источников из fixtures/rules/sources (шов read вместо git). */
const fixtureRead = (rel) => {
  try {
    return fs.readFileSync(path.join(SOURCES, rel), "utf8");
  } catch {
    return null;
  }
};

const SRC = { kind: "md", path: "docs/spec.md", at: 3, quote: "точка потребления" };
const rule = (over = {}) => ({
  id: "R-001", refs: [], feature: "Объекты", role: "initiator", action: "а", result: "р",
  stage: 1, status: "sourced", sources: [{ ...SRC }], ...over,
});
const regText = (...rules) => JSON.stringify({ version: 1, project: "demo", rules });

/** fn бросает UiError 2, текст которого подходит под pattern. */
function uiError(fn, pattern) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof UiError, `ожидался UiError, пришло: ${err}`);
    assert.equal(err.code, 2);
    assert.match(err.message, pattern);
    return true;
  });
}
const badRule = (over, pattern) => uiError(() => parseRegistry(regText(rule(over))), pattern);

/** Проблемы цитат для одного правила со своим текстом источника. */
const problemsOf = (over, text) => quoteProblems(parseRegistry(regText(rule(over))), () => text);

test("реестр-фикстура: шесть правил, findRule", () => {
  const reg = fixtureRegistry();
  assert.equal(reg.rules.length, 6);
  assert.equal(findRule(reg, "R-003").sources[0].kind, "bpmn");
  assert.equal(findRule(reg, "R-999"), null);
});

test("checkQuotes отклоняет неверную цитату с адресом", () => {
  const project = { name: "demo", projectDir: FIX, verify: { sources: { repo: SOURCES, commit: "a".repeat(40) }, rules: "rules/rules.json", decisions: "decisions.json", tests: "tests" } };
  const res = checkQuotes(project, { read: fixtureRead });
  assert.equal(res.rules, 6);
  assert.equal(res.problems.length, 1);
  assert.deepEqual([res.problems[0].rule, res.problems[0].source, res.problems[0].address], ["R-002", 1, "docs/spec.md:4"]);
  assert.equal(res.problems[0].text, "цитата не найдена");
  assert.equal(res.file, path.join(FIX, "rules", "rules.json"));
});

test("дословность: цитата должна начинаться в строке at, не выше", () => {
  const p = problemsOf({ sources: [{ ...SRC, at: 1, quote: "точка потребления" }] }, "# Объекты\n\nточка потребления\n");
  assert.deepEqual(p.map((x) => x.text), ["цитата не найдена"]);
  assert.deepEqual(problemsOf({ sources: [{ ...SRC, at: 3 }] }, "# Объекты\n\nточка потребления\n"), []);
});

test("дословность: at за концом файла, CRLF, нет файла", () => {
  const text = "а\nб\nв\nг\nд\n";
  assert.equal(problemsOf({ sources: [{ ...SRC, at: 99 }] }, text)[0].text, "строки 99 нет (в файле 5)");
  assert.deepEqual(problemsOf({ sources: [{ ...SRC, at: 1, quote: "один два" }] }, "один\r\nдва\r\n"), []);
  assert.equal(problemsOf({}, null)[0].text, "файла нет на коммите источников");
});

test("дословность bpmn: неизвестный id, name с сущностью, text аннотации с переводом строки", () => {
  const bpmn = { kind: "bpmn", path: "bpmn/process.bpmn" };
  const bpmnText = fixtureRead("bpmn/process.bpmn");
  const at = (id, quote) => quoteProblems(parseRegistry(regText(rule({ sources: [{ ...bpmn, at: id, quote }] }))), () => bpmnText);
  assert.equal(at("X", "q")[0].text, "элемента X нет");
  assert.deepEqual(at("Task_create", 'Создать "объект"'), []);
  assert.deepEqual(at("Note_1", "Код из ERP не меняется"), []);
  assert.equal(at("Note_1", "Код из ERP меняется")[0].text, "цитата не найдена");
});

test("parseRegistry: ошибки идентификатора, этапа, вида источника и адреса", () => {
  badRule({ id: "R-1" }, /rules\.json: R-1: поле id/);
  uiError(() => parseRegistry(regText(rule(), rule())), /R-001: поле id — повтор/);
  badRule({ stage: 3 }, /R-001: поле stage/);
  badRule({ sources: [{ ...SRC, kind: "pdf" }] }, /R-001: поле sources\[0\]\.kind/);
  badRule({ sources: [{ ...SRC, at: "A" }] }, /R-001: поле sources\[0\]\.at/);
});

test("parseRegistry: at у bpmn — id, лишнее поле, ссылки, путь источника", () => {
  badRule({ sources: [{ ...SRC, kind: "bpmn", at: 5 }] }, /поле sources\[0\]\.at/);
  badRule({ extra: 1 }, /поле extra — неизвестное поле/);
  badRule({ refs: ["X-1"] }, /поле refs\[0\]/);
  badRule({ sources: [{ ...SRC, path: "../x.md" }] }, /поле sources\[0\]\.path/);
  badRule({ role: "Admin" }, /поле role/);
});

test("parseRegistry: статусы sourced, disputed, owner", () => {
  badRule({ sources: [] }, /поле sources — нужен хотя бы один источник/);
  badRule({ sources: [{ ...SRC, side: 1 }] }, /поле sources\[0\]\.side/);
  badRule({ status: "disputed", result2: "р2", sources: [{ ...SRC, side: 1 }] }, /поле sources — нужны обе стороны/);
  badRule({ status: "disputed", sources: [{ ...SRC, side: 1 }, { ...SRC, side: 2 }] }, /поле result2/);
  badRule({ status: "owner", sources: [] }, /поле decision/);
});

test("parseRegistry: решение владельца — дата и этап", () => {
  const owner = (decision, stage) => ({ status: "owner", sources: [], stage, decision });
  badRule(owner({ id: "D-001", date: "2026-02-30", choice: "own" }, 1), /поле decision\.date/);
  badRule(owner({ id: "D-001", date: "2026-02-10", choice: "stage2" }, 1), /поле decision\.choice — stage2 требует stage 2/);
  badRule(owner({ id: "D1", date: "2026-02-10", choice: "own" }, 1), /поле decision\.id/);
  assert.equal(parseRegistry(regText(rule(owner({ id: "D-001", date: "2026-02-10", choice: "stage2" }, 2)))).rules[0].decision.choice, "stage2");
});

test("parseResults: фикстура и ошибки", () => {
  const base = JSON.parse(fixtureText("verify.json"));
  const bad = (mutate, pattern) => {
    const copy = structuredClone(base);
    mutate(copy.results);
    uiError(() => parseResults(JSON.stringify(copy)), pattern);
  };
  assert.equal(parseResults(fixtureText("verify.json")).results.length, 3);
  bad((r) => (r[1].trace = null), /results\[1\]: поле trace/);
  bad((r) => (r[0].shot = "verify/a.png"), /results\[0\]: поле shot/);
  bad((r) => (r[0].review = true), /results\[0\]: поле review/);
  bad((r) => (r[0].rules = []), /results\[0\]: поле rules/);
  bad((r) => (r[1].shot = "../x.png"), /results\[1\]: поле shot/);
});

test("parseResults: skipped недопустим", () => {
  const copy = JSON.parse(fixtureText("verify.json"));
  copy.results[0].status = "skipped";
  uiError(() => parseResults(JSON.stringify(copy)), /results\[0\]: поле status/);
});

test("parseDecisions: фикстура и ошибки", () => {
  const base = JSON.parse(fixtureText("decisions.json"));
  const bad = (mutate, pattern) => {
    const copy = structuredClone(base);
    mutate(copy.decisions);
    uiError(() => parseDecisions(JSON.stringify(copy)), pattern);
  };
  assert.equal(parseDecisions(fixtureText("decisions.json")).decisions.length, 4);
  bad((d) => delete d[1].text, /D-002: поле text/);
  bad((d) => (d[2].choice = "side1"), /D-003: поле choice/);
  bad((d) => (d[0].test = "t"), /D-001: поле test/);
  bad((d) => (d[1].id = "D-001"), /D-001: поле id — повтор/);
});

test("verifyPaths и loadRegistry: пути, отсутствие verify, нет файла, чужой проект", () => {
  const verify = { sources: { repo: "~/x", commit: "a".repeat(40) }, rules: "rules.json", decisions: "decisions.json", tests: "tests" };
  const project = { name: "demo", projectDir: path.join(os.tmpdir(), "pd"), verify };
  const paths = verifyPaths(project);
  assert.equal(paths.repo, path.join(os.homedir(), "x"));
  assert.equal(paths.rules, path.join(project.projectDir, "rules.json"));
  assert.equal(verifyPaths({ ...project, verify: { ...verify, sources: { ...verify.sources, repo: SOURCES } } }).repo, SOURCES);
  assert.equal(loadRegistry({ name: "demo", projectDir: FIX, verify: null }), null);
  uiError(() => loadRegistry(project), /rules\.json: нет файла реестра/);
});

test("loadRegistry: project в файле должен совпадать с именем проекта", () => {
  const verify = { sources: { repo: SOURCES, commit: "a".repeat(40) }, rules: "rules/rules.json", decisions: "decisions.json", tests: "tests" };
  assert.equal(loadRegistry({ name: "demo", projectDir: FIX, verify }).rules.length, 6);
  uiError(() => loadRegistry({ name: "other", projectDir: FIX, verify }), /поле project — «demo», а проект «other»/);
});

// harness-9w7o.1: исключение из лёгких тестов — подпроцесс git во временном репозитории; критерий требует чтения именно коммита
test("gitSourceReader читает коммит, а не рабочую копию", () => {
  const repo = makeRepo({ remote: null });
  try {
    const file = path.join(repo.root, "a.md");
    const commit = (msg) => git(repo.root, "-c", "user.name=t", "-c", "user.email=t-fixture", "-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-am", msg);
    fs.writeFileSync(file, "первый\n");
    git(repo.root, "add", "a.md");
    commit("1");
    const first = git(repo.root, "rev-parse", "HEAD");
    fs.writeFileSync(file, "второй\n");
    commit("2");
    fs.writeFileSync(file, "рабочая копия\n");
    const read = gitSourceReader(repo.root, first);
    assert.equal(read("a.md"), "первый\n");
    assert.equal(read("нет.md"), null);
  } finally {
    repo.cleanup();
  }
});

test("cli check: код 1 и строки проблем, код 0 без проблем, код 2 без verify", async () => {
  const out = [];
  const io = { write: (s) => out.push(s) };
  const verify = { sources: { repo: SOURCES, commit: "a".repeat(40) }, rules: "rules/rules.json", decisions: "decisions.json", tests: "tests" };
  const project = { name: "demo", projectDir: FIX, verify };
  assert.equal(cli(["check"], { project, read: fixtureRead, ...io }), 1);
  assert.match(out.join(""), /rules\.json: R-002 источник 1 \(docs\/spec\.md:4\): цитата не найдена\nПравил: 6, отклонено: 1/);
  const dir = makeProjectsDir({}, { "demo/rules.json": regText(rule()) });
  try {
    out.length = 0;
    const clean = { name: "demo", projectDir: path.join(dir.dir, "demo"), verify: { ...verify, rules: "rules.json" } };
    assert.equal(cli(["check"], { project: clean, read: () => "# О\n\nточка потребления\n", ...io }), 0);
    assert.match(out.join(""), /Правил: 1, отклонено: 0/);
  } finally {
    dir.cleanup();
  }
  uiError(() => cli(["check"], { project: { name: "demo", projectDir: FIX, verify: null }, ...io }), /у проекта demo нет verify в project.json/);
});

test("gitSourceReader: путь в NFC и кэш чтения в пределах прогона", () => {
  const calls = [];
  const exec = (cmd, args) => (calls.push(args[4]), "текст");
  const read = gitSourceReader("/r", "c".repeat(40), exec);
  assert.equal(read("docs/é.md"), "текст");
  assert.equal(read("docs/é.md"), "текст");
  assert.deepEqual(calls, [`${"c".repeat(40)}:docs/é.md`]);
});

test("checkQuotes: нет коммита источников — один UiError 2, а не «файла нет» по каждому правилу", () => {
  const repo = makeRepo({ remote: null });
  try {
    const missing = "a".repeat(40);
    const verify = { sources: { repo: repo.root, commit: missing }, rules: "rules/rules.json", decisions: "decisions.json", tests: "tests" };
    uiError(() => checkQuotes({ name: "demo", projectDir: FIX, verify }), new RegExp(`нет коммита источников ${missing} в `));
    const noRepo = { ...verify, sources: { repo: path.join(repo.base, "нет-такого"), commit: missing } };
    uiError(() => checkQuotes({ name: "demo", projectDir: FIX, verify: noRepo }), /нет коммита источников/);
  } finally {
    repo.cleanup();
  }
});
