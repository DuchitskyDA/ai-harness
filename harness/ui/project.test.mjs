// Тесты project.mjs: node --test "harness/ui/*.test.mjs"
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import {
  UiError,
  listProjects,
  loadProject,
  matchProject,
  remoteKey,
  resolveDesignDoc,
  resolveDevelopCredentials,
  resolveProductMap,
  takeProjectFlag,
  validateProject,
} from "./project.mjs";
import { FIXTURE_PROJECTS, makeProjectsDir, makeRepo } from "./testkit.mjs";

const FIXTURE_DIR = path.join(FIXTURE_PROJECTS, "my-app");
const fixtureRaw = () => JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, "project.json"), "utf8"));

/** fn бросает UiError с кодом 2, текст которого подходит под pattern. */
function uiError(fn, pattern) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof UiError, `ожидался UiError, пришло: ${err}`);
    assert.equal(err.code, 2);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

let mainRepo; // remote my-app, с worktree
let otherRepo; // чужой remote
let bareRepo; // без origin, с worktree

before(() => {
  mainRepo = makeRepo({ remote: "https://EXAMPLE.invalid/harness/ui-fixture.git/", worktree: true });
  otherRepo = makeRepo({ remote: "https://example.invalid/someone/other.git" });
  bareRepo = makeRepo({ remote: null, worktree: true });
});
after(() => {
  for (const repo of [mainRepo, otherRepo, bareRepo]) repo?.cleanup();
});

test("validateProject: my-app проходит, умолчания заполнены", () => {
  const p = validateProject(fixtureRaw(), FIXTURE_DIR);
  assert.equal(p.name, "my-app");
  assert.equal(p.frontDir, "app");
  assert.equal(p.base, "/");
  assert.deepEqual(p.theme, { className: "dark", storageKey: null, storageValues: { light: "light", dark: "dark" } });
  assert.equal(p.readySelector, "[data-ui-ready]");
  assert.deepEqual(p.shots.presets, [
    { name: "1440-light", width: 1440, height: 900, theme: "light" },
    { name: "1440-dark", width: 1440, height: 900, theme: "dark" },
    { name: "400-light", width: 400, height: 860, theme: "light" },
  ]);
  assert.deepEqual(p.shots.states, ["empty", "loading", "error"]);
  assert.deepEqual(p.dropVitePlugins, []);
  assert.equal(p.wrapper, null);
  assert.deepEqual(p.css, { entry: "src/index.css", sources: ["src"], extra: null });
  assert.equal(p.designDoc, "DESIGN.md");
  assert.equal(p.projectDir, FIXTURE_DIR);
});

test("validateProject: без frontDir — код 2 и «поле frontDir»", () => {
  const raw = fixtureRaw();
  delete raw.frontDir;
  uiError(() => validateProject(raw, FIXTURE_DIR), /поле frontDir/);
});

test("validateProject: name не равен каталогу — код 2", () => {
  uiError(() => validateProject({ ...fixtureRaw(), name: "other" }, FIXTURE_DIR), /поле name/);
  uiError(() => validateProject({ ...fixtureRaw(), name: "Bad Name" }, FIXTURE_DIR), /поле name/);
});

test("validateProject: неизвестное поле — код 2", () => {
  uiError(() => validateProject({ ...fixtureRaw(), colour: "red" }, FIXTURE_DIR), /поле colour — неизвестное поле/);
  // вложенные опечатки тоже не молчат: иначе theme.storagekey тихо не сработал бы
  uiError(() => validateProject({ ...fixtureRaw(), theme: { storagekey: "x" } }, FIXTURE_DIR), /поле theme\.storagekey/);
});

for (const bad of ["..", "../x", "a/../b", "/abs", "C:\\abs", "C:/abs"]) {
  test(`validateProject: frontDir «${bad}» (с .. или абсолютный) — код 2`, () => {
    uiError(() => validateProject({ ...fixtureRaw(), frontDir: bad }, FIXTURE_DIR), /поле frontDir/);
  });
}

test("validateProject: frontDir apps\\web/ → apps/web, ./apps/web → apps/web, . и пусто → .", () => {
  assert.equal(validateProject({ ...fixtureRaw(), frontDir: "apps\\web/" }, FIXTURE_DIR).frontDir, "apps/web");
  assert.equal(validateProject({ ...fixtureRaw(), frontDir: "./apps/web" }, FIXTURE_DIR).frontDir, "apps/web");
  assert.equal(validateProject({ ...fixtureRaw(), frontDir: "." }, FIXTURE_DIR).frontDir, ".");
  assert.equal(validateProject({ ...fixtureRaw(), frontDir: "" }, FIXTURE_DIR).frontDir, ".");
});

test("validateProject: wrapper на несуществующий файл — код 2, на существующий — проходит", () => {
  const kit = makeProjectsDir({ w: { ...fixtureRaw(), name: "w", wrapper: "wrapper.tsx", css: { extra: "extra.css" } } });
  try {
    const dir = path.join(kit.dir, "w");
    const raw = JSON.parse(fs.readFileSync(path.join(dir, "project.json"), "utf8"));
    uiError(() => validateProject(raw, dir), /поле wrapper/);
    fs.writeFileSync(path.join(dir, "wrapper.tsx"), "export default ({ children }) => children;\n");
    uiError(() => validateProject(raw, dir), /поле css\.extra/);
    fs.writeFileSync(path.join(dir, "extra.css"), "/* extra */\n");
    const p = validateProject(raw, dir);
    assert.equal(p.wrapper, "wrapper.tsx");
    assert.equal(p.css.extra, "extra.css");
    uiError(() => validateProject({ ...raw, wrapper: "../wrapper.tsx" }, dir), /поле wrapper/);
  } finally {
    kit.cleanup();
  }
});

test("validateProject: match, пресеты и состояния проверяются", () => {
  const v = (patch) => () => validateProject({ ...fixtureRaw(), ...patch }, FIXTURE_DIR);
  uiError(v({ match: {} }), /поле match/);
  uiError(v({ match: { remotes: ["  "] } }), /поле match\.remotes\[0\]/);
  uiError(v({ base: "ui/" }), /поле base/);
  uiError(v({ base: "/ui" }), /поле base/);
  assert.equal(v({ base: "/ui/" })().base, "/ui/");
  uiError(v({ shots: { presets: [] } }), /поле shots\.presets/);
  const preset = { name: "a", width: 10, height: 10, theme: "light" };
  uiError(v({ shots: { presets: [preset, preset] } }), /повторяется/);
  uiError(v({ shots: { presets: [{ ...preset, width: 0 }] } }), /shots\.presets\[0\]\.width/);
  uiError(v({ shots: { presets: [{ ...preset, theme: "blue" }] } }), /shots\.presets\[0\]\.theme/);
  uiError(v({ shots: { states: ["ready"] } }), /shots\.states\[0\]/);
  uiError(v({ shots: { states: ["a", "a"] } }), /повторяется/);
  uiError(v({ shots: { states: ["Bad"] } }), /shots\.states\[0\]/);
  uiError(v({ css: { sources: ["../x"] } }), /css\.sources\[0\]/);
});

test("remoteKey: регистр, .git, хвостовой слэш, обратные слэши", () => {
  assert.equal(remoteKey("https://EXAMPLE.invalid/harness/ui-fixture.git/"), "https://example.invalid/harness/ui-fixture");
  assert.equal(remoteKey("  https://x.y/a/b.git  "), "https://x.y/a/b");
  assert.equal(remoteKey("C:\\Repos\\Proj.git\\"), "c:/repos/proj");
  assert.equal(remoteKey("github.com/a/b//"), "github.com/a/b");
  assert.equal(remoteKey("github.com/a/b.git.git"), "github.com/a/b.git");
  assert.equal(remoteKey(""), "");
});

test("matchProject: remote бьёт dirs; длиннее бьёт короче; равенство — по имени; никого — null", () => {
  const proj = (name, remotes, dirs = []) => ({ name, match: { remotes, dirs } });
  const remote = "https://github.com/a/b-ext.git";

  // длиннее бьёт короче, порядок входа не важен
  const b = proj("b", ["github.com/a/b"]);
  const bExt = proj("b-ext", ["github.com/a/b-ext"]);
  assert.equal(matchProject([b, bExt], { remote, repoName: "x" }).name, "b-ext");
  assert.equal(matchProject([bExt, b], { remote, repoName: "x" }).name, "b-ext");

  // remote бьёт dirs, даже если dirs длиннее
  const byDir = proj("aaa", [], ["fixture-repo"]);
  const byRemote = proj("zzz", ["a/b"]);
  assert.equal(matchProject([byDir, byRemote], { remote, repoName: "fixture-repo" }).name, "zzz");

  // равенство — первый по имени
  assert.equal(matchProject([proj("y", ["a/b"]), proj("x", ["a/b"])], { remote, repoName: "q" }).name, "x");
  assert.equal(matchProject([proj("y", [], ["Repo"]), proj("x", [], ["repo"])], { remote: "", repoName: "repo" }).name, "x");

  // только dirs, без учёта регистра; пустой remote не совпадает ни с чем
  assert.equal(matchProject([proj("d", ["a/b"], ["Fixture-Repo"])], { remote: "", repoName: "fixture-repo" }).name, "d");
  assert.equal(matchProject([b, bExt], { remote: "", repoName: "x" }), null);
  assert.equal(matchProject([b], { remote: "https://github.com/other/thing.git", repoName: "x" }), null);
  assert.equal(matchProject([], { remote, repoName: "x" }), null);
});

test("loadProject: временный репо с remote my-app выбирает my-app", () => {
  const p = loadProject({ projectsDir: FIXTURE_PROJECTS, cwd: mainRepo.root });
  assert.equal(p.name, "my-app");
  assert.equal(p.repoRoot, mainRepo.root);
  assert.equal(p.repoName, "fixture-repo");
  assert.equal(p.remote, "https://EXAMPLE.invalid/harness/ui-fixture.git/");
  assert.equal(p.frontRoot, path.join(mainRepo.root, "app"));
  assert.equal(p.uiLocal, path.join(mainRepo.root, "app", ".ui-local"));
  assert.equal(p.designDocPath, path.join(mainRepo.root, "DESIGN.md"));
  assert.equal(p.projectDir, FIXTURE_DIR);
});

test("loadProject: из подкаталога и из worktree — тот же проект, repoName — имя основного репо", () => {
  const fromSub = loadProject({ projectsDir: FIXTURE_PROJECTS, cwd: path.join(mainRepo.root, "app") });
  assert.equal(fromSub.name, "my-app");
  assert.equal(fromSub.repoRoot, mainRepo.root);

  const fromWt = loadProject({ projectsDir: FIXTURE_PROJECTS, cwd: mainRepo.worktree });
  assert.equal(fromWt.name, "my-app");
  assert.equal(fromWt.repoName, "fixture-repo");
  assert.equal(fromWt.repoRoot, mainRepo.worktree);
  assert.equal(fromWt.uiLocal, path.join(mainRepo.worktree, "app", ".ui-local"));
  assert.equal(fromWt.designDocPath, path.join(mainRepo.worktree, "DESIGN.md"));
});

test("loadProject: чужой remote — код 2, в тексте remote и project.json", () => {
  uiError(() => loadProject({ projectsDir: FIXTURE_PROJECTS, cwd: otherRepo.root }), /example\.invalid\/someone\/other\.git[^]*project\.json/);
  assert.throws(() => loadProject({ projectsDir: FIXTURE_PROJECTS, cwd: otherRepo.root }), (err) => {
    assert.ok(err.message.includes(otherRepo.root), "в тексте есть корень репозитория");
    assert.ok(err.message.includes("fixture-repo"), "в тексте есть имя репозитория");
    return true;
  });
  uiError(() => loadProject({ projectsDir: FIXTURE_PROJECTS, cwd: bareRepo.root }), /нет origin/);
});

test("loadProject: без origin — совпадение по dirs из worktree", () => {
  const kit = makeProjectsDir({
    byname: { name: "byname", match: { dirs: ["Fixture-Repo"] }, frontDir: "app" },
    other: { name: "other", match: { dirs: ["something-else"] }, frontDir: "app" },
  });
  try {
    const p = loadProject({ cwd: bareRepo.worktree, projectsDir: kit.dir });
    assert.equal(p.name, "byname");
    assert.equal(p.remote, "");
    assert.equal(p.repoName, "fixture-repo");
    assert.equal(p.repoRoot, bareRepo.worktree);
  } finally {
    kit.cleanup();
  }
});

test("loadProject: --project выбирает явно; неизвестное имя — код 2", () => {
  assert.equal(loadProject({ projectsDir: FIXTURE_PROJECTS, cwd: otherRepo.root, name: "my-app" }).name, "my-app");
  uiError(() => loadProject({ projectsDir: FIXTURE_PROJECTS, cwd: otherRepo.root, name: "nope" }), /Проект «nope» не найден: нет .*project\.json/);
  uiError(() => loadProject({ projectsDir: FIXTURE_PROJECTS, cwd: otherRepo.root, name: "../my-app" }), /не найден/);
});

test("loadProject: вне git — код 2 «Не git-репозиторий»", () => {
  const kit = makeProjectsDir({});
  const saved = process.env.GIT_CEILING_DIRECTORIES;
  // не даём git искать репозиторий выше временного каталога
  process.env.GIT_CEILING_DIRECTORIES = path.dirname(kit.dir);
  try {
    uiError(() => loadProject({ projectsDir: FIXTURE_PROJECTS, cwd: kit.dir }), /Не git-репозиторий/);
    uiError(() => loadProject({ projectsDir: FIXTURE_PROJECTS, cwd: path.join(kit.dir, "нет-такого") }), /Не git-репозиторий/);
  } finally {
    if (saved === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = saved;
    kit.cleanup();
  }
});

test("listProjects: по имени, без project.json пропускаются, BOM срезается, битый файл — код 2 с путём", () => {
  const kit = makeProjectsDir(
    {
      b: "\ufeff" + JSON.stringify({ name: "b", match: { dirs: ["b"] }, frontDir: "." }),
      a: { name: "a", match: { dirs: ["a"] }, frontDir: "x" },
    },
    { "empty/readme.txt": "нет project.json" },
  );
  try {
    assert.deepEqual(listProjects(kit.dir).map((p) => p.name), ["a", "b"]);
    assert.deepEqual(listProjects(path.join(kit.dir, "нет")), []);
    fs.writeFileSync(path.join(kit.dir, "a", "project.json"), "{ не json");
    uiError(() => listProjects(kit.dir), new RegExp(`${path.join(kit.dir, "a", "project.json").replaceAll("\\", "\\\\")}: неверный JSON`));
  } finally {
    kit.cleanup();
  }
});

test("resolveDesignDoc: пусто, относительный, ~/x, абсолютный", () => {
  const root = path.resolve(os.tmpdir(), "some-repo-root");
  assert.equal(resolveDesignDoc("", root), null);
  assert.equal(resolveDesignDoc("DESIGN.md", root), path.join(root, "DESIGN.md"));
  assert.equal(resolveDesignDoc("apps/web/PRODUCT.md", root), path.join(root, "apps", "web", "PRODUCT.md"));
  assert.equal(resolveDesignDoc("~", root), os.homedir());
  assert.equal(resolveDesignDoc("~/x/DESIGN.md", root), path.join(os.homedir(), "x", "DESIGN.md"));
  assert.equal(resolveDesignDoc("~\\x", root), path.join(os.homedir(), "x"));
  const abs = path.resolve(os.tmpdir(), "abs-design.md");
  assert.equal(resolveDesignDoc(abs, root), abs);
});

test("takeProjectFlag: --project x, --project=x, без значения — код 2", () => {
  assert.deepEqual(takeProjectFlag(["a", "--project", "x", "b"]), { name: "x", rest: ["a", "b"] });
  assert.deepEqual(takeProjectFlag(["--project=y", "--states"]), { name: "y", rest: ["--states"] });
  assert.deepEqual(takeProjectFlag(["a/b"]), { name: null, rest: ["a/b"] });
  uiError(() => takeProjectFlag(["--project"]), /--project/);
  uiError(() => takeProjectFlag(["--project", "--states"]), /--project/);
  uiError(() => takeProjectFlag(["--project="]), /--project/);
  uiError(() => takeProjectFlag(["--project", "a", "--project=b"]), /дважды/);
});

// ─── productMap и stands (шов harness-iqoo.1) ───────────────────────────────

const LOCAL_MIN = () => ({
  compose: "./docker\\compose.dev.yml",
  migrate: ["pnpm", "migrate"],
  seed: ["pnpm", "seed"],
  api: { start: ["pnpm", "api"], url: "http://localhost:3000", ready: "http://localhost:3000/health" },
  web: { start: ["pnpm", "web"], url: "http://localhost:5173" },
  login: { url: "http://localhost:5173/login", user: "demo", passwordKey: "DEMO_PASSWORD" },
});
const DEVELOP_MIN = () => ({
  url: "https://dev.example.invalid",
  login: { url: "https://dev.example.invalid/login", credentials: "develop.json" },
});
const withRaw = (patch) => ({ ...fixtureRaw(), ...patch });
const withLocal = (fn) => {
  const local = LOCAL_MIN();
  fn(local);
  return withRaw({ stands: { local } });
};
const withDevelop = (fn) => {
  const develop = DEVELOP_MIN();
  fn(develop);
  return withRaw({ stands: { develop } });
};

test("validateProject: my-app — productMap null, stands пустые", () => {
  const p = validateProject(fixtureRaw(), FIXTURE_DIR);
  assert.equal(p.productMap, null);
  assert.deepEqual(p.stands, { local: null, develop: null });
});

test("productMap: project и repo, resolveProductMap", () => {
  const a = validateProject(withRaw({ productMap: { from: "project", path: "product-map.md" } }), FIXTURE_DIR);
  assert.deepEqual(a.productMap, { from: "project", path: "product-map.md" });
  assert.equal(resolveProductMap(a.productMap, { repoRoot: "/r", projectDir: "/p" }), path.join("/p", "product-map.md"));
  const b = validateProject(withRaw({ productMap: { from: "repo", path: "docs\\map.md" } }), FIXTURE_DIR);
  assert.equal(b.productMap.path, "docs/map.md");
  assert.equal(resolveProductMap(b.productMap, { repoRoot: "/r", projectDir: "/p" }), path.join("/r", "docs/map.md"));
  assert.equal(resolveProductMap(null, { repoRoot: "/r", projectDir: "/p" }), null);
});

test("productMap: неверные from и path — код 2 с именем поля", () => {
  const bad = (productMap) => () => validateProject(withRaw({ productMap }), FIXTURE_DIR);
  uiError(bad({ from: "git", path: "m.md" }), /поле productMap\.from.*нужно repo или project/);
  uiError(bad({ from: "repo", path: "../x.md" }), /поле productMap\.path/);
  uiError(bad({ from: "repo", path: "map.txt" }), /поле productMap\.path.*нужен файл \.md/);
  uiError(bad({ from: "repo" }), /поле productMap\.path/);
  uiError(bad({ path: "m.md" }), /поле productMap\.from/);
});

test("stands.local: умолчания и нормализация compose", () => {
  const { local } = validateProject(withLocal(() => {}), FIXTURE_DIR).stands;
  assert.equal(local.compose, "docker/compose.dev.yml");
  assert.equal(local.envFile, ".env");
  assert.deepEqual(local.seedEnv, {});
  assert.equal(local.readyTimeoutSec, 180);
  assert.deepEqual(local.api.start, ["pnpm", "api"]);
  assert.equal(local.login.roles.default.passwordKey, "DEMO_PASSWORD");
});

test("stands.local.login: прежняя форма — одна роль default", () => {
  const { local } = validateProject(withLocal(() => {}), FIXTURE_DIR).stands;
  assert.deepEqual(local.login, {
    url: "http://localhost:5173/login",
    roles: { default: { user: "demo", passwordKey: "DEMO_PASSWORD", envFile: ".env" } },
    defaultRole: "default",
  });
  // envFile стенда достаётся и роли default
  const own = validateProject(withLocal((l) => (l.envFile = ".env.local")), FIXTURE_DIR).stands.local;
  assert.equal(own.login.roles.default.envFile, ".env.local");
});

test("stands.local.login.roles: порядок, роль по умолчанию, envFile роли", () => {
  const { local } = validateProject(
    withLocal((l) => {
      l.envFile = ".env.local";
      l.login = {
        url: "http://localhost:5173/login",
        roles: {
          buyer: { user: "buyer@demo", passwordKey: "SEED_DEMO_PASSWORD" },
          admin: { user: "admin@demo", passwordKey: "ADMIN_PASSWORD", envFile: ".\\.env" },
        },
      };
    }),
    FIXTURE_DIR,
  ).stands;
  assert.deepEqual(Object.keys(local.login.roles), ["buyer", "admin"]);
  assert.equal(local.login.defaultRole, "buyer");
  assert.deepEqual(local.login.roles.buyer, { user: "buyer@demo", passwordKey: "SEED_DEMO_PASSWORD", envFile: ".env.local" });
  assert.deepEqual(local.login.roles.admin, { user: "admin@demo", passwordKey: "ADMIN_PASSWORD", envFile: ".env" });
});

test("stands.local.login.roles: ошибки — код 2 с именем поля", () => {
  const roles = () => ({ buyer: { user: "buyer@demo", passwordKey: "SEED_DEMO_PASSWORD" } });
  const bad = (fn) => () =>
    validateProject(
      withLocal((l) => {
        l.login = { url: "http://localhost:5173/login", roles: roles() };
        fn(l.login);
      }),
      FIXTURE_DIR,
    );
  uiError(bad((g) => (g.roles = {})), /поле stands\.local\.login\.roles — ожидается непустой/);
  uiError(bad((g) => (g.roles = [])), /поле stands\.local\.login\.roles — ожидается непустой/);
  uiError(bad((g) => (g.roles = { Admin: g.roles.buyer })), /поле stands\.local\.login\.roles\.Admin/);
  uiError(bad((g) => (g.user = "x")), /поле stands\.local\.login — либо user и passwordKey, либо roles/);
  uiError(bad((g) => (g.passwordKey = "X")), /поле stands\.local\.login — либо user и passwordKey, либо roles/);
  uiError(bad((g) => (g.roles.buyer.passwordKey = "pass word")), /roles\.buyer\.passwordKey/);
  uiError(bad((g) => (g.roles.buyer.password = "x")), /roles\.buyer\.password.*неизвестное поле/);
  uiError(bad((g) => (g.roles.buyer.envFile = "../.env")), /roles\.buyer\.envFile/);
  uiError(bad((g) => delete g.roles.buyer.user), /roles\.buyer\.user.*обязательное поле/);
  // без roles и без user — прежнее «обязательное поле» у user
  uiError(bad((g) => delete g.roles), /поле stands\.local\.login\.user.*обязательное поле/);
});

test("stands.local: обязательные поля, argv, таймаут — код 2", () => {
  const bad = (fn) => () => validateProject(withLocal(fn), FIXTURE_DIR);
  uiError(bad((l) => delete l.compose), /поле stands\.local\.compose.*обязательное поле/);
  uiError(bad((l) => (l.migrate = [])), /поле stands\.local\.migrate.*ожидается непустой массив строк/);
  uiError(bad((l) => (l.migrate = "pnpm x")), /поле stands\.local\.migrate.*ожидается непустой массив строк/);
  uiError(bad((l) => (l.readyTimeoutSec = 0)), /поле stands\.local\.readyTimeoutSec/);
  uiError(bad((l) => delete l.api.ready), /поле stands\.local\.api\.ready/);
  uiError(bad((l) => (l.web.url = "localhost:5173")), /поле stands\.local\.web\.url.*нужен адрес http:\/\/ или https:\/\//);
});

test("stands.local: секрет в seedEnv, passwordKey — код 2", () => {
  const bad = (fn) => () => validateProject(withLocal(fn), FIXTURE_DIR);
  uiError(bad((l) => (l.seedEnv = { SEED_DEMO_PASSWORD: "x" })), /поле stands\.local\.seedEnv\.SEED_DEMO_PASSWORD.*похоже на секрет/);
  uiError(bad((l) => (l.seedEnv = { API_TOKEN: "x" })), /поле stands\.local\.seedEnv\.API_TOKEN/);
  uiError(bad((l) => (l.login.passwordKey = "pass word")), /поле stands\.local\.login\.passwordKey/);
  const ok = validateProject(withLocal((l) => (l.seedEnv = { SEED_DEMO: "1" })), FIXTURE_DIR);
  assert.deepEqual(ok.stands.local.seedEnv, { SEED_DEMO: "1" });
});

// harness-wda3: миграция my-app кладёт админу хеш чужого пароля, сид его не перезаписывает — стенд сбрасывает хеш SQL до сида
test("stands.local.beforeSeedSql: по умолчанию пусто, SQL-строки принимаются, неверный вид — код 2", () => {
  assert.deepEqual(validateProject(withLocal(() => {}), FIXTURE_DIR).stands.local.beforeSeedSql, []);
  const sql = `UPDATE users SET "passwordHash" = NULL WHERE id = 42`;
  const ok = validateProject(withLocal((l) => (l.beforeSeedSql = [sql])), FIXTURE_DIR);
  assert.deepEqual(ok.stands.local.beforeSeedSql, [sql]);
  const bad = (fn) => () => validateProject(withLocal(fn), FIXTURE_DIR);
  uiError(bad((l) => (l.beforeSeedSql = [])), /поле stands\.local\.beforeSeedSql.*ожидается непустой массив строк/);
  uiError(bad((l) => (l.beforeSeedSql = sql)), /поле stands\.local\.beforeSeedSql.*ожидается непустой массив строк/);
  uiError(bad((l) => (l.beforeSeedSql = [sql, " "])), /поле stands\.local\.beforeSeedSql.*ожидается непустой массив строк/);
});

test("stands.develop: адрес и файл учётки (относительный, ~, абсолютный) — код 2 на неверном", () => {
  const bad = (fn) => () => validateProject(withDevelop(fn), FIXTURE_DIR);
  uiError(bad((d) => (d.url = "dev.example.invalid")), /поле stands\.develop\.url.*нужен адрес http:\/\/ или https:\/\//);
  uiError(bad((d) => (d.login.credentials = "../x.json")), /поле stands\.develop\.login\.credentials/);
  uiError(bad((d) => (d.login.credentials = "~/a/../x.json")), /поле stands\.develop\.login\.credentials/);
  uiError(bad((d) => (d.login.credentials = "creds.txt")), /поле stands\.develop\.login\.credentials.*нужен файл \.json/);
  const p = validateProject(withDevelop((d) => (d.login.credentials = "sub\\develop.json")), FIXTURE_DIR);
  assert.deepEqual(p.stands.develop.login, {
    url: "https://dev.example.invalid/login",
    roles: { default: { credentials: "sub/develop.json" } },
    defaultRole: "default",
  });
});

for (const ok of ["develop.json", "sub\\develop.json", "~/.config/harness/demo/develop.json", "/etc/demo/develop.json", "C:/x/develop.json"]) {
  test(`stands.develop: файл учётки «${ok}» проходит`, () => {
    validateProject(withDevelop((d) => (d.login.credentials = ok)), FIXTURE_DIR);
  });
}

const withRoles = (roles) => withDevelop((d) => (d.login = { url: d.login.url, roles }));

test("stands.develop.login.roles: роли, setup, порядок и роль по умолчанию", () => {
  const roles = {
    admin: { credentials: "sub\\develop.json" },
    buyer: { credentials: "/abs/buyer.json", setup: "как" },
  };
  const { login } = validateProject(withRoles(roles), FIXTURE_DIR).stands.develop;
  assert.deepEqual(login, {
    url: "https://dev.example.invalid/login",
    roles: { admin: { credentials: "sub/develop.json" }, buyer: { credentials: "/abs/buyer.json", setup: "как" } },
    defaultRole: "admin",
  });
  assert.equal(Object.hasOwn(login.roles.admin, "setup"), false);
});

test("stands.develop.login.roles: ошибки формы roles — код 2 с полным путём поля", () => {
  const login = "поле stands\\.develop\\.login";
  uiError(() => validateProject(withDevelop((d) => (d.login.roles = { admin: { credentials: "develop.json" } })), FIXTURE_DIR), new RegExp(`${login} — либо credentials, либо roles`));
  uiError(() => validateProject(withRoles({}), FIXTURE_DIR), new RegExp(`${login}\\.roles — ожидается непустой объект \\{роль: \\{credentials\\}\\}`));
  uiError(() => validateProject(withRoles("buyer"), FIXTURE_DIR), new RegExp(`${login}\\.roles — ожидается непустой объект`));
  uiError(() => validateProject(withRoles({ Admin: { credentials: "develop.json" } }), FIXTURE_DIR), new RegExp(`${login}\\.roles\\.Admin — имя роли не подходит под /\\^\\[a-z\\]`));
});

test("stands.develop.login.roles: ошибки роли — путь, лишний ключ, пустой setup, нет credentials", () => {
  const login = "поле stands\\.develop\\.login\\.roles\\.buyer";
  const bad = (role) => () => validateProject(withRoles({ buyer: role }), FIXTURE_DIR);
  uiError(bad({ credentials: "../x.json" }), new RegExp(`${login}\\.credentials — путь «\\.\\./x\\.json» не должен содержать \\.\\.`));
  uiError(bad({ credentials: "b.json", user: "u" }), new RegExp(`${login}\\.user — неизвестное поле`));
  uiError(bad({ credentials: "b.json", setup: "" }), new RegExp(`${login}\\.setup — ожидается непустая строка`));
  uiError(bad({ setup: "как" }), new RegExp(`${login}\\.credentials — обязательное поле`));
});

test("stands.develop.writes: по умолчанию false, true по решению владельца, не boolean — код 2", () => {
  assert.equal(validateProject(withDevelop(() => {}), FIXTURE_DIR).stands.develop.writes, false);
  assert.equal(validateProject(withDevelop((d) => (d.writes = true)), FIXTURE_DIR).stands.develop.writes, true);
  uiError(() => validateProject(withDevelop((d) => (d.writes = "yes")), FIXTURE_DIR), /поле stands\.develop\.writes.*true или false/);
});

test("resolveDevelopCredentials: от projects/<имя>/, от ~, абсолютный", () => {
  assert.equal(resolveDevelopCredentials("develop.json", "/p/demo"), path.join("/p/demo", "develop.json"));
  assert.equal(resolveDevelopCredentials("~/.config/x/develop.json", "/p/demo"), path.join(os.homedir(), ".config/x/develop.json"));
  assert.equal(resolveDevelopCredentials("/abs/develop.json", "/p/demo"), path.resolve("/abs/develop.json"));
});

test("stands: неизвестный стенд и поле — код 2 с полным именем", () => {
  uiError(() => validateProject(withRaw({ stands: { staging: {} } }), FIXTURE_DIR), /поле stands\.staging.*неизвестное поле/);
  uiError(() => validateProject(withLocal((l) => (l.extra = 1)), FIXTURE_DIR), /поле stands\.local\.extra.*неизвестное поле/);
  uiError(() => validateProject(withLocal((l) => (l.api.x = 1)), FIXTURE_DIR), /поле stands\.local\.api\.x.*неизвестное поле/);
});

/** Все ключи объектов на любой глубине, в порядке обхода. */
const RUN = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "fixtures", "run.json"), "utf8"));
const RUN_STATUSES = ["passed", "failed", "skipped"];

test("fixtures/run.json держит схему run.json", () => {
  const run = RUN;
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
  assert.equal(run.version, 1);
  assert.equal(typeof run.bead, "string");
  assert.equal(typeof run.project, "string");
  assert.ok(["local", "develop"].includes(run.stand));
  assert.ok(["slice", "tour"].includes(run.kind));
  assert.match(run.startedAt, iso);
  assert.match(run.finishedAt, iso);
  assert.ok(run.summary.length >= 5 && run.summary.length <= 10);
  assert.ok(run.summary.every((l) => typeof l === "string" && l.trim() !== ""));
  assert.ok(run.scenarios.length > 0);
});

RUN.scenarios.forEach((sc, i) => {
  test(`fixtures/run.json: сценарий ${i + 1} — статус, note и статус по шагам`, () => {
    assert.ok(RUN_STATUSES.includes(sc.status));
    if (sc.status !== "passed") assert.ok(sc.note, "note обязателен при failed и skipped");
    assert.ok(sc.steps.length > 0);
    const expected = sc.steps.some((s) => s.status === "failed") ? "failed" : sc.steps.every((s) => s.status === "passed") ? "passed" : "skipped";
    assert.equal(sc.status, expected);
  });
  sc.steps.forEach((st, k) => {
    test(`fixtures/run.json: сценарий ${i + 1}, шаг ${k + 1} — kind, status и shot`, () => {
      assert.ok(["given", "when", "then"].includes(st.kind));
      assert.ok(RUN_STATUSES.includes(st.status));
      assert.ok(st.shot === null || /^shots\/\d{2}-\d{2}-[a-z0-9][a-z0-9-]*\.png$/.test(st.shot));
    });
  });
});

const MAP_TEXT = fs.readFileSync(path.join(import.meta.dirname, "fixtures", "product-map.md"), "utf8").replace(/\r\n/g, "\n");
const MAP_FEATURES = MAP_TEXT.split(/^## Фича: /m).slice(1);

test("fixtures/product-map.md держит грамматику карты", () => {
  const text = MAP_TEXT;
  const lines = text.split("\n").filter((l) => l.trim() !== "" && !l.startsWith("> "));
  assert.match(lines[0], /^# Карта продукта: \S/);
  const features = MAP_FEATURES;
  assert.equal(features.length, 3);
  assert.deepEqual(features.map((f) => /^Статус: (.+)$/m.exec(f)?.[1]), ["проверено", "не проверено", "сломано"]);
  assert.ok(!/пароль/i.test(text), "ввода пароля руками в сценариях нет");
});

MAP_FEATURES.forEach((f, i) => {
  const scenarios = f.split(/^### Сценарий: /m).slice(1);
  test(`fixtures/product-map.md: фича ${i + 1} — Стенд, Проверено, Код и сценарии`, () => {
    assert.match(f, /^Стенд: (local|develop|—)$/m);
    assert.match(f, /^Проверено: (\d{4}-\d{2}-\d{2}|—)$/m);
    assert.match(f, /^Код:\n(- \S+\n)+/m);
    assert.ok(scenarios.length >= 1);
  });
  scenarios.forEach((sc, k) => {
    test(`fixtures/product-map.md: фича ${i + 1}, сценарий ${k + 1} — Дано, Когда, Тогда`, () => {
      assert.match(sc, /\n- Дано: .+\n- Когда: .+\n- Тогда: .+/);
    });
  });
});
