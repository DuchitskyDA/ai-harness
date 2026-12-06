// Характеристика самостоятельного harness/ui: help, коды, junction, автономность.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { HELP, main } from "./cli.mjs";
import { PROJECTS_DIR, UiError, loadProject } from "./project.mjs";
import { makeProjectsDir } from "./testkit.mjs";

const UI_DIR = import.meta.dirname;
const NEW_CLI = path.join(UI_DIR, "cli.mjs");
const BPMN = path.join(UI_DIR, "fixtures", "bpmn-small.bpmn");

const spawnCli = (cli, args) => {
  const r = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", windowsHide: true });
  return { out: r.stdout, err: r.stderr, code: r.status };
};

/** Вызов main с перехватом stdout/stderr. */
async function capture(t, fn) {
  let out = "";
  let err = "";
  t.mock.method(process.stdout, "write", (s) => ((out += s), true));
  t.mock.method(process.stderr, "write", (s) => ((err += s), true));
  const code = await fn();
  t.mock.restoreAll();
  return { out, err, code };
}

test("help_new_paths: все формы справки — HELP + LF, код 0, новые пути", async (t) => {
  const results = [];
  await [[], ["--help"], ["help"], ["-h"]].reduce(async (prev, argv) => {
    await prev;
    results.push(await capture(t, () => main(argv)));
  }, Promise.resolve());
  assert.deepEqual(results.map((r) => r.code), [0, 0, 0, 0]);
  assert.deepEqual(results.map((r) => r.out), Array(4).fill(`${HELP}\n`));
  assert.deepEqual(results.map((r) => r.err), ["", "", "", ""]);
  assert.ok(!HELP.includes("harness/runtime/ui"));
  assert.ok(HELP.includes("~/.harness/ui"));
});

test("repeat_main: bogus 2 -> help 0 -> bogus 2 без остаточного состояния", async (t) => {
  const a = await capture(t, () => main(["bogus"]));
  const b = await capture(t, () => main(["help"]));
  const c = await capture(t, () => main(["bogus"]));
  assert.deepEqual([a.code, b.code, c.code], [2, 0, 2]);
  assert.equal(a.err, `Неизвестная подкоманда «bogus».\n\n${HELP}\n`);
  assert.equal(a.out, "");
  assert.deepEqual(c, a);
  assert.equal(b.out, `${HELP}\n`);
});

test("dispatcher_codes_ctx: write из ctx, коды 0/1/2", async () => {
  let text = "";
  const code = await main(["bpmn", "paths", BPMN, "--json"], { deps: { write: (s) => (text += s) } });
  assert.equal(code, 0);
  assert.ok(Array.isArray(JSON.parse(text)));
  const err = (e) => ({ deps: { write: () => { throw e; } } });
  const mute = { write: () => true };
  const orig = process.stderr.write;
  process.stderr.write = mute.write;
  try {
    assert.equal(await main(["bpmn", "paths", BPMN, "--json"], err(new Error("relocation-probe"))), 1);
    assert.equal(await main(["bpmn", "paths", BPMN, "--json"], err(new UiError("relocation-probe", 2))), 2);
  } finally {
    process.stderr.write = orig;
  }
});

test("direct_cli: прямой запуск NEW_CLI — --help 0, bogus 2", () => {
  assert.deepEqual([["--help"], ["bogus"]].map((args) => spawnCli(NEW_CLI, args).code), [0, 2]);
});

test("junction_cli: запуск через ссылку на harness не пропускается и не дублируется", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ui-junction-"));
  const link = path.join(tmp, "harness");
  fs.symlinkSync(path.join(UI_DIR, ".."), link, "junction");
  t.after(() => {
    fs.unlinkSync(link); // только ссылка, цель не трогаем
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const calls = [["--help"], ["bogus"]];
  const direct = calls.map((args) => spawnCli(NEW_CLI, args));
  assert.deepEqual(calls.map((args) => spawnCli(path.join(link, "ui", "cli.mjs"), args)), direct);
  assert.deepEqual(direct.map((r) => r.code), [0, 2]);
});

test("standalone_cli: модуль без runtime и тестов работает", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ui-standalone-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.readdirSync(UI_DIR)
    .filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs"))
    .map((f) => fs.copyFileSync(path.join(UI_DIR, f), path.join(tmp, f)));
  fs.copyFileSync(path.join(UI_DIR, "package.json"), path.join(tmp, "package.json"));
  fs.copyFileSync(path.join(UI_DIR, "package-lock.json"), path.join(tmp, "package-lock.json"));
  fs.mkdirSync(path.join(tmp, "fixtures"));
  fs.copyFileSync(BPMN, path.join(tmp, "fixtures", "bpmn-small.bpmn"));
  assert.equal(spawnCli(path.join(tmp, "cli.mjs"), ["--help"]).code, 0);
  const r = spawnCli(path.join(tmp, "cli.mjs"), ["bpmn", "paths", path.join(tmp, "fixtures", "bpmn-small.bpmn"), "--json"]);
  assert.equal(r.code, 0);
  assert.ok(Array.isArray(JSON.parse(r.out)));
});

test("PROJECTS_DIR рядом с project.mjs", () => {
  assert.equal(PROJECTS_DIR, path.join(UI_DIR, "projects"));
  assert.ok(path.isAbsolute(PROJECTS_DIR));
});

test("repeat_project: выбор не кешируется между projectsDir", () => {
  const a = makeProjectsDir({});
  const b = makeProjectsDir({});
  try {
    const notRefused = [a.dir, b.dir, a.dir].filter((dir) => {
      try {
        loadProject({ name: "nope", projectsDir: dir, cwd: UI_DIR });
        return true;
      } catch (e) {
        return !(e instanceof UiError && e.code === 2);
      }
    });
    assert.deepEqual(notRefused, [], "каждый вызов должен отказать кодом 2");
  } finally {
    a.cleanup();
    b.cleanup();
  }
});
