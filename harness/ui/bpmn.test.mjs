// bpmn.mjs: перебор путей BPMN (harness-9w7o.2). Фикстура — fixtures/bpmn-small.bpmn, прочие схемы в памяти.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { USAGE, bpmnPaths, cli, parseBpmn } from "./bpmn.mjs";
import { UiError } from "./project.mjs";

const FIXTURE_PATH = path.join(import.meta.dirname, "fixtures", "bpmn-small.bpmn");
const FIXTURE = fs.readFileSync(FIXTURE_PATH, "utf8");

const ids = (p) => p.steps.map((s) => s.id).join(" ");

/** Схема в памяти: тело процесса p. */
const wrap = (body) =>
  `<bpmn:definitions xmlns:bpmn="x"><bpmn:process id="p" name="P">${body}</bpmn:process></bpmn:definitions>`;

const EXPECTED = [
  "S A G1 B G2 J1 O1 C O2 E",
  "S A G1 B G2 J1 O1 D O2 E",
  "S A G1 B G2 J1 O1 C D O2 E",
  "S A G1 B G2 A G1 B G2 J1 O1 C O2 E",
  "S A G1 B G2 A G1 B G2 J1 O1 D O2 E",
  "S A G1 B G2 A G1 B G2 J1 O1 C D O2 E",
  "S A G1 B G2 A G1 J1 O1 C O2 E",
  "S A G1 B G2 A G1 J1 O1 D O2 E",
  "S A G1 B G2 A G1 J1 O1 C D O2 E",
  "S A G1 J1 O1 C O2 E",
  "S A G1 J1 O1 D O2 E",
  "S A G1 J1 O1 C D O2 E",
];

test("фикстура: 12 путей в порядке перебора, unreachable U, mode all", () => {
  const [proc, ...rest] = bpmnPaths(FIXTURE);
  assert.equal(rest.length, 0);
  assert.equal(proc.mode, "all");
  assert.deepEqual(proc.unreachable, ["U"]);
  assert.deepEqual(proc.paths.map(ids), EXPECTED);
  assert.equal(proc.participant, "Отдел снабжения");
});

test("дорожки, via и раскрытие сущностей", () => {
  const [proc] = bpmnPaths(FIXTURE);
  const lanes = proc.paths[2].steps.map((s) => s.lane);
  const runs = lanes.join("|").replace(/Инициатор/g, "И").replace(/Согласующий/g, "С");
  assert.equal(runs, "И|И|И|С|С|И|И|И|С|И|И");
  const [first] = proc.paths;
  assert.deepEqual(first.steps.find((s) => s.id === "B").via, { id: "f3", name: "Да" });
  assert.equal(first.steps[0].via, null);
  assert.equal(first.steps.find((s) => s.id === "O2").via, null);
  assert.equal(first.steps.find((s) => s.id === "A").name, 'Создать "заявку"');
  assert.equal(first.steps.find((s) => s.id === "C").name, "Поставить товар");
});

test("взрыв путей: режим покрытия", () => {
  const [proc] = bpmnPaths(FIXTURE, { maxPaths: 5 });
  assert.equal(proc.mode, "coverage");
  assert.deepEqual(proc.paths.map(ids), [
    "S A G1 B G2 J1 O1 C D O2 E",
    "S A G1 J1 O1 C O2 E",
    "S A G1 B G2 A G1 J1 O1 C O2 E",
  ]);
  assert.deepEqual(proc.unreachable, ["U"]);
});

test("parallelGateway: одно слияние", () => {
  const xml = wrap(`
    <bpmn:startEvent id="S"/><bpmn:parallelGateway id="P"/><bpmn:task id="X"/><bpmn:task id="Y"/>
    <bpmn:parallelGateway id="P2"/><bpmn:endEvent id="E"/>
    <bpmn:sequenceFlow id="a" sourceRef="S" targetRef="P"/>
    <bpmn:sequenceFlow id="b" sourceRef="P" targetRef="X"/>
    <bpmn:sequenceFlow id="c" sourceRef="P" targetRef="Y"/>
    <bpmn:sequenceFlow id="d" sourceRef="X" targetRef="P2"/>
    <bpmn:sequenceFlow id="e" sourceRef="Y" targetRef="P2"/>
    <bpmn:sequenceFlow id="f" sourceRef="P2" targetRef="E"/>`);
  const [proc] = bpmnPaths(xml);
  assert.deepEqual(proc.paths.map(ids), ["S P X Y P2 E"]);
});

test("битый XML — UiError 2", () => {
  const bad = `<bpmn:process id="p"><bpmn:task id="t"></bpmn:process>`;
  assert.throws(
    () => parseBpmn(bad),
    (err) => err instanceof UiError && err.code === 2 && /^BPMN: .*\(позиция \d+\)$/.test(err.message),
  );
});

test("cli paths: текст и --json; ошибки вызова", async (t) => {
  const out = [];
  t.mock.method(process.stdout, "write", (chunk) => (out.push(String(chunk)), true));
  assert.equal(await cli(["paths", FIXTURE_PATH]), 0);
  const text = out.join("");
  assert.equal(text.split("\n")[0], "Процесс P1 «Заявка» (участник «Отдел снабжения»): путей 12, режим all");
  assert.match(text, /  недостижимы: U\n/);
  assert.match(text, /  1\. S \[Инициатор\] → A → G1 —Да→ B \[Согласующий\] → G2 —Согласовано→ J1 \[Инициатор\]/);
  out.length = 0;
  assert.equal(await cli(["paths", FIXTURE_PATH, "--json"]), 0);
  assert.deepEqual(JSON.parse(out.join("")), bpmnPaths(FIXTURE));
  await assert.rejects(cli(["paths"]), (err) => err instanceof UiError && err.code === 2 && err.message.includes(USAGE));
  await assert.rejects(
    cli(["paths", path.join(import.meta.dirname, "fixtures", "нет.bpmn")]),
    (err) => err instanceof UiError && err.code === 2 && /^нет файла: /.test(err.message),
  );
});

test("детерминизм: два вызова равны", () => {
  assert.deepEqual(bpmnPaths(FIXTURE), bpmnPaths(FIXTURE));
});

/** Цепочка из n XOR-ромбов; у ромба 1 ветка Y1 идёт через GV к W или V (V достижим только через Y1 → GV). */
function diamonds(n) {
  const nodes = ['<bpmn:startEvent id="S"/>'];
  const flows = [];
  const fl = (s, t) => flows.push(`<bpmn:sequenceFlow id="f${flows.length + 1}" sourceRef="${s}" targetRef="${t}"/>`);
  let prev = "S";
  for (let i = 1; i <= n; i++) {
    nodes.push(`<bpmn:exclusiveGateway id="G${i}"/><bpmn:task id="X${i}"/><bpmn:task id="Y${i}"/><bpmn:exclusiveGateway id="J${i}"/>`);
    fl(prev, `G${i}`);
    fl(`G${i}`, `X${i}`);
    fl(`G${i}`, `Y${i}`);
    fl(`X${i}`, `J${i}`);
    if (i === 1) {
      nodes.push('<bpmn:exclusiveGateway id="GV"/><bpmn:task id="W"/><bpmn:task id="V"/>');
      for (const [s, t] of [["Y1", "GV"], ["GV", "W"], ["GV", "V"], ["W", "J1"], ["V", "J1"]]) fl(s, t);
    } else fl(`Y${i}`, `J${i}`);
    prev = `J${i}`;
  }
  nodes.push('<bpmn:endEvent id="E"/>');
  fl(prev, "E");
  return wrap(nodes.join("") + flows.join(""));
}

test("покрытие: достижимый узел за веткой не теряется, непокрытое — в uncovered", () => {
  const [proc] = bpmnPaths(diamonds(11));
  const seen = new Set(proc.paths.flatMap((p) => p.steps.map((s) => s.id)));
  assert.equal(proc.mode, "coverage");
  assert.equal(seen.has("V"), true);
  assert.deepEqual(proc.uncovered, []);
  assert.deepEqual(bpmnPaths(FIXTURE)[0].uncovered, []);
});

test("ключ пути: старт и id потоков по порядку обхода", () => {
  const [proc] = bpmnPaths(FIXTURE);
  assert.equal(proc.paths[0].key, "S|f1>f2>f3>f5>f6>f8>f9>f11>f13");
});
