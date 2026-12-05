// Стенд эпика для задач-детей и сервисы compose по списку (harness-9w7o.12).
import { IPV4_LOOPBACK } from "./common.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { CONFIG, rejectsUi, setup, standFixture } from "./stand-fixtures.mjs";
import { composeArgs, publishedKeys, resolveStandTask, runDown, runUp, standEnv } from "./stand.mjs";

test("resolve_stand_task: сам id, ближайший предок по отрезанию .N, иначе id как есть", (t) => {
  const env = setup(t);
  const mark = (task) => {
    fs.mkdirSync(path.join(env.project.uiLocal, task), { recursive: true });
    fs.writeFileSync(path.join(env.project.uiLocal, task, "stand.json"), "{}");
  };
  assert.equal(resolveStandTask(env.project, "e.1.3"), "e.1.3");
  mark("e");
  assert.equal(resolveStandTask(env.project, "e.1.3"), "e");
  mark("e.1");
  assert.equal(resolveStandTask(env.project, "e.1.3"), "e.1");
  mark("e.1.3");
  assert.equal(resolveStandTask(env.project, "e.1.3"), "e.1.3");
});

test("compose_up_services_and_ports_only_listed: имена сервисов в конце up, порты и адрес только по списку", () => {
  const c = { project: "ui-b1", file: "/r/c.yml", override: "/r/o.yml", services: ["postgres"] };
  assert.deepEqual(composeArgs(c, "up").slice(-2), ["--wait", "postgres"]);
  assert.deepEqual(composeArgs(c, "down"), composeArgs({ ...c, services: undefined }, "down"));
  assert.deepEqual(publishedKeys(CONFIG, ["postgres"]), ["postgres:5432"]);
  const ports = { "postgres:5432": 50001, api: 50003, web: 50004 };
  const { stack, api } = standEnv(CONFIG, ports, { services: ["postgres"], env: { REDIS_URL: `redis://${IPV4_LOOPBACK}:1`, DATABASE_URL: "x" } });
  assert.equal(stack.REDIS_URL, undefined);
  assert.equal(api.REDIS_URL, `redis://${IPV4_LOOPBACK}:1`);
  assert.equal(api.DATABASE_URL, `postgresql://my-app:fixture-password@${IPV4_LOOPBACK}:50001/my-app`);
});

test("up_local_services_list: up зовёт только сервисы списка, порт redis не резервируется, REDIS_URL из env проекта", async (t) => {
  const { env, deps, calls } = standFixture(t, { services: { services: ["postgres"], env: { REDIS_URL: `redis://${IPV4_LOOPBACK}:1` } } });
  assert.equal(await runUp(env.project, { stand: "local", task: "b1" }, deps), 0);
  const up = calls.docker.find((a) => a.includes("up"));
  assert.equal(up.at(-1), "postgres");
  assert.deepEqual(JSON.parse(fs.readFileSync(env.standFile, "utf8")).ports, { "postgres:5432": 50001, api: 50002, web: 50003 });
  assert.equal(calls.starts[0].env.REDIS_URL, `redis://${IPV4_LOOPBACK}:1`);
});

test("up_local_refused_when_epic_stand_up: у предка stand.json есть — код 1 без docker; down ребёнка чужое не гасит", async (t) => {
  const { env, deps, calls } = standFixture(t);
  const parent = path.join(env.project.uiLocal, "e");
  fs.mkdirSync(parent, { recursive: true });
  fs.writeFileSync(path.join(parent, "stand.json"), "{}");
  await rejectsUi(() => runUp(env.project, { stand: "local", task: "e.1" }, deps), 1, /стенд эпика e уже поднят: гоняй tests-run --task e\.1, stand up не нужен/);
  await rejectsUi(() => runDown(env.project, { task: "e.1" }, deps), 1, /стенд эпика e гасит оркестратор/);
  assert.equal(calls.docker.length, 0);
  assert.ok(fs.existsSync(path.join(parent, "stand.json")));
});
