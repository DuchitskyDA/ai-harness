// detach — запуск процессов стенда в фоне без окна консоли (harness-torm).
//
// На Windows detached-процесс (DETACHED_PROCESS) консоли не имеет, и консольный внук (node от pnpm под cmd) выделяет
// новую ВИДИМУЮ консоль: windowsHide действует только на прямого потомка. Поэтому на win32 стартует detached хост —
// `node detach.mjs --log <лог> [--verbatim] -- <команда>`: он запускает настоящую команду не detached, с windowsHide и
// stdio через pipe в лог (с дескриптором libuv CREATE_NO_WINDOW не ставит), и потомок с внуками получает консоль без окна.
// Хост ждёт потомка и выходит с его кодом; PID хоста — тот, что пишется в stand.json, down гасит дерево от него.
// Командная строка хоста содержит исходную команду, поэтому commandMarker стенда её узнаёт. posix — без хоста.

import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOST_FILE = fileURLToPath(import.meta.url);

/** Спека запуска -> то, что реально стартует detached: на win32 хост с командой в аргументах, иначе спека как есть. */
export function detachedSpec(spec, { platform = process.platform, logFile, node = process.execPath, host = HOST_FILE }) {
  if (platform !== "win32") return spec;
  const flags = spec.verbatim ? ["--verbatim"] : [];
  return { file: node, args: [host, "--log", logFile, ...flags, "--", spec.file, ...spec.args], verbatim: false };
}

/** Аргументы хоста (после имени скрипта) -> { log, verbatim, file, args }. */
export function parseHostArgs(argv) {
  const sep = argv.indexOf("--");
  const head = sep < 0 ? argv : argv.slice(0, sep);
  const logAt = head.indexOf("--log");
  const log = logAt < 0 ? undefined : head[logAt + 1];
  const [file, ...args] = sep < 0 ? [] : argv.slice(sep + 1);
  if (!log || !file) throw new Error("хост: нужны --log <файл> и команда после --");
  return { log, verbatim: head.includes("--verbatim"), file, args };
}

/**
 * Хост: запускает команду не detached и со скрытым окном, вывод пишет в лог. Промис — код выхода потомка
 * (1, если он не запустился или завершён сигналом). Зависимости (spawn, openLog, cwd, env) подменяются в тестах.
 */
export function runHost(argv, { spawn = nodeSpawn, openLog = (file) => fs.createWriteStream(file, { flags: "a" }), cwd = process.cwd(), env = process.env } = {}) {
  const { log, verbatim, file, args } = parseHostArgs(argv);
  const out = openLog(log);
  return new Promise((resolve) => {
    const finish = (code) => out.end(() => resolve(code));
    let child;
    try {
      child = spawn(file, args, { cwd, env, windowsHide: true, windowsVerbatimArguments: verbatim, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      out.write(`хост: ${err.message}\n`);
      finish(1);
      return;
    }
    child.stdout.pipe(out, { end: false });
    child.stderr.pipe(out, { end: false });
    child.on("error", (err) => {
      out.write(`хост: ${err.message}\n`);
      finish(1);
    });
    child.on("close", (code) => finish(code ?? 1));
  });
}

/**
 * Старт в фоне -> { pid } (win32 — PID хоста). posix: detached напрямую, вывод в лог через дескриптор.
 * io = { platform, spawn, node, host } — подмена в тестах.
 */
export function startDetached(spec, { cwd, env, logFile }, io = {}) {
  const { platform = process.platform, spawn = nodeSpawn, node, host } = io;
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const run = detachedSpec(spec, { platform, logFile, node, host });
  const base = { cwd, env, detached: true, windowsHide: true, windowsVerbatimArguments: Boolean(run.verbatim) };
  const fd = platform === "win32" ? null : fs.openSync(logFile, "a");
  try {
    const child = spawn(run.file, run.args, { ...base, stdio: fd === null ? ["ignore", "ignore", "ignore"] : ["ignore", fd, fd] });
    child.on("error", () => {});
    child.unref();
    return { pid: child.pid ?? null };
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === HOST_FILE) {
  runHost(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`${err.message}\n`);
      process.exit(2);
    },
  );
}
