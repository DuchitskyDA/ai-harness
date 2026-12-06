// Тесты входа на стенд develop под любой ролью (harness-lj61): up --role, stand role, stand account.
// Браузер — фейк из testkit.mjs, учётки лежат только во временном каталоге; сети и процессов нет.
import { IPV4_LOOPBACK } from "./common.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { loadProject } from "./project.mjs";
import * as stand from "./stand.mjs";
import { fakePlaywright, makeProjectsDir, makeRepo } from "./testkit.mjs";

const ADMIN_PW = "Adm1n-dev-pass-3";
const BUYER_PW = "Buy3r-dev-pass-8";
const BASIC_PW = "B@sic:pass/1";
const OWN_BASIC_PW = "Own-pass-1";
const SETUP = "как";
const FORMAT = 'формат {"user","password"}, необязательно "basic"';

/** develop с ролями admin (develop.json в каталоге проекта) и buyer (абсолютный путь во временном каталоге). */
function setup(t, { withSetup = true, adminBasic = false, buyerFile = true } = {}) {
  const repo = makeRepo();
  t.after(repo.cleanup);
  const buyerCreds = path.join(repo.base, "accounts", "buyer.json");
  const buyer = withSetup ? { credentials: buyerCreds, setup: SETUP } : { credentials: buyerCreds };
  const admin = { user: "dev", password: ADMIN_PW, ...(adminBasic ? { basic: { user: "gate", password: BASIC_PW } } : {}) };
  const develop = {
    url: "https://dev.example.test",
    login: { url: "https://dev.example.test/login", roles: { admin: { credentials: "develop.json" }, buyer } },
  };
  const projects = makeProjectsDir(
    {
      demo: { name: "demo", match: { dirs: ["fixture-repo"] }, frontDir: "app", stands: { develop } },
      nodev: { name: "nodev", match: { dirs: ["fixture-repo"] }, frontDir: "app" },
    },
    { "demo/develop.json": JSON.stringify(admin) },
  );
  t.after(projects.cleanup);
  if (buyerFile) writeAccount(buyerCreds, { user: "b@x", password: BUYER_PW });
  const load = (name) => loadProject({ cwd: repo.root, name, projectsDir: projects.dir });
  const project = load("demo");
  return {
    repo,
    project,
    noDevelop: load("nodev"),
    buyerCreds,
    adminCreds: path.join(projects.dir, "demo", "develop.json"),
    home: path.join(repo.base, "home"),
    standFile: path.join(project.uiLocal, "b1", "stand.json"),
    shared: path.join(repo.base, "home", ".config", "harness", "demo", "browser-state.json"),
  };
}

function writeAccount(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const sidOf = (state) => state.cookies.filter((c) => c.name === "sid").map((c) => c.value);

function developFixture(t, options) {
  const env = setup(t, options);
  const { pw, log } = fakePlaywright();
  const out = [];
  const warns = [];
  const deps = { home: env.home, loadPlaywright: async () => pw, write: (text) => out.push(text), warn: (text) => warns.push(text) };
  return {
    env, log, out, lines: () => out.join("").trim().split("\n"), everything: () => [...out, ...warns].join("\n"),
    up: (role) => stand.runUp(env.project, { stand: "develop", task: "b1", role }, deps),
    switchTo: (role) => stand.runRole(env.project, { task: "b1", role }, deps),
    account: (role = "buyer", user = "b@x", project = env.project) => stand.runAccount(project, { role, user }, deps),
  };
}

/** Отказ вызова -> [код, текст] (без USAGE); null, если отказа не было. */
async function refusal(fn) {
  try {
    await fn();
  } catch (err) {
    return [err.code, err.message.split("\n\n")[0]];
  }
  return null;
}

const noFileText = (file, role) =>
  `нет файла учётки develop: ${file} (роль ${role}); ${FORMAT}; заведи учётку на стенде и запиши файл: stand account --role ${role} --user <логин>`;
const privateMode = (file) => process.platform === "win32" || (fs.statSync(file).mode & 0o777) === 0o600;

test("up_develop_role: --role buyer входит логином buyer, роль и сессии — в stand.json и browser-state", async (t) => {
  const { env, log, lines, everything, up } = developFixture(t);
  const code = await up("buyer");
  const state = readJson(env.standFile);
  assert.deepEqual([code, log.fills.map((f) => f[1])], [0, ["b@x", BUYER_PW]]);
  assert.deepEqual([state.role, state.roles], ["buyer", { buyer: path.join(env.project.uiLocal, "b1", "auth", "buyer.json") }]);
  assert.deepEqual(sidOf(readJson(env.shared)), ["b@x"]);
  assert.deepEqual(lines(), [`stand: ${env.standFile}`, "roles: admin, buyer (сейчас buyer)", "browse: https://dev.example.test"]);
  const text = [everything(), fs.readFileSync(env.standFile, "utf8")].join("\n");
  assert.ok(!text.includes(BUYER_PW) && !text.includes(ADMIN_PW), "пароль виден");
});

test("up_develop_default_role: без --role вход ролью по умолчанию, копия сессии в auth/develop.json", async (t) => {
  const { env, log, lines, up } = developFixture(t);
  assert.equal(await up(), 0);
  const state = readJson(env.standFile);
  assert.equal(log.fills[0][1], "dev");
  assert.deepEqual([state.role, Object.keys(state.roles)], ["admin", ["admin"]]);
  assert.equal(lines()[1], "roles: admin, buyer (сейчас admin)");
  assert.deepEqual(readJson(path.join(env.project.uiLocal, "auth", "develop.json")).cookies, readJson(state.roles.admin).cookies);
});

test("up_develop_role_unknown: роли нет у develop — код 2 и перечень ролей, браузер не запускался, stand.json нет", async (t) => {
  const { env, log, up } = developFixture(t);
  const result = await refusal(() => up("nobody"));
  assert.deepEqual(result, [2, "роль «nobody» не настроена у develop; есть: admin, buyer"]);
  assert.deepEqual([log.launches, fs.existsSync(env.standFile)], [0, false]);
});

for (const withSetup of [true, false]) {
  test(`up develop: учётки роли нет, подсказка настроена = ${withSetup}`, async (t) => {
    const { env, up, log } = developFixture(t, { buyerFile: false, withSetup });
    const text = noFileText(env.buyerCreds, "buyer");
    assert.deepEqual(await refusal(() => up("buyer")), [1, withSetup ? `${text}\nкак выдать роль на стенде: ${SETUP}` : text]);
    assert.deepEqual([log.launches, fs.existsSync(env.standFile)], [0, false]);
  });
}

test("role_develop_signs_in: stand role входит заново, сессия admin уходит из browser-state, чужой origin цел", async (t) => {
  const { env, log, lines, up, switchTo } = developFixture(t);
  fs.mkdirSync(path.dirname(env.shared), { recursive: true });
  fs.writeFileSync(env.shared, JSON.stringify({ cookies: [], origins: [{ origin: `http://${IPV4_LOOPBACK}:5173`, localStorage: [] }] }));
  await up();
  assert.equal(await switchTo("buyer"), 0);
  const state = readJson(env.standFile);
  assert.deepEqual(log.fills.map((f) => f[1]), ["dev", ADMIN_PW, "b@x", BUYER_PW]);
  assert.deepEqual([state.role, Object.keys(state.roles)], ["buyer", ["admin", "buyer"]]);
  assert.deepEqual([sidOf(readJson(env.shared)), readJson(env.shared).origins.map((o) => o.origin)], [["b@x"], [`http://${IPV4_LOOPBACK}:5173`]]);
  assert.deepEqual(lines().slice(-2), ["role: buyer", "browse: https://dev.example.test"]);
});

test("role_develop_browse_basic: browse у stand role — с Basic учётки новой роли", async (t) => {
  const { env, lines, up, switchTo } = developFixture(t, { adminBasic: true });
  writeAccount(env.buyerCreds, { user: "b@x", password: BUYER_PW, basic: { user: "own", password: OWN_BASIC_PW } });
  await up();
  await switchTo("buyer");
  assert.equal(lines().at(-1), `browse: https://own:${OWN_BASIC_PW}@dev.example.test/`);
});

test("role_develop_no_file: у роли нет файла учётки — код 1 и текст отказа, роль в stand.json прежняя", async (t) => {
  const { env, up, switchTo } = developFixture(t, { buyerFile: false });
  await up();
  const result = await refusal(() => switchTo("buyer"));
  assert.deepEqual(result, [1, `${noFileText(env.buyerCreds, "buyer")}\nкак выдать роль на стенде: ${SETUP}`]);
  assert.equal(readJson(env.standFile).role, "admin");
});

test("account_writes_file: файл роли {user,password}, пароль случайный и печатается один раз, права 0600, повтор перезаписывает", async (t) => {
  const { env, out, account } = developFixture(t, { buyerFile: false });
  const first = await account();
  const written = readJson(env.buyerCreds);
  const printed = out.join("").trim().split("\n");
  assert.deepEqual([first, printed], [0, [`account: buyer -> ${env.buyerCreds}`, `password: ${written.password}`]]);
  assert.deepEqual([Object.keys(written), written.user], [["user", "password"], "b@x"]);
  assert.match(written.password, /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[A-Za-z0-9_-]{24}$/);
  assert.ok(privateMode(env.buyerCreds), "права файла учётки не 0600");
  await account();
  assert.notEqual(readJson(env.buyerCreds).password, written.password);
});

test("account_refuses: роль со своим файлом оснастки, неизвестная роль, проект без develop — код 2, файлы цел", async (t) => {
  const { env, account } = developFixture(t);
  const before = fs.readFileSync(env.adminCreds);
  const admin = await refusal(() => account("admin", "a@x"));
  const unknown = await refusal(() => account("nobody", "a@x"));
  const bare = await refusal(() => account("buyer", "a@x", env.noDevelop));
  assert.deepEqual(admin, [2, "учётка роли admin — файл оснастки develop.json; stand account пишет только файл с путём от ~ или абсолютным"]);
  assert.deepEqual(unknown, [2, "роль «nobody» не настроена у develop; есть: admin, buyer"]);
  assert.deepEqual(bare, [2, "Стенд develop не настроен в project.json проекта nodev"]);
  assert.deepEqual(fs.readFileSync(env.adminCreds), before);
});

test("account_keeps_basic: Basic берётся у роли по умолчанию, а у файла роли — свой; пароль Basic не печатается", async (t) => {
  const { env, everything, account } = developFixture(t, { adminBasic: true, buyerFile: false });
  await account();
  const copied = readJson(env.buyerCreds);
  writeAccount(env.buyerCreds, { ...copied, basic: { user: "own", password: OWN_BASIC_PW } });
  await account();
  const rewritten = readJson(env.buyerCreds);
  assert.deepEqual(copied.basic, { user: "gate", password: BASIC_PW });
  assert.deepEqual(rewritten.basic, { user: "own", password: OWN_BASIC_PW });
  assert.notEqual(rewritten.password, copied.password);
  assert.ok(!everything().includes(BASIC_PW) && !everything().includes(OWN_BASIC_PW), "пароль Basic виден");
});

test("account_broken_default_file: файл роли по умолчанию битый — учётка пишется без basic и без ошибки", async (t) => {
  const { env, account } = developFixture(t, { buyerFile: false });
  fs.writeFileSync(env.adminCreds, "{broken");
  assert.equal(await account(), 0);
  assert.deepEqual(Object.keys(readJson(env.buyerCreds)), ["user", "password"]);
});

/** Разбор аргументов -> объект или [код, первая строка отказа]. */
const parsed = (argv) => {
  try {
    return stand.parseArgs(argv);
  } catch (err) {
    return [err.code, err.message.split("\n")[0]];
  }
};

test("parse_args_develop_role_account: --role у up только с develop, действие account с --role и --user", () => {
  const up = ["up", "--task", "b1", "--role", "buyer"];
  assert.deepEqual(parsed([...up, "--stand", "develop"]), { action: "up", stand: "develop", task: "b1", role: "buyer" });
  assert.deepEqual(parsed([...up, "--stand", "local"]), [2, "--role у up — только со --stand develop; у local роль переключает stand role."]);
  assert.deepEqual(parsed(["account", "--role", "buyer", "--user", "b@x"]), { action: "account", stand: null, task: null, role: "buyer", user: "b@x" });
  assert.deepEqual(parsed(["account", "--role", "buyer"]), [2, "Нет --user."]);
  assert.deepEqual(parsed(["account", "--role", "buyer", "--user", "b@x", "--task", "b1"]), [2, "Неизвестный флаг «--task»."]);
});
