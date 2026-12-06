// Тесты detach.mjs (harness-torm): запуск стенда без окна консоли на Windows — спека хоста и сам хост на фейковом spawn.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";

import { detachedSpec, parseHostArgs, runHost, startDetached } from "./detach.mjs";
import { commandMarker, spawnSpec } from "./stand.mjs";

const NODE = "C:\\Program Files\\nodejs\\node.exe";
const HOST = "C:\\h\\detach.mjs";
const LOG = "C:\\proj\\.ui-local\\b1\\logs\\api.log";
const PROJECT = { name: "demo", stands: { local: { api: { start: ["pnpm", "--filter", "@my-app/api", "dev"] } } } };
const WIN = { platform: "win32", node: NODE, host: HOST, logFile: LOG };

const cmdSpec = () => spawnSpec(PROJECT.stands.local.api.start, "win32", "C:\\Windows\\system32\\cmd.exe");
const commandLine = (spec) => [spec.file, ...spec.args].join(" ");

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

function fakeLog() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(String(chunk));
      cb();
    },
  });
  return { stream, text: () => chunks.join("") };
}

test("detachedSpec win32: команда уходит аргументами хоста, маркер api остаётся в командной строке", () => {
  const spec = detachedSpec(cmdSpec(), WIN);

  assert.equal(spec.file, NODE);
  assert.equal(spec.args[0], HOST);
  assert.equal(spec.verbatim, false);
  assert.ok(commandLine(spec).includes(commandMarker("api", PROJECT, "b1")));
});

test("detachedSpec win32: маркер web остаётся в командной строке хоста", () => {
  const web = { file: NODE, args: ["C:\\h\\cli.mjs", "stand", "web", "--task", "b1", "--project", "demo"], verbatim: false };

  assert.ok(commandLine(detachedSpec(web, WIN)).includes(commandMarker("web", PROJECT, "b1")));
});

test("detachedSpec posix: спека без хоста и без изменений", () => {
  const spec = { file: "pnpm", args: ["--filter", "@my-app/api", "dev"], verbatim: false };

  assert.deepEqual(detachedSpec(spec, { platform: "darwin", logFile: LOG }), spec);
});

test("parseHostArgs: аргументы хоста разбираются обратно в исходную спеку", () => {
  const orig = cmdSpec();
  const parsed = parseHostArgs(detachedSpec(orig, WIN).args.slice(1));

  assert.deepEqual(parsed, { log: LOG, verbatim: true, file: orig.file, args: orig.args });
});

test("runHost: потомок не detached и со скрытым окном, вывод идёт в лог, код равен коду потомка", async () => {
  const calls = [];
  const child = fakeChild();
  const log = fakeLog();
  const spawn = (file, args, options) => {
    calls.push({ file, args, options });
    return child;
  };
  const done = runHost(["--log", LOG, "--verbatim", "--", "cmd.exe", "/d", "/s", "/c", '"pnpm dev"'], { spawn, openLog: () => log.stream, cwd: "C:\\proj", env: { A: "1" } });
  child.stdout.write("out;");
  child.stderr.write("err;");
  child.stdout.end();
  child.stderr.end();
  child.emit("close", 3);

  assert.equal(await done, 3);
  assert.deepEqual(calls[0].args, ["/d", "/s", "/c", '"pnpm dev"']);
  assert.deepEqual(calls[0].options, { cwd: "C:\\proj", env: { A: "1" }, windowsHide: true, windowsVerbatimArguments: true, stdio: ["ignore", "pipe", "pipe"] });
  assert.match(log.text(), /out;/);
  assert.match(log.text(), /err;/);
});

test("runHost: потомок не запустился — причина в логе, код 1", async () => {
  const child = fakeChild();
  const log = fakeLog();
  const done = runHost(["--log", LOG, "--", "nope.exe"], { spawn: () => child, openLog: () => log.stream, cwd: "C:\\proj", env: {} });
  child.emit("error", new Error("spawn nope.exe ENOENT"));

  assert.equal(await done, 1);
  assert.match(log.text(), /ENOENT/);
});

test("startDetached win32: стартует detached хост со скрытым окном и без stdio, PID — хоста", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "detach-"));
  const calls = [];
  const spawn = (file, args, options) => {
    calls.push({ file, args, options });
    return { pid: 4242, on() {}, unref() {} };
  };
  const logFile = path.join(dir, "logs", "api.log");
  const started = startDetached(cmdSpec(), { cwd: dir, env: {}, logFile }, { platform: "win32", spawn, node: NODE, host: HOST });
  fs.rmSync(dir, { recursive: true, force: true });

  assert.deepEqual(started, { pid: 4242 });
  assert.equal(calls[0].file, NODE);
  assert.equal(calls[0].options.detached, true);
  assert.equal(calls[0].options.windowsHide, true);
  assert.deepEqual(calls[0].options.stdio, ["ignore", "ignore", "ignore"]);
});

test("startDetached posix: как раньше — detached напрямую, вывод в лог через дескриптор", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "detach-"));
  const calls = [];
  const spawn = (file, args, options) => {
    calls.push({ file, args, options });
    return { pid: 7, on() {}, unref() {} };
  };
  const spec = { file: "pnpm", args: ["dev"], verbatim: false };
  startDetached(spec, { cwd: dir, env: {}, logFile: path.join(dir, "logs", "api.log") }, { platform: "darwin", spawn });
  fs.rmSync(dir, { recursive: true, force: true });

  assert.equal(calls[0].file, "pnpm");
  assert.deepEqual(calls[0].args, ["dev"]);
  assert.equal(calls[0].options.detached, true);
  assert.equal(typeof calls[0].options.stdio[1], "number");
});
