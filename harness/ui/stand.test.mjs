// Тесты stand.mjs (harness-iqoo.3): docker, процессы, vite и браузер — фейки, сети и настоящих процессов нет.
import { IPV4_LOOPBACK } from "./common.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";

import { UiError } from "./project.mjs";
import {
  browseUrl,
  cli,
  commandMarker,
  composeArgs,
  composeOverride,
  composeProjectName,
  freePort,
  localUrl,
  mergeStorageState,
  parseArgs,
  pickPorts,
  redact,
  rewriteProxy,
  runDown,
  runRole,
  runUp,
  runWeb,
  spawnSpec,
  standEnv,
  switchStorageState,
} from "./stand.mjs";
import { PASSWORD, DEV_PASSWORD, BASIC_PASSWORD, ADMIN_PW, CONFIG, PROXY, setup, makeDeps, readLogs, rejectsUi, standFixture } from "./stand-fixtures.mjs";

test("compose_name_and_args: имя проекта compose содержит id, аргументы docker по спеке", () => {
  assert.equal(composeProjectName("harness-iqoo.7"), "ui-harness-iqoo-7");
  assert.equal(composeProjectName("Ab C/1"), "ui-ab-c-1");
  const c = { project: "ui-b1", file: "/r/c.yml", override: "/r/o.yml" };
  assert.deepEqual(composeArgs(c, "config"), ["compose", "-p", "ui-b1", "-f", "/r/c.yml", "config", "--format", "json"]);
  assert.deepEqual(composeArgs(c, "up"), ["compose", "-p", "ui-b1", "-f", "/r/c.yml", "-f", "/r/o.yml", "up", "-d", "--wait"]);
  assert.deepEqual(composeArgs(c, "down"), ["compose", "-p", "ui-b1", "-f", "/r/c.yml", "-f", "/r/o.yml", "down", "--volumes"]);
});

test("spawn_spec_cmd_wrapper: win32 идёт через cmd /d /s /c, пробел в аргументе — ошибка вызова", () => {
  const argv = ["pnpm", "--filter", "@my-app/api", "dev"];
  const win = spawnSpec(argv, "win32", "C:\\Windows\\system32\\cmd.exe");
  assert.equal(win.file, "C:\\Windows\\system32\\cmd.exe");
  assert.deepEqual(win.args, ["/d", "/s", "/c", '"pnpm --filter @my-app/api dev"']);
  assert.equal(win.verbatim, true);
  assert.equal(spawnSpec(argv, "win32", undefined).file, "cmd.exe");
  const posix = spawnSpec(argv, "darwin");
  assert.equal(posix.file, "pnpm");
  assert.deepEqual(posix.args, ["--filter", "@my-app/api", "dev"]);
  assert.throws(() => spawnSpec(["pnpm", "a b"], "win32"), (e) => e instanceof UiError && e.code === 2);
  assert.throws(() => spawnSpec(["pnpm", "a&b"], "win32"), (e) => e instanceof UiError && e.code === 2);
});

test("pick_free_ports: порты различны, повтор пропускается, freePort отдаёт слушаемый порт", async () => {
  const seq = [50001, 50001, 50002, 50003, 50004];
  const ports = await pickPorts(["postgres:5432", "redis:6379", "api", "web"], async () => seq.shift());
  assert.deepEqual(ports, { "postgres:5432": 50001, "redis:6379": 50002, api: 50003, web: 50004 });
  await rejectsUi(() => pickPorts(["a", "b"], async () => 50001), 1);
  const port = await freePort();
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535);
  await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(port, IPV4_LOOPBACK, () => s.close(resolve));
  });
});

test("compose_override_isolates: свои container_name, порты и тома, чужое не остаётся", () => {
  const ports = { "postgres:5432": 50001, "redis:6379": 50002 };
  const yml = composeOverride({ ...CONFIG, volumes: { fixed: { name: "fixed" }, ok: { name: "ui-b1_ok" } } }, "b1", { ports });
  assert.match(yml, /container_name: "ui-b1-postgres"/);
  assert.match(yml, /container_name: "ui-b1-redis"/);
  assert.match(yml, /ports: !override/);
  assert.ok(yml.includes(JSON.stringify(`${IPV4_LOOPBACK}:50001:5432`)));
  assert.ok(yml.includes(JSON.stringify(`${IPV4_LOOPBACK}:50002:6379`)));
  assert.ok(!yml.includes("5433") && !yml.includes("my-app-postgres") && !yml.includes("my-app-redis"));
  assert.match(yml, /name: "ui-b1_fixed"/);
  assert.ok(!yml.includes("ui-b1_ok"));
  assert.throws(
    () => composeOverride({ ...CONFIG, volumes: { ext: { name: "ext", external: true } } }, "b1", { ports }),
    (e) => e instanceof UiError && e.code === 1,
  );
});

test("stand_env_urls: адреса стенда в окружении, логин и пароль БД кодируются", () => {
  const ports = { "postgres:5432": 50001, "redis:6379": 50002, api: 50003, web: 50004 };
  const { stack, api } = standEnv(CONFIG, ports);
  assert.equal(stack.DATABASE_URL, `postgresql://my-app:fixture-password@${IPV4_LOOPBACK}:50001/my-app`);
  assert.equal(stack.REDIS_URL, `redis://${IPV4_LOOPBACK}:50002`);
  assert.equal(api.API_PORT, "50003");
  assert.equal(api.CORS_ORIGINS, `http://${IPV4_LOOPBACK}:50004`);
  assert.equal(api.DATABASE_URL, stack.DATABASE_URL);
  const odd = structuredClone(CONFIG);
  odd.services.postgres.environment.POSTGRES_USER = "a b";
  assert.match(standEnv(odd, ports).stack.DATABASE_URL, /^postgresql:\/\/a%20b:/);
  assert.equal(localUrl("http://localhost:5173/login", 50004), `http://${IPV4_LOOPBACK}:50004/login`);
});

test("rewrite_proxy: свой origin заменяется, чужой и прочие поля целы", () => {
  const out = rewriteProxy(PROXY, "http://localhost:3000", `http://${IPV4_LOOPBACK}:50003`);
  assert.deepEqual(out["/api"], { target: `http://${IPV4_LOOPBACK}:50003`, changeOrigin: true, timeout: 600000, proxyTimeout: 600000 });
  const other = { "/a": { target: "http://other:9000" }, "/b": "http://other:9000", "/c": "http://localhost:3000/x" };
  const res = rewriteProxy(other, "http://localhost:3000", `http://${IPV4_LOOPBACK}:50003`);
  assert.deepEqual(res, { "/a": { target: "http://other:9000" }, "/b": "http://other:9000", "/c": `http://${IPV4_LOOPBACK}:50003/x` });
  assert.equal(rewriteProxy(undefined, "http://localhost:3000", `http://${IPV4_LOOPBACK}:1`), undefined);
});

test("up_local_isolated_no_leak: изолированный подъём, пароль и адрес БД не попадают в вывод, stand.json и логи", async (t) => {
  const { env, deps, calls, pwLog } = standFixture(t);
  assert.equal(await runUp(env.project, { stand: "local", task: "b1" }, deps), 0);

  const override = path.join(env.project.uiLocal, "b1", "compose.override.yml");
  assert.ok(fs.existsSync(override));
  assert.deepEqual(calls.docker.filter((args) => args.slice(0, 3).join(" ") !== "compose -p ui-b1"), []);
  assert.deepEqual(calls.docker.filter((args) => JSON.stringify(args).includes("my-app-dev")), []);
  const up = calls.docker.find((a) => a.includes("up"));
  assert.ok(up.includes(override));

  const [api, web] = calls.starts;
  assert.equal(api.env.API_PORT, "50003");
  assert.equal(api.env.DATABASE_URL, `postgresql://my-app:fixture-password@${IPV4_LOOPBACK}:50001/my-app`);
  assert.equal(api.cwd, env.project.repoRoot);
  assert.equal(web.spec.file, process.execPath);
  assert.deepEqual(web.spec.args.slice(1), ["stand", "web", "--task", "b1", "--project", "demo"]);
  assert.equal(web.cwd, env.project.repoRoot);

  const seed = calls.other.find((c) => JSON.stringify(c.spec).includes("seed.ts"));
  assert.equal(seed.env.SEED_DEMO_PASSWORD, PASSWORD);
  assert.equal(seed.env.SEED_DEMO, "1");
  assert.equal(seed.cwd, env.project.repoRoot);

  const stand = JSON.parse(fs.readFileSync(env.standFile, "utf8"));
  assert.deepEqual(stand.ports, { "postgres:5432": 50001, "redis:6379": 50002, api: 50003, web: 50004 });
  assert.equal(stand.urls.web, `http://${IPV4_LOOPBACK}:50004/`);
  assert.equal(stand.urls.login, `http://${IPV4_LOOPBACK}:50004/login`);
  assert.deepEqual(stand.processes.map((p) => [p.name, p.pid, p.image]), [["api", 101, "/x/node"], ["web", 102, "/x/node"]]);
  assert.equal(stand.compose.project, "ui-b1");

  const everything = [fs.readFileSync(env.standFile, "utf8"), calls.out.join(""), calls.warns.join(""), readLogs(env.project)].join("\n");
  assert.ok(!everything.includes(PASSWORD) && !everything.includes("my-app:fixture-password@"));
  assert.match(readLogs(env.project), /\*\*\*/);

  assert.equal(pwLog.gotos[0], `http://${IPV4_LOOPBACK}:50004/login`);
  assert.ok(pwLog.fills.some(([, v]) => v === "demo-fixture") && pwLog.fills.some(([, v]) => v === PASSWORD));
  assert.equal(calls.out.join("").trim().split("\n").at(-1), `browse: http://${IPV4_LOOPBACK}:50004/`);
  assert.ok(fs.existsSync(path.join(env.project.uiLocal, "auth", "local.json")));
  assert.ok(fs.existsSync(path.join(env.home, ".config", "harness", "demo", "browser-state.json")));
});

test("up_local_ready_timeout_tears_down: стенд не готов — гасится свой проект и процессы, stand.json удалён", async (t) => {
  const { env, deps, calls } = standFixture(t, {}, { fetchStatus: 503 });
  await rejectsUi(() => runUp(env.project, { stand: "local", task: "b1" }, deps), 1, /не готов/);
  assert.deepEqual([...calls.kills].sort(), [101, 102]);
  const last = calls.docker.at(-1);
  assert.deepEqual(last.slice(0, 3), ["compose", "-p", "ui-b1"]);
  assert.ok(last.includes("down") && last.includes("--volumes"));
  assert.ok(!fs.existsSync(env.standFile));
});

test("up_develop_basic_browse_only: develop ничего не поднимает, Basic только в строке browse", async (t) => {
  const { env, deps, calls, pwLog } = standFixture(t, { basic: true });
  assert.equal(await runUp(env.project, { stand: "develop", task: "b1" }, deps), 0);
  const browse = new URL("https://dev.example.test/");
  browse.username = "gate";
  browse.password = encodeURIComponent(BASIC_PASSWORD);
  assert.equal(calls.out.join("").trim().split("\n").at(-1), `browse: ${browse.href}`);
  assert.deepEqual(pwLog.contexts[0].httpCredentials, { username: "gate", password: BASIC_PASSWORD });
  assert.equal(calls.docker.length, 0);
  const text = fs.readFileSync(env.standFile, "utf8");
  const stand = JSON.parse(text);
  assert.equal(stand.compose, null);
  assert.deepEqual(stand.processes, []);
  const beforeBrowse = calls.out.join("").trim().split("\n").slice(0, -1).join("\n");
  const hidden = [text, beforeBrowse, calls.warns.join("")];
  assert.ok(!hidden.some((s) => s.includes(DEV_PASSWORD)), "DEV_PASSWORD");
  assert.ok(!hidden.some((s) => s.includes(BASIC_PASSWORD)), "BASIC_PASSWORD");
  assert.ok(!hidden.some((s) => s.includes("B%40sic")), "B%40sic");
  assert.ok(!calls.out.join("").includes(DEV_PASSWORD));
  assert.ok(fs.existsSync(path.join(env.project.uiLocal, "auth", "develop.json")));
});

test("up_develop_shared_state: сессия develop ложится в browser-state.json проекта, чужое цело", async (t) => {
  const env = setup(t);
  const shared = path.join(env.home, ".config", "harness", "demo", "browser-state.json");
  fs.mkdirSync(path.dirname(shared), { recursive: true });
  fs.writeFileSync(shared, JSON.stringify({ cookies: [], origins: [{ origin: `http://${IPV4_LOOPBACK}:5173`, localStorage: [] }] }));
  const { deps } = makeDeps(env);
  assert.equal(await runUp(env.project, { stand: "develop", task: "b1" }, deps), 0);
  const state = readJson(shared);
  assert.deepEqual(state.origins.map((o) => o.origin), [`http://${IPV4_LOOPBACK}:5173`]);
  assert.equal(state.cookies.length, 1);
  assert.deepEqual(state, { ...state, cookies: readJson(path.join(env.project.uiLocal, "auth", "develop.json")).cookies });
});

test("up_develop_no_credentials: нет файла учётки develop — код 1, путь в сообщении, без пароля и без браузера", async (t) => {
  const { env, deps, calls } = standFixture(t, { develop: false });
  await rejectsUi(
    () => runUp(env.project, { stand: "develop", task: "b1" }, deps),
    1,
    new RegExp("нет файла учётки develop: .*develop\\.json"),
  );
  assert.equal(calls.browserLoads, 0);
  assert.equal(calls.docker.length + calls.other.length + calls.starts.length, 0);
});

/** Стенд b1 со своим compose и процессами api 101 и web 102 -> { env, deps, calls, compose, write }; write кладёт stand.json и override заново. */
function downEnv(t) {
  const { env, deps, calls } = standFixture(t);
  const dir = path.join(env.project.uiLocal, "b1");
  fs.mkdirSync(dir, { recursive: true });
  const compose = { project: "ui-b1", file: path.join(env.project.repoRoot, "docker/compose.dev.yml"), override: path.join(dir, "compose.override.yml") };
  const write = () => {
    fs.writeFileSync(compose.override, "services: {}\n");
    fs.writeFileSync(
      env.standFile,
      JSON.stringify({ version: 1, bead: "b1", project: "demo", stand: "local", compose, processes: [{ name: "api", pid: 101, image: "/x/node" }, { name: "web", pid: 102, image: "/x/node" }] }),
    );
  };
  return { env, deps, calls, compose, write };
}

const GOOD_API = { image: "/x/node", commandLine: 'cmd.exe /d /s /c "pnpm --filter @my-app/api dev"' };
const FOREIGN_WEB = [
  ["чужой образ", { image: "/y/other", commandLine: "node stand web --task b1 --project demo" }],
  ["чужая командная строка", { image: "/x/node", commandLine: "node other.js" }],
];

for (const [label, web] of FOREIGN_WEB) {
  test(`down_only_own_project_and_pids (${label}): гасит свой compose и процессы со сверкой образа и командной строки`, async (t) => {
    const { env, deps, calls, compose, write } = downEnv(t);
    write();
    deps.processInfo = async (pid) => (pid === 101 ? GOOD_API : web);
    assert.equal(await runDown(env.project, { task: "b1" }, deps), 0);
    assert.deepEqual(calls.kills, [101]);
    assert.match(calls.warns.join("\n"), /102/);
    assert.deepEqual(calls.docker, [composeArgs(compose, "down")]);
    assert.ok(!fs.existsSync(env.standFile) && !fs.existsSync(compose.override));
  });
}

test("down_legacy_bead_marker: web, поднятый до переименования флага (--bead), гасится по stand.json", async (t) => {
  const { env, deps, calls, write } = downEnv(t);
  write();
  deps.processInfo = async (pid) => (pid === 101 ? GOOD_API : { image: "/x/node", commandLine: "node stand web --bead b1 --project demo" });
  assert.equal(await runDown(env.project, { task: "b1" }, deps), 0);
  assert.deepEqual(calls.kills, [101, 102]);
});

test("down_nothing_or_no_override: нет stand.json — нечего гасить; нет override — код 1 без docker", async (t) => {
  const { env, deps, calls, compose, write } = downEnv(t);
  assert.equal(await runDown(env.project, { task: "b1" }, deps), 0);
  assert.match(calls.out.join(""), /нечего гасить/);

  write();
  fs.rmSync(compose.override);
  await rejectsUi(() => runDown(env.project, { task: "b1" }, deps), 1);
  assert.equal(calls.docker.length, 0);
});

function webFixture(t) {
  const env = setup(t);
  fs.mkdirSync(path.dirname(env.standFile), { recursive: true });
  fs.writeFileSync(env.standFile, '{"ports":{"api":50003,"web":50004}}');
  const seen = { closed: 0, listened: 0, config: null };
  const vite = {
    loadConfigFromFile: async () => ({ config: { plugins: ["p"], server: { port: 5173, proxy: PROXY } } }),
    mergeConfig: (a, b) => ({ ...a, ...b, server: { ...a.server, ...b.server } }),
    createServer: async (config) => {
      seen.config = config;
      return { listen: async () => { seen.listened++; }, close: async () => { seen.closed++; } };
    },
  };
  return { env, seen, deps: { resolveVite: async () => ({ vite }) } };
}

test("web_child_vite_config: vite проекта на своём порту с proxy на свой api, до abort", async (t) => {
  const { env, seen, deps } = webFixture(t);
  const controller = new AbortController();
  const done = runWeb(env.project, { task: "b1", signal: controller.signal }, deps);
  controller.abort();
  assert.equal(await done, 0);
  const { config } = seen;
  assert.equal(config.root, env.project.frontRoot);
  assert.equal(config.server.port, 50004);
  assert.equal(config.server.strictPort, true);
  assert.equal(config.server.host, IPV4_LOOPBACK);
  assert.equal(config.server.open, false);
  assert.ok(config.cacheDir.startsWith(path.join(env.project.uiLocal, "b1")));
  assert.equal(config.server.proxy["/api"].target, `http://${IPV4_LOOPBACK}:50003`);
  assert.deepEqual(config.plugins, ["p"]);
  assert.equal(seen.listened, 1);
  assert.equal(seen.closed, 1);
});

/** Снимает обработчики сигнала, добавленные после снимка before (cli вешает process.once на SIGTERM и SIGINT). */
function dropNewListeners(signal, before) {
  for (const listener of process.listeners(signal)) {
    if (!before.includes(listener)) process.removeListener(signal, listener);
  }
}

for (const signal of ["SIGTERM", "SIGINT"]) {
  test(`cli_web_stops_on_signal (${signal}): stand web через cli закрывает vite по сигналу`, async (t) => {
    const { env, seen, deps } = webFixture(t);
    const before = { SIGTERM: process.listeners("SIGTERM"), SIGINT: process.listeners("SIGINT") };
    let timer;
    try {
      const ctx = { cwd: env.repo.root, projectsDir: path.dirname(env.project.projectDir), deps };
      const done = cli(["web", "--task", "b1", "--project", "demo"], ctx);
      const [stop] = process.listeners(signal).filter((l) => !before[signal].includes(l));
      stop();
      const timeout = new Promise((resolve) => {
        timer = setTimeout(resolve, 2000, "не остановился");
      });
      assert.equal(await Promise.race([done, timeout]), 0);
      assert.equal(seen.closed, 1);
    } finally {
      clearTimeout(timer);
      dropNewListeners("SIGTERM", before.SIGTERM);
      dropNewListeners("SIGINT", before.SIGINT);
    }
  });
}

test("merge_storage_state: чужие cookie и origin сохраняются, свои заменяются", () => {
  const existing = {
    cookies: [{ name: "a", value: "old", domain: "x", path: "/" }, { name: "sid", value: "old", domain: IPV4_LOOPBACK, path: "/" }],
    origins: [{ origin: "http://x", localStorage: [] }, { origin: `http://${IPV4_LOOPBACK}:1`, localStorage: [{ name: "k", value: "old" }] }],
  };
  const fresh = {
    cookies: [{ name: "sid", value: "new", domain: IPV4_LOOPBACK, path: "/" }],
    origins: [{ origin: `http://${IPV4_LOOPBACK}:1`, localStorage: [{ name: "k", value: "new" }] }],
  };
  const merged = mergeStorageState(existing, fresh);
  assert.deepEqual(merged.cookies.map((c) => [c.name, c.value]).sort(), [["a", "old"], ["sid", "new"]]);
  assert.deepEqual(merged.origins.map((o) => [o.origin, o.localStorage[0]?.value]).sort(), [[`http://${IPV4_LOOPBACK}:1`, "new"], ["http://x", undefined]]);
  assert.deepEqual(mergeStorageState(null, fresh), fresh);
  assert.equal(redact("p=S3 x S3", ["S3", ""]), "p=*** x ***");
});

for (const argv of [["up", "--task", "b1"], ["up", "--stand", "prod", "--task", "b1"], ["down"], ["down", "--task", ".."], []]) {
  test(`parse_args_rejects ${JSON.stringify(argv)}: ошибка вызова — UiError 2`, () => {
    assert.throws(() => parseArgs(argv), (e) => e instanceof UiError && e.code === 2, JSON.stringify(argv));
  });
}

test("parse_args_and_already_up: разбор аргументов, повторный up при stand.json — код 1", async (t) => {
  assert.deepEqual(parseArgs(["up", "--stand", "local", "--task", "b1"]), { action: "up", stand: "local", task: "b1" });
  assert.deepEqual(parseArgs(["down", "--task=b1"]), { action: "down", stand: null, task: "b1" });
  assert.equal(parseArgs(["web", "--task", "b1"]).action, "web");
  const env = setup(t);
  fs.mkdirSync(path.dirname(env.standFile), { recursive: true });
  fs.writeFileSync(env.standFile, "{}");
  const { deps } = makeDeps(env);
  await rejectsUi(() => runUp(env.project, { stand: "local", task: "b1" }, deps), 1, /уже поднят/);
});

test("compose_up_failure_logged_and_torn_down: сбой compose up — причина и compose.log, затем down своего проекта", async (t) => {
  const { env, deps, calls } = standFixture(t, {}, { upFail: true });
  await rejectsUi(
    () => runUp(env.project, { stand: "local", task: "b1" }, deps),
    1,
    /Error response from daemon: Conflict[\s\S]*compose\.log/,
  );
  const log = fs.readFileSync(path.join(env.project.uiLocal, "b1", "logs", "compose.log"), "utf8");
  assert.match(log, /pulling/);
  assert.match(log, /Error response from daemon: Conflict/);
  const last = calls.docker.at(-1);
  assert.deepEqual(last.slice(0, 3), ["compose", "-p", "ui-b1"]);
  assert.ok(last.includes("down") && last.includes("--volumes"));
  assert.equal(calls.starts.length, 0);
});

test("start_without_process_is_failure: процесса api нет сразу после старта — сбой, web не стартует", async (t) => {
  const { env, deps, calls } = standFixture(t, {}, { noInfo: [101] });
  await rejectsUi(() => runUp(env.project, { stand: "local", task: "b1" }, deps), 1, /api не запустился/);
  assert.equal(calls.starts.length, 1);
  assert.ok(calls.docker.at(-1).includes("down"));
  assert.ok(!fs.existsSync(env.standFile));
});

test("browse_url_and_marker: адрес входа и маркер командной строки процесса", (t) => {
  const env = setup(t);
  assert.equal(browseUrl(env.project, "local", { creds: null, ports: { web: 50004 } }), `http://${IPV4_LOOPBACK}:50004/`);
  assert.equal(browseUrl(env.project, "develop", { creds: {}, ports: {} }), "https://dev.example.test");
  assert.equal(commandMarker("api", env.project, "b1"), "pnpm --filter @my-app/api dev");
  assert.equal(commandMarker("web", env.project, "b1"), "stand web --task b1 --project demo");
});

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const sharedStateFile = (env) => path.join(env.home, ".config", "harness", "demo", "browser-state.json");
const sidOf = (state) => state.cookies.filter((c) => c.name === "sid").map((c) => c.value);
const outLines = (calls) => calls.out.join("").trim().split("\n");

test("up_local_roles_each_signed_in: каждая роль входит своим паролем, сессии по ролям, паролей нигде не видно", async (t) => {
  const { env, deps, calls, pwLog } = standFixture(t, { roles: true }, { migrateOut: `echo ${ADMIN_PW} step 1` });
  assert.equal(await runUp(env.project, { stand: "local", task: "b1" }, deps), 0);

  assert.deepEqual(pwLog.fills.map(([, value]) => value), ["demo-fixture", PASSWORD, "admin-fixture", ADMIN_PW]);
  const authDir = path.join(env.project.uiLocal, "b1", "auth");
  const files = {
    initiator: path.join(authDir, "initiator.json"),
    admin: path.join(authDir, "admin.json"),
    byDefault: path.join(env.project.uiLocal, "auth", "local.json"),
    shared: sharedStateFile(env),
  };
  assert.deepEqual(sidOf(readJson(files.initiator)), ["demo-fixture"]);
  assert.deepEqual(sidOf(readJson(files.admin)), ["admin-fixture"]);
  assert.deepEqual(sidOf(readJson(files.byDefault)), ["demo-fixture"]);
  assert.deepEqual(sidOf(readJson(files.shared)), ["demo-fixture"]);

  const stand = readJson(env.standFile);
  assert.equal(stand.role, "initiator");
  assert.deepEqual(stand.roles, { initiator: files.initiator, admin: files.admin });
  assert.equal(stand.auth, files.byDefault);
  const lines = outLines(calls);
  assert.equal(lines.at(-2), "roles: initiator, admin (сейчас initiator)");
  assert.equal(lines.at(-1), `browse: http://${IPV4_LOOPBACK}:50004/`);

  // файл роли не попадает в окружение сида
  const seed = calls.other.find((c) => JSON.stringify(c.spec).includes("seed.ts"));
  assert.equal(seed.env.SEED_DEMO_PASSWORD, PASSWORD);
  assert.equal(seed.env.ADMIN_PASSWORD, undefined);

  // значение из файла роли в логе замазано, нигде больше пароли не видны
  // из файла роли замазан только её пароль: короткие значения (SEED_DEMO=1) лог не портят
  assert.match(readLogs(env.project), /echo \*\*\* step 1/);
  const everything = [
    calls.out.join(""), calls.warns.join(""), readLogs(env.project),
    ...Object.values(files).map((f) => fs.readFileSync(f, "utf8")),
    fs.readFileSync(env.standFile, "utf8"),
  ].join("\n");
  assert.ok(!everything.includes(PASSWORD), "пароль виден");
  assert.ok(!everything.includes(ADMIN_PW), "пароль виден");
});

const ROLE_KEY_MISSING = [
  ["нет ключа", { roles: true, adminKey: false }, /в .*\.env нет ключа ADMIN_PASSWORD \(роль admin\)/],
  ["нет файла роли", { roles: true, adminKey: null }, /нет файла .*\.env с паролем роли admin \(ключ ADMIN_PASSWORD\)/],
  ["нет envFile стенда", { roles: true, envFile: false }, /нет файла .*\.env\.local \(stands\.local\.envFile\)/],
];

for (const [label, options, pattern] of ROLE_KEY_MISSING) {
  test(`up_local_role_key_missing (${label}): у роли нет ключа или файла — код 1 до docker и браузера`, async (t) => {
    const env = setup(t, { ...options, adminKey: options.adminKey ?? true });
    if (options.adminKey === null) fs.rmSync(path.join(env.repo.root, ".env"));
    const { deps, calls } = makeDeps(env);
    await rejectsUi(() => runUp(env.project, { stand: "local", task: "b1" }, deps), 1, pattern);
    assert.equal(calls.docker.length, 0);
    assert.equal(calls.browserLoads, 0);
    assert.ok(!fs.existsSync(env.standFile));
  });
}

test("up_local_role_login_fails: вход второй роли не удался — код 1 с именем роли, стенд погашен", async (t) => {
  const { env, deps, calls } = standFixture(t, { roles: true }, { failLogin: "admin-fixture" });
  await rejectsUi(() => runUp(env.project, { stand: "local", task: "b1" }, deps), 1, /вход не удался \(роль admin\): http:\/\/127\.0\.0\.1:50004\/login/);
  assert.deepEqual([...calls.kills].sort(), [101, 102]);
  assert.ok(calls.docker.at(-1).includes("down"));
  assert.ok(!fs.existsSync(env.standFile));
});

test("role_switch_puts_role_session: stand role кладёт сессию роли в browser-state.json, чужое цело", async (t) => {
  const env = setup(t, { roles: true });
  const shared = sharedStateFile(env);
  fs.mkdirSync(path.dirname(shared), { recursive: true });
  fs.writeFileSync(
    shared,
    JSON.stringify({ cookies: [{ name: "a", value: "x", domain: "x", path: "/" }], origins: [{ origin: "http://x", localStorage: [] }] }),
  );
  const { deps, calls } = makeDeps(env);
  await runUp(env.project, { stand: "local", task: "b1" }, deps);
  assert.deepEqual(sidOf(readJson(shared)), ["demo-fixture"]);

  calls.out.length = 0;
  assert.equal(await runRole(env.project, { task: "b1", role: "admin" }, deps), 0);
  const state = readJson(shared);
  assert.deepEqual(sidOf(state), ["admin-fixture"]);
  assert.ok(state.cookies.some((c) => c.name === "a" && c.value === "x"));
  assert.ok(state.origins.some((o) => o.origin === "http://x"));
  assert.equal(readJson(env.standFile).role, "admin");
  const lines = outLines(calls);
  assert.equal(lines.at(-2), "role: admin");
  assert.equal(lines.at(-1), `browse: http://${IPV4_LOOPBACK}:50004/`);

  assert.equal(await runRole(env.project, { task: "b1", role: "initiator" }, deps), 0);
  assert.deepEqual(sidOf(readJson(shared)), ["demo-fixture"]);
  assert.equal(readJson(env.standFile).role, "initiator");

  const everything = [calls.out.join(""), calls.warns.join(""), fs.readFileSync(shared, "utf8"), fs.readFileSync(env.standFile, "utf8")].join("\n");
  assert.ok(!everything.includes(PASSWORD), "пароль виден");
  assert.ok(!everything.includes(ADMIN_PW), "пароль виден");
});

test("role_switch_errors: нет стенда, неизвестная роль develop и local, нет сессии — понятный отказ", async (t) => {
  const { env, deps, calls } = standFixture(t, { roles: true });
  await rejectsUi(() => runRole(env.project, { task: "b1", role: "admin" }, deps), 1, /сначала stand up/);

  await runUp(env.project, { stand: "develop", task: "b1" }, deps);
  await rejectsUi(() => runRole(env.project, { task: "b1", role: "admin" }, deps), 2, /роль «admin» не настроена у develop; есть: default/);
  fs.rmSync(env.standFile);

  await runUp(env.project, { stand: "local", task: "b1" }, deps);
  await rejectsUi(() => runRole(env.project, { task: "b1", role: "nobody" }, deps), 2, /роль «nobody» не настроена; есть: initiator, admin/);

  fs.rmSync(readJson(env.standFile).roles.admin);
  await rejectsUi(() => runRole(env.project, { task: "b1", role: "admin" }, deps), 1, /нет сессии роли admin: .*admin\.json; перезапусти stand up/);
  assert.equal(readJson(env.standFile).role, "initiator");
  assert.equal(calls.docker.filter((a) => a.includes("up")).length, 1);
});

test("switch_storage_state: сессии других ролей уходят, чужие cookie и origin остаются, свежая добавляется", () => {
  const cookie = (name, value, domain = IPV4_LOOPBACK) => ({ name, value, domain, path: "/" });
  const origin = (value) => ({ origin: `http://${IPV4_LOOPBACK}:1`, localStorage: [{ name: "tok", value }] });
  const stateA = { cookies: [cookie("rt", "A"), cookie("sid", "A")], origins: [origin("A")] };
  const stateB = { cookies: [cookie("sid", "B")], origins: [origin("B")] };
  const existing = {
    cookies: [cookie("a", "x", "x"), ...stateA.cookies],
    origins: [{ origin: "http://x", localStorage: [] }, ...stateA.origins],
  };

  const out = switchStorageState(existing, stateB, [stateA, stateB]);
  assert.deepEqual(out.cookies.map((c) => [c.name, c.value]).sort(), [["a", "x"], ["sid", "B"]]);
  assert.deepEqual(out.origins.map((o) => [o.origin, o.localStorage[0]?.value]).sort(), [[`http://${IPV4_LOOPBACK}:1`, "B"], ["http://x", undefined]]);
  // без сессий ролей — обычное слияние: cookie rt прежней роли остаётся
  const merged = switchStorageState(existing, stateB, []);
  assert.deepEqual(merged.cookies.map((c) => [c.name, c.value]).sort(), [["a", "x"], ["rt", "A"], ["sid", "B"]]);
  assert.deepEqual(merged, mergeStorageState(existing, stateB));
  assert.deepEqual(switchStorageState(null, stateB, [stateA]), stateB);
});

test("parse_args_role: действие role требует --task и --role, имя роли проверяется", () => {
  assert.deepEqual(parseArgs(["role", "--task", "b1", "--role", "admin"]), { action: "role", stand: null, task: "b1", role: "admin" });
  assert.deepEqual(parseArgs(["role", "--role=cs-operator", "--task=b1"]), { action: "role", stand: null, task: "b1", role: "cs-operator" });
  // у up и down объект прежний, без ключа role
  assert.deepEqual(parseArgs(["down", "--task", "b1"]), { action: "down", stand: null, task: "b1" });
});

const PARSE_ROLE_BAD = [
  [["role", "--task", "b1"], /Нет --role\./],
  [["role", "--task", "b1", "--role", "Admin"], /--role «Admin»: недопустимое имя роли\./],
  [["role", "--role", "admin"], /Нет --task\./],
  [["up", "--stand", "local", "--task", "b1", "--role", "admin"], /--role у up — только со --stand develop; у local роль переключает stand role\./],
  [["down", "--task", "b1", "--role", "admin"], /Неизвестный флаг «--role»\./],
  [[], /Нужно действие: up, down, role или account\./],
];

for (const [argv, pattern] of PARSE_ROLE_BAD) {
  test(`parse_args_role_rejects ${JSON.stringify(argv)}: UiError 2 с причиной и USAGE`, () => {
    assert.throws(() => parseArgs(argv), (e) => e instanceof UiError && e.code === 2 && pattern.test(e.message) && e.message.includes("stand role --task"), JSON.stringify(argv));
  });
}

const RESET_SQL = `UPDATE users SET "passwordHash" = NULL WHERE id = 42`;

/** deps.run с отметкой порядка шагов: migrate, sql (docker compose exec), seed. */
function traceSteps(deps) {
  const steps = [];
  const inner = deps.run;
  deps.run = async (spec, options) => {
    const text = JSON.stringify(spec);
    if (spec.file === "docker" && spec.args.includes("exec")) steps.push({ step: "sql", args: spec.args });
    else if (text.includes("seed.ts")) steps.push({ step: "seed" });
    else if (text.includes("migrate")) steps.push({ step: "migrate" });
    return inner(spec, options);
  };
  return steps;
}

test("up_local_before_seed_sql: SQL проекта идёт в postgres своего compose-проекта между migrate и seed", async (t) => {
  const second = "DELETE FROM sessions";
  const { env, deps } = standFixture(t, { beforeSeedSql: [RESET_SQL, second] });
  const steps = traceSteps(deps);
  assert.equal(await runUp(env.project, { stand: "local", task: "b1" }, deps), 0);

  assert.deepEqual(steps.map((s) => s.step), ["migrate", "sql", "sql", "seed"]);
  const [first, next] = steps.filter((s) => s.step === "sql").map((s) => s.args);
  const override = path.join(env.project.uiLocal, "b1", "compose.override.yml");
  assert.deepEqual(first.slice(0, 3), ["compose", "-p", "ui-b1"]);
  assert.ok(first.includes(override) && first.includes("exec") && first.includes("-T"));
  assert.equal(first[first.indexOf("postgres") - 1].startsWith("HARNESS_SQL="), true);
  assert.ok(first.includes(`HARNESS_SQL=${RESET_SQL}`));
  assert.ok(next.includes(`HARNESS_SQL=${second}`));
  assert.match(first.at(-1), /^psql .*"\$POSTGRES_USER".*"\$POSTGRES_DB".*"\$HARNESS_SQL"$/);
  assert.ok(fs.existsSync(env.standFile));
});

const BEFORE_SEED_FAILS = [
  ["sql", /beforeSeedSql не прошёл \(код 1\): psql: relation "users" does not exist, лог: .*compose\.log/],
  ["noPostgres", /нет сервиса postgres в compose-файле \(stands\.local\.beforeSeedSql\)/],
];

for (const [kind, pattern] of BEFORE_SEED_FAILS) {
  test(`up_local_before_seed_sql_fails (${kind}): сбой SQL или нет сервиса postgres — код 1, сид не запущен, стенд погашен`, async (t) => {
    const { env, deps, calls } = standFixture(t, { beforeSeedSql: [RESET_SQL] });
    const steps = traceSteps(deps);
    const inner = deps.run;
    deps.run = async (spec, options) => {
      if (spec.file !== "docker") return inner(spec, options);
      if (kind === "noPostgres" && spec.args.includes("config")) {
        return { code: 0, stdout: JSON.stringify({ name: "ui-b1", services: { redis: CONFIG.services.redis } }), stderr: "" };
      }
      if (kind === "sql" && spec.args.includes("exec")) {
        return { code: 1, stdout: "", stderr: 'psql: relation "users" does not exist' };
      }
      return inner(spec, options);
    };
    await rejectsUi(() => runUp(env.project, { stand: "local", task: "b1" }, deps), 1, pattern);
    assert.ok(!steps.some((s) => s.step === "seed"));
    assert.equal(calls.starts.length, 0);
    assert.ok(!fs.existsSync(env.standFile));
    if (kind === "sql") assert.ok(calls.docker.at(-1).includes("down"));
  });
}

test("compose_override_adds_harness_session_label: ставит метку всем выбранным сервисам, без session не добавляет", () => {
  const ports = { "postgres:5432": 50001, "redis:6379": 50002 };
  const cfg = { ...CONFIG, services: { ...CONFIG.services, worker: { image: "busybox" } } };
  const withSession = composeOverride(cfg, "b1", { ports, session: "sess-123" });
  const matches = withSession.match(/harness-session: "sess-123"/g) ?? [];
  assert.equal(matches.length, 3);
  assert.ok(withSession.includes('"worker":\n    labels:\n      harness-session: "sess-123"'));
  const filtered = composeOverride(cfg, "b1", { ports, only: ["postgres"], session: "sess-123" });
  assert.equal((filtered.match(/harness-session:/g) ?? []).length, 1);
  assert.ok(!composeOverride(cfg, "b1", { ports, session: "   " }).includes("harness-session"));
});

test("compose_override_labels_depends_on_services: при only помечает и транзитивные depends_on, чужие не трогает", () => {
  const ports = { "postgres:5432": 50001 };
  const cfg = {
    ...CONFIG,
    services: {
      postgres: { ...CONFIG.services.postgres, depends_on: { init: { condition: "service_completed_successfully" } } },
      init: { image: "busybox", depends_on: ["seed-vol"] },
      "seed-vol": { image: "busybox", container_name: "my-app-seed-vol" },
      redis: CONFIG.services.redis,
    },
  };
  const yml = composeOverride(cfg, "b1", { ports, only: ["postgres"], session: "sess-9" });
  assert.equal((yml.match(/harness-session: "sess-9"/g) ?? []).length, 3);
  assert.ok(yml.includes('"init":\n    labels:\n      harness-session: "sess-9"'));
  assert.ok(yml.includes('container_name: "ui-b1-seed-vol"'));
  assert.ok(!yml.includes('"redis":'));
});

const SESSION_ENV_CASES = [
  ["codex", { PATH: "x", CODEX_THREAD_ID: "codex-42" }, 'harness-session: "codex-42"'],
  ["claude_over_codex", { PATH: "x", HARNESS_SESSION: "claude-7", CODEX_THREAD_ID: "codex-42" }, 'harness-session: "claude-7"'],
  ["blank_harness_falls_back_to_codex", { PATH: "x", HARNESS_SESSION: "   ", CODEX_THREAD_ID: "codex-42" }, 'harness-session: "codex-42"'],
  ["none", { PATH: "x" }, null],
];

for (const [label, envVars, expected] of SESSION_ENV_CASES) {
  test(`up_local_sets_session_label_from_env (${label}): берёт HARNESS_SESSION или CODEX_THREAD_ID, без них метки нет`, async (t) => {
    const { env, deps } = standFixture(t);
    deps.env = envVars;
    await runUp(env.project, { stand: "local", task: "b1" }, deps);
    const yml = fs.readFileSync(path.join(env.project.uiLocal, "b1", "compose.override.yml"), "utf8");
    assert.equal(expected ? yml.includes(expected) : !yml.includes("harness-session"), true);
  });
}
