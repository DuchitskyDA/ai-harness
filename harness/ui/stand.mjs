// stand — изолированный стенд проекта и вход без показа пароля (harness-iqoo.3).
//
// `stand up --stand local --task <id>`: docker compose проекта под именем ui-<id> со своими container_name,
// портами и томами (compose.override.yml поверх файла проекта), миграции, SQL проекта stands.local.beforeSeedSql
// (psql в postgres своего compose-проекта) и демо-сид, api и web на свободных портах, ожидание готовности,
// вход каждой ролью stands.local.login.roles (пароль роли — из её файла ключей, по умолчанию envFile проекта)
// и сессия браузера: в browser-state.json остаётся роль по умолчанию.
// `stand role --task <id> --role <роль>`: кладёт в browser-state.json сессию другой роли, стенд не трогает.
// `stand up --stand develop --task <id> [--role <роль>]`: ничего не поднимает, входит учёткой роли из локального файла вне git
// (stands.develop.login.roles; `stand role` на develop входит заново); `stand account --role <роль> --user <логин>`
// пишет файл учётки роли с новым паролем и печатает пароль один раз.
// `stand down --task <id>`: гасит только своё — compose по имени ui-<id> и процессы по PID из stand.json
// со сверкой пути образа и командной строки. `stand web --task <id>` — служебное: vite проекта на порту стенда.
//
// Состояние: <фронт>/.ui-local/<id>/{stand.json, compose.override.yml, logs/, auth/<роль>.json}, сессия роли по
// умолчанию (и develop) — .ui-local/auth/<стенд>.json; сессии ролей develop — .ui-local/<id>/auth/<роль>.json.
// Пароли не печатаются и не пишутся в stand.json и логи (redact). Сетевых настроек машины и чужих процессов
// модуль не касается: процессы гасятся по PID с запуска, контейнеры — по имени compose-проекта.
//
// API: cli(argv, ctx = {}) — ctx = { cwd?, projectsDir?, deps? }; runUp, runDown, runRole, runAccount, runWeb(project, { task, signal }, deps).
// deps (все необязательны): run, start, processInfo, killTree, freePort, fetch, sleep, now, loadPlaywright,
// resolveVite, home, write, warn, env, platform, comspec. Коды: 0 — готово, 1 — не получилось, 2 — вызов или настройки.

import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

import { IPV4_LOOPBACK, firstLine, parseArgs as parseFlags, unknownFlag, extraArg } from "./common.mjs";
import { startDetached } from "./detach.mjs";
import { RESERVED, ensureUiLocal } from "./layout.mjs";
import { ROLE_RE, UiError, isAbsLike, loadProject, resolveDevelopCredentials, takeProjectFlag } from "./project.mjs";
import { loadPlaywright as defaultLoadPlaywright } from "./shots.mjs";
import {
  mergeStorageState,
  readDevelopAccount,
  readJsonOrNull,
  sharedStateFile,
  signIn,
  switchStorageState,
  writeDevelopAccount,
  writeJson,
} from "./stand-auth.mjs";

export { mergeStorageState, switchStorageState };

export const USAGE =
  "Использование: node ~/.harness/ui/cli.mjs stand up --stand local|develop --task <id> [--role <роль>] [--project <имя>]\n" +
  "               node ~/.harness/ui/cli.mjs stand down --task <id> [--project <имя>]\n" +
  "               node ~/.harness/ui/cli.mjs stand role --task <id> --role <роль> [--project <имя>]\n" +
  "               node ~/.harness/ui/cli.mjs stand account --role <роль> --user <логин> [--project <имя>]";

const TASK_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const STANDS = ["local", "develop"];
const VITE_ENV = { command: "serve", mode: "development", isSsrBuild: false, isPreview: false };
const READY_POLL_MS = 1000;
const FETCH_TIMEOUT_MS = 5000;
const CLI_FILE = fileURLToPath(new URL("./cli.mjs", import.meta.url));

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// ─── аргументы ───────────────────────────────────────────────────────────────

const FLAGS = {
  up: ["--stand", "--task", "--role"],
  down: ["--task"],
  web: ["--task"],
  role: ["--task", "--role"],
  account: ["--role", "--user"],
};

/**
 * argv (без --project) -> { action: "up"|"down"|"web", stand, task } (у up с флагом --role — ещё role),
 * { action: "role", stand: null, task, role } или { action: "account", stand: null, task: null, role, user }.
 * Ошибка вызова — UiError 2 с USAGE.
 */
export function parseArgs(argv) {
  const fail = (message) => new UiError(`${message}\n${USAGE}`, 2);
  const [action, ...rest] = argv;
  if (!Object.hasOwn(FLAGS, action)) throw fail("Нужно действие: up, down, role или account.");
  const args = readFlags(FLAGS[action], rest, fail);
  checkUp(action, args, fail);
  checkTarget(action, args, fail);
  const { stand, task, role, user } = args;
  if (role !== null && !ROLE_RE.test(role)) throw fail(`--role «${role}»: недопустимое имя роли.`);
  if (action === "account") return { action, stand: null, task: null, role, user };
  if (action === "role") return { action, stand: null, task, role };
  return role === null ? { action, stand, task } : { action, stand, task, role };
}

function readFlags(allowed, rest, fail) {
  const args = { stand: null, task: null, role: null, user: null };
  parseFlags(rest, {
    values: Object.fromEntries(allowed.map((flag) => [flag, (value) => { args[flag.slice(2)] = value; }])),
    missing: (flag) => fail(`После ${flag} нужно значение.`),
    onUnknown: unknownFlag(fail),
    positional: extraArg(fail),
  });
  return args;
}

/** up: стенд из STANDS, --role только у develop. */
function checkUp(action, { stand, role }, fail) {
  if (action !== "up") return;
  if (!STANDS.includes(stand)) throw fail(`--stand: нужно ${STANDS.join(" или ")}.`);
  if (role !== null && stand !== "develop") throw fail("--role у up — только со --stand develop; у local роль переключает stand role.");
}

/** account: нужны --role и --user; остальные: допустимый --task, у role ещё --role. */
function checkTarget(action, { task, role, user }, fail) {
  if (action === "account") {
    if (role === null) throw fail("Нет --role.");
    if (user === null) throw fail("Нет --user.");
    return;
  }
  if (task === null) throw fail("Нет --task.");
  if (!TASK_RE.test(task) || task.includes("..") || RESERVED.includes(task)) throw fail(`--task «${task}»: недопустимый id.`);
  if (action === "role" && role === null) throw fail("Нет --role.");
}

// ─── чистые функции ──────────────────────────────────────────────────────────

/** Имя проекта compose: ui- + id в нижнем регистре, символы вне [a-z0-9_-] заменены на `-`. */
export function composeProjectName(task) {
  return `ui-${String(task).toLowerCase().replace(/[^a-z0-9_-]/g, "-")}`;
}

/** Аргументы docker: config, up, down. */
export function composeArgs({ project, file, override, services = [] }, action) {
  const head = ["compose", "-p", project, "-f", file];
  if (action === "config") return [...head, "config", "--format", "json"];
  if (action === "up") return [...head, "-f", override, "up", "-d", "--wait", ...services];
  if (action === "down") return [...head, "-f", override, "down", "--volumes"];
  throw new UiError(`composeArgs: неизвестное действие «${action}»`, 2);
}

/** Имя сервиса postgres в конфиге compose (образ postgres*) или null. */
export function postgresService(config) {
  for (const [name, service] of Object.entries(config?.services ?? {})) {
    if (String(service.image ?? "").split("/").pop().startsWith("postgres")) return name;
  }
  return null;
}

/** Аргументы docker: SQL внутри сервиса postgres своего compose-проекта; psql под POSTGRES_USER и POSTGRES_DB контейнера, пароль не нужен. */
export function sqlArgs({ project, file, override }, service, sql) {
  const psql = 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$HARNESS_SQL"';
  return ["compose", "-p", project, "-f", file, "-f", override, "exec", "-T", "-e", `HARNESS_SQL=${sql}`, service, "sh", "-c", psql];
}

const PORT_ATTEMPTS= 20;

/** Свободный порт на хосте. */
export function freePort(host = IPV4_LOOPBACK) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", (err) => reject(new UiError(`Нет свободного порта (${host}): ${err?.code ?? err?.message}`, 1)));
    probe.listen(0, host, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** Различные свободные порты по именам; повтор пропускается, после 20 попыток — UiError 1. */
export async function pickPorts(names, pick = freePort) {
  const ports = {};
  const used = new Set();
  for (const name of names) {
    let chosen = null;
    for (let attempt = 0; attempt < PORT_ATTEMPTS && chosen === null; attempt++) {
      const port = await pick();
      if (!used.has(port)) chosen = port;
    }
    if (chosen === null) throw new UiError(`Не нашёл свободный порт для «${name}» за ${PORT_ATTEMPTS} попыток`, 1);
    used.add(chosen);
    ports[name] = chosen;
  }
  return ports;
}

const publishedPorts = (service) => (Array.isArray(service?.ports) ? service.ports.filter((p) => p?.published) : []);

/** Имена `<сервис>:<target>` всех опубликованных портов compose-конфига. */
export function publishedKeys(config, services = null) {
  const keys = [];
  for (const [name, service] of Object.entries(config?.services ?? {})) {
    if (services && !services.includes(name)) continue;
    for (const port of publishedPorts(service)) keys.push(`${name}:${port.target}`);
  }
  return keys;
}

/** Идентификатор сессии для метки harness-session: HARNESS_SESSION или CODEX_THREAD_ID, иначе null. */
function sessionId(env) {
  return String(env?.HARNESS_SESSION ?? "").trim() || String(env?.CODEX_THREAD_ID ?? "").trim() || null;
}

/** Имена сервисов из depends_on (список или объект JSON-конфига compose). */
function dependencyNames(service) {
  const deps = service?.depends_on;
  if (Array.isArray(deps)) return deps.filter((name) => typeof name === "string");
  return isObject(deps) ? Object.keys(deps) : [];
}

/** Транзитивные зависимости списка only из config.services (кроме самих only). */
function transitiveDeps(config, only) {
  const all = config?.services ?? {};
  const seen = new Set(only);
  const extra = new Set();
  const queue = [...only];
  while (queue.length > 0) {
    for (const dep of dependencyNames(all[queue.shift()])) {
      if (!seen.has(dep) && Object.hasOwn(all, dep)) {
        seen.add(dep);
        extra.add(dep);
        queue.push(dep);
      }
    }
  }
  return extra;
}

/** YAML поверх compose-файла по JSON `config`: свои container_name, порты на IPv4 loopback, метка сессии и имена томов. */
export function composeOverride(config, task, { ports, only = null, session = null }) {
  const project = composeProjectName(task);
  const label = typeof session === "string" ? session.trim() || null : null;
  const listed = only ? new Set(only) : null;
  const deps = listed ? transitiveDeps(config, only) : new Set();
  const services = Object.entries(config?.services ?? {})
    .filter(([name]) => !listed || listed.has(name) || deps.has(name))
    .flatMap(([name, service]) =>
      serviceOverride(name, service, { project, ports, session: label, remapPorts: !listed || listed.has(name) }),
    );
  const volumes = volumeOverrides(config, project);
  const lines = [];
  if (services.length > 0) lines.push("services:", ...services);
  if (volumes.length > 0) lines.push("volumes:", ...volumes);
  return `${lines.join("\n")}\n`;
}

/** Строки сервиса в override: свой container_name, опубликованные порты на IPv4 loopback и метка harness-session; нечего менять — []. */
function serviceOverride(name, service, { project, ports, session = null, remapPorts = true }) {
  const own = [];
  if (service.container_name) own.push(`    container_name: ${JSON.stringify(`${project}-${name}`)}`);
  const published = remapPorts ? publishedPorts(service) : [];
  if (published.length > 0) own.push("    ports: !override", ...published.map((port) => portLine(name, port, ports)));
  if (session) own.push("    labels:", `      harness-session: ${JSON.stringify(session)}`);
  return own.length > 0 ? [`  ${JSON.stringify(name)}:`, ...own] : [];
}

function portLine(name, port, ports) {
  const host = ports[`${name}:${port.target}`];
  if (host === undefined) throw new UiError(`Нет порта хоста для ${name}:${port.target}`, 1);
  const proto = port.protocol && port.protocol !== "tcp" ? `/${port.protocol}` : "";
  return `      - ${JSON.stringify(`${IPV4_LOOPBACK}:${host}:${port.target}${proto}`)}`;
}

/** Строки volumes: тома без имени ui-<id>_ получают его; внешний том — ошибка. */
function volumeOverrides(config, project) {
  const volumes = [];
  for (const [key, volume] of Object.entries(config?.volumes ?? {})) {
    if (volume?.external) throw new UiError(`Том «${key}» внешний: изолированный стенд его не создаст и чужой не тронет`, 1);
    if (!String(volume?.name ?? "").startsWith(`${project}_`)) {
      volumes.push(`  ${JSON.stringify(key)}:`, `    name: ${JSON.stringify(`${project}_${key}`)}`);
    }
  }
  return volumes;
}

/** Адреса БД и Redis стенда -> { stack, api }; services — только эти сервисы, env — добавка в окружение api (адреса стенда её перекрывают). */
export function standEnv(config, ports, { services = null, env = {} } = {}) {
  const stack = {};
  for (const [name, service] of Object.entries(config?.services ?? {})) {
    if (services && !services.includes(name)) continue;
    const image = String(service.image ?? "").split("/").pop();
    const port = publishedPorts(service)[0];
    if (!port) continue;
    const host = ports[`${name}:${port.target}`];
    if (image.startsWith("postgres")) {
      const e = service.environment ?? {};
      const enc = encodeURIComponent;
      stack.DATABASE_URL = `postgresql://${enc(e.POSTGRES_USER ?? "")}:${enc(e.POSTGRES_PASSWORD ?? "")}@${IPV4_LOOPBACK}:${host}/${enc(e.POSTGRES_DB ?? "")}`;
    } else if (image.startsWith("redis")) {
      stack.REDIS_URL = `redis://${IPV4_LOOPBACK}:${host}`;
    }
  }
  return { stack, api: { ...env, ...stack, API_PORT: String(ports.api), CORS_ORIGINS: `http://${IPV4_LOOPBACK}:${ports.web}` } };
}

const ORIGIN_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i;

function rewriteTarget(target, fromOrigin, toOrigin) {
  if (typeof target !== "string") return target;
  const m = ORIGIN_RE.exec(target);
  if (!m) return target;
  try {
    if (new URL(m[0]).origin !== new URL(fromOrigin).origin) return target;
  } catch {
    return target;
  }
  return toOrigin + target.slice(m[0].length);
}

/** proxy vite: target (строка или поле объекта) с origin fromOrigin -> toOrigin, остальное сохраняется. */
export function rewriteProxy(proxy, fromOrigin, toOrigin) {
  if (!isObject(proxy)) return proxy;
  const out = {};
  for (const [key, value] of Object.entries(proxy)) {
    if (typeof value === "string") out[key] = rewriteTarget(value, fromOrigin, toOrigin);
    else if (isObject(value)) out[key] = { ...value, target: rewriteTarget(value.target, fromOrigin, toOrigin) };
    else out[key] = value;
  }
  return out;
}

/** Адрес с хостом IPv4 loopback и заданным портом. */
export function localUrl(url, port) {
  const u = new URL(url);
  u.hostname = IPV4_LOOPBACK;
  u.port = String(port);
  return u.toString();
}

/** Команда запуска: win32 — через cmd /d /s /c, иначе argv как есть. */
export function spawnSpec(argv, platform = process.platform, comspec) {
  if (platform !== "win32") return { file: argv[0], args: argv.slice(1), verbatim: false };
  for (const arg of argv) {
    if (/[\s"&|<>^%]/.test(arg)) throw new UiError(`Аргумент «${arg}» нельзя передать через cmd: пробел или "&|<>^%`, 2);
  }
  return { file: comspec ?? "cmd.exe", args: ["/d", "/s", "/c", `"${argv.join(" ")}"`], verbatim: true };
}

/** Адрес, который откроет browse: local — web стенда; develop — адрес, с Basic — с учёткой в адресе. */
export function browseUrl(project, stand, { creds, ports } = {}) {
  if (stand === "local") return localUrl(project.stands.local.web.url, ports.web);
  const base = project.stands.develop.url;
  if (!creds?.basic) return base;
  const u = new URL(base);
  return `${u.protocol}//${encodeURIComponent(creds.basic.user)}:${encodeURIComponent(creds.basic.password)}@${u.host}/`;
}

/** Подстрока командной строки, по которой down узнаёт свой процесс. */
export function commandMarker(name, project, task) {
  if (name === "api") return project.stands.local.api.start.join(" ");
  return `stand web --task ${task} --project ${project.name}`;
}

/** Все подстроки, по которым down узнаёт свой процесс: web, поднятый до переименования флага, несёт --bead. */
export function commandMarkers(name, project, task) {
  const current = commandMarker(name, project, task);
  return name === "web" ? [current, current.replace(" --task ", " --bead ")] : [current];
}

/** Непустые значения secrets в тексте -> ***. */
export function redact(text, secrets) {
  let out = String(text ?? "");
  const list = [...new Set((secrets ?? []).filter((s) => typeof s === "string" && s !== ""))].sort((a, b) => b.length - a.length);
  for (const secret of list) out = out.split(secret).join("***");
  return out;
}

// ─── внешняя среда (подменяется в тестах) ───────────────────────────────────

function defaultRun(spec, { cwd, env }) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(spec.file, spec.args, { cwd, env, windowsHide: true, windowsVerbatimArguments: Boolean(spec.verbatim), stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ code: 1, stdout, stderr: firstLine(err) });
      return;
    }
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (err) => resolve({ code: 1, stdout, stderr: `${stderr}${firstLine(err)}` }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function execText(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, encoding: "utf8", timeout: 15000 }, (err, stdout) => resolve(err ? null : stdout));
  });
}

async function defaultProcessInfo(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "win32") {
    const script = `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object ExecutablePath, CommandLine | ConvertTo-Json`;
    const text = await execText("powershell", ["-NoProfile", "-NonInteractive", "-Command", script]);
    if (!text || text.trim() === "") return null;
    try {
      const row = JSON.parse(text);
      return { image: row.ExecutablePath ?? null, commandLine: row.CommandLine ?? "" };
    } catch {
      return null;
    }
  }
  const image = await execText("ps", ["-o", "comm=", "-p", String(pid)]);
  if (!image || image.trim() === "") return null;
  const commandLine = await execText("ps", ["-o", "args=", "-p", String(pid)]);
  return { image: image.trim(), commandLine: (commandLine ?? "").trim() };
}

async function defaultKillTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) throw new UiError(`Неверный PID «${pid}»`, 1);
  if (process.platform === "win32") {
    await execText("taskkill", ["/PID", String(pid), "/T", "/F"]);
    return;
  }
  process.kill(-pid, "SIGTERM");
}

function withDefaults(deps = {}) {
  return {
    platform: process.platform,
    comspec: process.env.ComSpec,
    env: process.env,
    run: defaultRun,
    start: startDetached,
    processInfo: defaultProcessInfo,
    killTree: defaultKillTree,
    freePort,
    fetch: (url) => fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    loadPlaywright: () => defaultLoadPlaywright(),
    resolveVite: async (dir) => (await import("./serve.mjs")).resolveVite(dir),
    home: os.homedir(),
    write: (text) => process.stdout.write(text),
    warn: (text) => process.stderr.write(`${text}\n`),
    ...deps,
  };
}

// ─── файлы стенда ────────────────────────────────────────────────────────────

const taskDir = (project, task) => path.join(project.uiLocal, task);
const standFileOf = (project, task) => path.join(taskDir(project, task), "stand.json");

/** Задача, чей stand.json существует: сам id, иначе предок по отрезанию хвоста «.N»; никого — task как есть. */
export function resolveStandTask(project, task) {
  for (let cur = task; ; cur = cur.slice(0, cur.lastIndexOf("."))) {
    if (fs.existsSync(standFileOf(project, cur))) return cur;
    if (!cur.includes(".")) return task;
  }
}

/** Предок задачи со стендом эпика (у самого задачи стенда нет) или null. */
function epicStandOwner(project, task) {
  if (fs.existsSync(standFileOf(project, task))) return null;
  const owner = resolveStandTask(project, task);
  return owner === task ? null : owner;
}
const overrideFileOf = (project, task) => path.join(taskDir(project, task), "compose.override.yml");
const logsDirOf = (project, task) => path.join(taskDir(project, task), "logs");

function appendLog(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, text);
}

export function readStand(file, { required = false } = {}) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (required) throw new UiError(`${file}: не читается — ${String(err.message).split("\n")[0]}`, 2);
    if (err.code === "ENOENT") return null;
    throw new UiError(`stand.json не читается (${file}): ${firstLine(err)}`, 1);
  }
}

/** Файл сессии роли из stand.json задачи или стенда эпика-предка. Роли нет — UiError 2, файла нет — 1. */
export function roleSession(project, task, role) {
  const state = readStand(standFileOf(project, resolveStandTask(project, task)), { required: true });
  const roles = state.roles ?? {};
  if (!Object.hasOwn(roles, role)) {
    throw new UiError(`роль «${role}» не настроена; есть: ${Object.keys(roles).join(", ")}`, 2);
  }
  if (!fs.existsSync(roles[role])) throw new UiError(`нет сессии роли ${role}: ${roles[role]}; перезапусти stand up`, 1);
  return roles[role];
}

const isoNow = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const dockerSpec = (args) => ({ file: "docker", args, verbatim: false });

/** Вызов с записью stdout и stderr в лог (значения secrets замазаны). */
async function runLogged(d, spec, { cwd, env, logFile, secrets }) {
  const res = await d.run(spec, { cwd, env });
  appendLog(logFile, redact(`${res.stdout ?? ""}${res.stderr ?? ""}`, secrets));
  return res;
}

function errorLine(stderr) {
  const lines = String(stderr ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => /Error/.test(l)) ?? lines.at(-1) ?? "";
}

// ─── up / down / web ─────────────────────────────────────────────────────────

/** stand up -> код выхода. */
export async function runUp(project, { stand, task, role }, deps = {}) {
  const d = withDefaults(deps);
  if (stand === "develop") return upDevelop(project, { task, role }, d);
  if (stand === "local") return upLocal(project, task, d);
  throw new UiError(`--stand «${stand}»: нужно ${STANDS.join(" или ")}.\n${USAGE}`, 2);
}

function developOf(project) {
  const develop = project.stands.develop;
  if (!develop) throw new UiError(`Стенд develop не настроен в project.json проекта ${project.name}`, 2);
  return develop;
}

const unknownRole = (roles, role) => new UiError(`роль «${role}» не настроена у develop; есть: ${Object.keys(roles).join(", ")}`, 2);

/** Вход на develop учёткой роли (сессия на dev истекает: на каждый вызов — заново) -> { fresh, file, creds }; сессия роли — в .ui-local/<id>/auth/<роль>.json. */
async function signInDevelop(project, { task, role }, d) {
  const develop = developOf(project);
  const { roles } = develop.login;
  if (!Object.hasOwn(roles, role)) throw unknownRole(roles, role);
  const creds = readDevelopAccount(resolveDevelopCredentials(roles[role].credentials, project.projectDir), role, roles[role].setup);
  ensureUiLocal(project);
  const file = path.join(taskDir(project, task), "auth", `${role}.json`);
  const httpCredentials = creds.basic ? { username: creds.basic.user, password: creds.basic.password } : undefined;
  const fresh = await signIn(d, { loginUrl: develop.login.url, user: creds.user, password: creds.password, httpCredentials, authFile: file, role });
  return { fresh, file, creds };
}

async function upDevelop(project, { task, role }, d) {
  const develop = developOf(project);
  const standFile = standFileOf(project, task);
  if (fs.existsSync(standFile)) throw new UiError(`стенд задачи ${task} уже поднят: ${standFile}`, 1);

  const name = role ?? develop.login.defaultRole;
  const { fresh, file, creds } = await signInDevelop(project, { task, role: name }, d);
  const authFile = path.join(project.uiLocal, "auth", "develop.json");
  writeJson(authFile, fresh);
  // Как у local: Playwright MCP проекта читает только общий файл; без слияния develop открывался на /login.
  const shared = sharedStateFile(d, project);
  writeJson(shared, switchStorageState(readJsonOrNull(shared), fresh, []));
  writeJson(standFile, { version: 1, bead: task, project: project.name, stand: "develop", startedAt: isoNow(), compose: null, processes: [], auth: authFile, role: name, roles: { [name]: file } });
  d.write(`stand: ${standFile}\n`);
  d.write(`roles: ${Object.keys(develop.login.roles).join(", ")} (сейчас ${name})\n`);
  d.write(`browse: ${browseUrl(project, "develop", { creds, ports: {} })}\n`);
  return 0;
}

async function upLocal(project, task, d) {
  const L = project.stands.local;
  if (!L) throw new UiError(`Стенд local не настроен в project.json проекта ${project.name}`, 2);
  const standFile = standFileOf(project, task);
  if (fs.existsSync(standFile)) throw new UiError(`стенд задачи ${task} уже поднят: ${standFile}`, 1);
  const owner = epicStandOwner(project, task);
  if (owner !== null) throw new UiError(`стенд эпика ${owner} уже поднят: гоняй tests-run --task ${task}, stand up не нужен`, 1);

  // файлы ключей читаются один раз на путь; всё это — до первого вызова docker
  const { fileEnv, passwords } = readLocalKeys(project, L);

  ensureUiLocal(project);
  const logs = logsDirOf(project, task);
  fs.mkdirSync(logs, { recursive: true });
  const ctx = {
    project,
    L,
    task,
    standFile,
    logs,
    composeLog: path.join(logs, "compose.log"),
    composeName: composeProjectName(task),
    composeFile: path.join(project.repoRoot, L.compose),
    cwd: project.repoRoot,
    fileEnv,
    passwords,
    // envFile стенда замазывается целиком, как раньше; из чужого файла роли — только её пароль:
    // короткие значения вроде SEED_DEMO=1 иначе превратили бы каждую «1» в логах в ***
    secrets: [...Object.values(fileEnv), ...Object.values(passwords)],
  };

  const config = await composeConfig(d, ctx);
  const postgres = postgresService(config);
  if (L.beforeSeedSql.length > 0 && postgres === null) throw new UiError("нет сервиса postgres в compose-файле (stands.local.beforeSeedSql)", 1);
  const boot = { ...ctx, ...(await planLocal(d, ctx, config)), postgres };

  try {
    await bootLocal(d, boot);
  } catch (err) {
    try {
      await runDown(project, { task }, d);
    } catch (downErr) {
      d.warn(`уборка стенда не завершена: ${firstLine(downErr)}`);
    }
    throw err;
  }

  d.write(`stand: ${standFile}\n`);
  d.write(`roles: ${Object.keys(L.login.roles).join(", ")} (сейчас ${L.login.defaultRole})\n`);
  d.write(`browse: ${browseUrl(project, "local", { creds: null, ports: boot.state.ports })}\n`);
  return 0;
}

/** Ключи стенда local -> { fileEnv: envFile стенда, passwords: пароль каждой роли }; нет файла или ключа — UiError 1. */
function readLocalKeys(project, L) {
  const envFiles = new Map();
  const readEnvFile = (rel) => {
    const file = path.join(project.repoRoot, rel);
    if (!envFiles.has(file)) envFiles.set(file, parseEnvFile(file));
    return { file, env: envFiles.get(file) };
  };
  const stand = readEnvFile(L.envFile);
  if (stand.env === null) throw new UiError(`нет файла ${stand.file} (stands.local.envFile)`, 1);
  const passwords = {};
  for (const [role, cfg] of Object.entries(L.login.roles)) {
    const { file, env } = readEnvFile(cfg.envFile);
    if (env === null) throw new UiError(`нет файла ${file} с паролем роли ${role} (ключ ${cfg.passwordKey})`, 1);
    if (!env[cfg.passwordKey]) throw new UiError(`в ${file} нет ключа ${cfg.passwordKey} (роль ${role})`, 1);
    passwords[role] = env[cfg.passwordKey];
  }
  return { fileEnv: stand.env, passwords };
}

/** Ключи файла или null, если файла нет. */
function parseEnvFile(file) {
  try {
    return parseEnv(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return null;
  }
}

/** docker с выводом в compose.log; код не 0 — UiError 1 со строкой ошибки (секреты замазаны) и путём лога. */
async function dockerStep(d, ctx, { what, args }) {
  const { cwd, composeLog, secrets } = ctx;
  const res = await runLogged(d, dockerSpec(args), { cwd, env: d.env, logFile: composeLog, secrets });
  if (res.code !== 0) {
    throw new UiError(`${what} не прошёл (код ${res.code}): ${redact(errorLine(res.stderr), secrets)}, лог: ${composeLog}`, 1);
  }
  return res;
}

/** compose config проекта -> JSON-конфиг. */
async function composeConfig(d, ctx) {
  const args = composeArgs({ project: ctx.composeName, file: ctx.composeFile }, "config");
  const res = await dockerStep(d, ctx, { what: "compose config", args });
  try {
    return JSON.parse(res.stdout);
  } catch {
    throw new UiError(`compose config вернул не JSON, лог: ${ctx.composeLog}`, 1);
  }
}

/** Порты, compose.override.yml и stand.json стенда -> { state, stack, apiEnv }; адрес БД стенда — в ctx.secrets. */
async function planLocal(d, ctx, config) {
  const { project, L, task } = ctx;
  const ports = await pickPorts([...publishedKeys(config, L.services), "api", "web"], d.freePort);
  const override = overrideFileOf(project, task);
  fs.writeFileSync(override, composeOverride(config, task, { ports, only: L.services, session: sessionId(d.env) }));
  const { stack, api: apiEnv } = standEnv(config, ports, { services: L.services, env: L.env });
  ctx.secrets.push(stack.DATABASE_URL);
  const state = {
    version: 1,
    bead: task,
    project: project.name,
    stand: "local",
    startedAt: isoNow(),
    compose: { project: ctx.composeName, file: ctx.composeFile, override, ...(L.services ? { services: L.services } : {}) },
    ports,
    urls: {
      api: localUrl(L.api.url, ports.api),
      web: localUrl(L.web.url, ports.web),
      login: localUrl(L.login.url, ports.web),
    },
    processes: [],
    auth: path.join(project.uiLocal, "auth", "local.json"),
    role: L.login.defaultRole,
    roles: Object.fromEntries(Object.keys(L.login.roles).map((role) => [role, path.join(taskDir(project, task), "auth", `${role}.json`)])),
  };
  writeJson(ctx.standFile, state);
  return { state, stack, apiEnv };
}

/** Подъём по stand.json: compose up, migrate, beforeSeedSql, seed, api и web, готовность, вход ролей. */
async function bootLocal(d, boot) {
  const { L, state, stack, apiEnv, project, task } = boot;
  await dockerStep(d, boot, { what: "compose up", args: composeArgs(state.compose, "up") });
  // адреса стенда идут после envFile: файл не должен подменить изолированные БД и Redis
  await runStep(d, boot, { name: "migrate", argv: L.migrate, env: { ...d.env, ...stack } });
  // миграция проекта может оставить то, чего сид не перезапишет (хеш пароля админа): SQL проекта — в БД только этого стенда
  for (const sql of L.beforeSeedSql) {
    await dockerStep(d, boot, { what: "beforeSeedSql", args: sqlArgs(state.compose, boot.postgres, sql) });
  }
  await runStep(d, boot, { name: "seed", argv: L.seed, env: { ...d.env, ...boot.fileEnv, ...stack, ...L.seedEnv } });

  await launch(d, boot, { name: "api", spec: spawnSpec(L.api.start, d.platform, d.comspec), env: { ...d.env, ...apiEnv } });
  const web = { file: process.execPath, args: [CLI_FILE, "stand", "web", "--task", task, "--project", project.name], verbatim: false };
  await launch(d, boot, { name: "web", spec: web, env: { ...d.env } });
  await waitReady(d, boot, new Map([["api", localUrl(L.api.ready, state.ports.api)], ["web", state.urls.web]]));
  await signInLocal(d, boot);
}

/** Команда проекта с логом logs/<name>.log; код не 0 — UiError 1. */
async function runStep(d, ctx, { name, argv, env }) {
  const log = path.join(ctx.logs, `${name}.log`);
  const res = await runLogged(d, spawnSpec(argv, d.platform, d.comspec), { cwd: ctx.cwd, env, logFile: log, secrets: ctx.secrets });
  if (res.code !== 0) throw new UiError(`${name} не прошёл (код ${res.code}), лог: ${log}`, 1);
}

/** Фоновый процесс стенда; PID и образ — в stand.json сразу после старта. */
async function launch(d, boot, { name, spec, env }) {
  const logFile = path.join(boot.logs, `${name}.log`);
  const started = await d.start(spec, { cwd: boot.cwd, env, logFile });
  const info = started?.pid ? await d.processInfo(started.pid) : null;
  if (!info) throw new UiError(`${name} не запустился, лог: ${logFile}`, 1);
  boot.state.processes.push({ name, pid: started.pid, image: info.image });
  writeJson(boot.standFile, boot.state);
}

/** Ждёт 200 от каждого адреса pending до readyTimeoutSec. */
async function waitReady(d, boot, pending) {
  const { L, logs } = boot;
  const deadline = d.now() + L.readyTimeoutSec * 1000;
  for (;;) {
    await pollReady(d, pending);
    if (pending.size === 0) return;
    if (d.now() >= deadline) {
      throw new UiError(`${[...pending.keys()].join(", ")} не готов за ${L.readyTimeoutSec} с, лог: ${logs}`, 1);
    }
    await d.sleep(READY_POLL_MS);
  }
}

/** Один опрос: ответившие 200 уходят из pending. */
async function pollReady(d, pending) {
  for (const [name, url] of [...pending]) {
    try {
      if ((await d.fetch(url)).status === 200) pending.delete(name);
    } catch {
      // ещё не слушает
    }
  }
}

/** Вход каждой роли; сессия роли по умолчанию — в auth/local.json и browser-state.json. */
async function signInLocal(d, boot) {
  const { L, state, passwords, project } = boot;
  const sessions = {};
  for (const [role, cfg] of Object.entries(L.login.roles)) {
    sessions[role] = await signIn(d, { loginUrl: state.urls.login, user: cfg.user, password: passwords[role], authFile: state.roles[role], role });
  }
  const fresh = sessions[L.login.defaultRole];
  writeJson(state.auth, fresh);
  const shared = sharedStateFile(d, project);
  writeJson(shared, switchStorageState(readJsonOrNull(shared), fresh, Object.values(sessions)));
}

const normImage = (s, platform) => (platform === "win32" ? String(s).toLowerCase().replaceAll("/", "\\") : String(s));

/** stand down -> код выхода. Гасит только своё: compose ui-<id> и процессы с совпавшими образом и командной строкой. */
export async function runDown(project, { task }, deps = {}) {
  const d = withDefaults(deps);
  const standFile = standFileOf(project, task);
  const owner = epicStandOwner(project, task);
  if (owner !== null) throw new UiError(`стенд эпика ${owner} гасит оркестратор`, 1);
  const state = readStand(standFile);
  if (state === null) {
    d.write(`нечего гасить: нет ${standFile}\n`);
    return 0;
  }
  for (const proc of state.processes ?? []) {
    const name = proc.name;
    let reason = null;
    const info = await d.processInfo(proc.pid);
    const markers = name === "api" || name === "web" ? commandMarkers(name, project, task) : null;
    const line = String(info?.commandLine ?? "");
    if (info === null) reason = "нет процесса";
    else if (normImage(info.image, d.platform) !== normImage(proc.image, d.platform)) reason = `образ ${info.image} вместо ${proc.image}`;
    else if (markers !== null && !markers.some((marker) => line.includes(marker))) reason = `командная строка без «${markers[0]}»`;
    if (reason !== null) {
      d.warn(`пропущен ${name} PID ${proc.pid}: ${reason}`);
      continue;
    }
    try {
      await d.killTree(proc.pid);
    } catch (err) {
      d.warn(`не удалось погасить ${name} PID ${proc.pid}: ${firstLine(err)}`);
    }
  }
  if (state.compose) {
    const override = state.compose.override ?? overrideFileOf(project, task);
    if (!fs.existsSync(override)) {
      throw new UiError(`нет ${override}: compose ${state.compose.project} не погашен, погаси его вручную по имени проекта`, 1);
    }
    const log = path.join(logsDirOf(project, task), "compose.log");
    const res = await runLogged(d, dockerSpec(composeArgs({ ...state.compose, override }, "down")), { cwd: project.repoRoot, env: d.env, logFile: log, secrets: [] });
    if (res.code !== 0) throw new UiError(`compose down не прошёл (код ${res.code}): ${errorLine(res.stderr)}, лог: ${log}`, 1);
    fs.rmSync(override, { force: true });
  }
  fs.rmSync(standFile, { force: true });
  return 0;
}

/** stand role на develop: учётка роли входит заново, сессии ролей stand.json дополняются. */
async function roleDevelop(project, { state, task, role }, d) {
  const { fresh, file, creds } = await signInDevelop(project, { task, role }, d);
  const roles = { ...state.roles, [role]: file };
  const shared = sharedStateFile(d, project);
  writeJson(shared, switchStorageState(readJsonOrNull(shared), fresh, Object.values(roles).map(readJsonOrNull).filter((st) => st !== null)));
  writeJson(standFileOf(project, task), { ...state, role, roles });
  d.write(`role: ${role}\n`);
  d.write(`browse: ${browseUrl(project, "develop", { creds, ports: {} })}\n`);
  return 0;
}

/** stand role -> код выхода. local: кладёт в browser-state.json сессию роли, стенд и сессии ролей не меняются; develop: roleDevelop. */
export async function runRole(project, { task: own, role }, deps = {}) {
  const d = withDefaults(deps);
  const task = resolveStandTask(project, own);
  const standFile = standFileOf(project, task);
  const state = readStand(standFile);
  if (state === null) throw new UiError(`нет ${standFile}: сначала stand up`, 1);
  if (state.stand === "develop") return roleDevelop(project, { state, task, role }, d);
  const roles = state.roles ?? {};
  if (!Object.hasOwn(roles, role)) {
    throw new UiError(`роль «${role}» не настроена; есть: ${Object.keys(roles).join(", ") || "ни одной"}`, 2);
  }
  const fresh = readJsonOrNull(roles[role]);
  if (fresh === null) throw new UiError(`нет сессии роли ${role}: ${roles[role]}; перезапусти stand up`, 1);
  const known = Object.values(roles).map(readJsonOrNull).filter((st) => st !== null);
  const shared = sharedStateFile(d, project);
  writeJson(shared, switchStorageState(readJsonOrNull(shared), fresh, known));
  writeJson(standFile, { ...state, role });
  d.write(`role: ${role}\n`);
  d.write(`browse: ${browseUrl(project, "local", { creds: null, ports: state.ports })}\n`);
  return 0;
}

/** Basic из файла учётки (непустые user и password) или null: файла нет, он битый или Basic в нём неполный. */
function basicOf(file) {
  const basic = readJsonOrNull(file)?.basic;
  const str = (v) => typeof v === "string" && v !== "";
  return isObject(basic) && str(basic.user) && str(basic.password) ? { user: basic.user, password: basic.password } : null;
}

/** stand account -> код выхода. Файл учётки роли develop вне git: новый пароль, Basic переносится; пароль печатается один раз. */
export async function runAccount(project, { role, user }, deps = {}) {
  const d = withDefaults(deps);
  const { roles, defaultRole } = developOf(project).login;
  if (!Object.hasOwn(roles, role)) throw unknownRole(roles, role);
  const { credentials } = roles[role];
  if (!credentials.startsWith("~/") && !isAbsLike(credentials)) {
    throw new UiError(`учётка роли ${role} — файл оснастки ${credentials}; stand account пишет только файл с путём от ~ или абсолютным`, 2);
  }
  const fileOf = (name) => resolveDevelopCredentials(roles[name].credentials, project.projectDir);
  const file = fileOf(role);
  const password = writeDevelopAccount(file, user, basicOf(file) ?? basicOf(fileOf(defaultRole)) ?? undefined);
  d.write(`account: ${role} -> ${file}\n`);
  d.write(`password: ${password}\n`);
  return 0;
}

/** Служебное: vite проекта на порту стенда с proxy на свой api; работает до abort. */
export async function runWeb(project, { task: own, signal = new AbortController().signal }, deps = {}) {
  const d = withDefaults(deps);
  const task = resolveStandTask(project, own);
  const state = readStand(standFileOf(project, task));
  if (state === null) throw new UiError(`нет ${standFileOf(project, task)}: сначала stand up`, 1);
  const { api, web } = state.ports ?? {};
  if (!api || !web) throw new UiError("в stand.json нет портов api и web", 1);

  const { vite } = await d.resolveVite(project.frontRoot);
  const loaded = await vite.loadConfigFromFile(VITE_ENV, undefined, project.frontRoot, "warn");
  const base = loaded?.config ?? {};
  const config = vite.mergeConfig(base, {
    configFile: false,
    root: project.frontRoot,
    cacheDir: path.join(taskDir(project, task), "vite-cache"),
    clearScreen: false,
    server: { host: IPV4_LOOPBACK, port: web, strictPort: true, open: false },
  });
  if (base.server?.proxy) {
    const from = new URL(project.stands.local.api.url).origin;
    config.server = { ...config.server, proxy: rewriteProxy(base.server.proxy, from, `http://${IPV4_LOOPBACK}:${api}`) };
  }

  const server = await vite.createServer(config);
  try {
    await server.listen();
    await new Promise((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", resolve, { once: true });
    });
  } finally {
    await server.close();
  }
  return 0;
}

export async function cli(argv, ctx = {}) {
  const { name, rest } = takeProjectFlag(argv);
  const args = parseArgs(rest);
  const project = loadProject({ cwd: ctx.cwd ?? process.cwd(), name, projectsDir: ctx.projectsDir });
  const deps = ctx.deps ?? {};
  if (args.action === "up") return runUp(project, args, deps);
  if (args.action === "down") return runDown(project, args, deps);
  if (args.action === "role") return runRole(project, args, deps);
  if (args.action === "account") return runAccount(project, args, deps);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  return runWeb(project, { ...args, signal: controller.signal }, deps);
}
