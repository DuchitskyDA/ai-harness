// Тесты serve.mjs: node --test "harness/ui/*.test.mjs"
// Фейковый vite — строка ниже: пишется во временный <фронт>/node_modules/vite, в репо фикстур нет.
// Живой тест (UI_LIVE_VITE_FROM=<каталог фронта с настоящим vite>) поднимает vite проекта на временном фронте.
import { IPV4_LOOPBACK } from "./common.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import vm from "node:vm";

import { uiLocalPaths } from "./layout.mjs";
import { UiError, loadProject } from "./project.mjs";
import * as serve from "./serve.mjs";
import { git, makeProjectsDir, makeRepo } from "./testkit.mjs";

const {
  buildViteConfig,
  cli,
  dropPlugins,
  pageRewrite,
  pagesPlugin,
  renderEntry,
  renderIndexHtml,
  renderLocalCss,
  renderState,
  resolveVite,
  startServer,
  startServerWith,
  writeServiceFiles,
} = serve;

// --- фейковый vite ---

const FAKE_VITE = String.raw`
import http from "node:http";
const state = () => (globalThis.__uiFakeVite ??= { loads: [], created: [], closed: 0, config: null });
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export async function loadConfigFromFile(env, configFile, root, logLevel) {
  const s = state();
  s.loads.push({ env, configFile, root, logLevel });
  return s.config ? { path: root + "/vite.config.mjs", config: await s.config(env), dependencies: [] } : null;
}
export function mergeConfig(defaults, overrides) {
  const out = { ...defaults };
  for (const [key, value] of Object.entries(overrides)) {
    const current = out[key];
    if (Array.isArray(current) && Array.isArray(value)) out[key] = [...current, ...value];
    else if (isObj(current) && isObj(value)) out[key] = mergeConfig(current, value);
    else out[key] = value;
  }
  return out;
}
export function searchForWorkspaceRoot(dir) {
  return dir;
}
export async function createServer(config) {
  const s = state();
  s.created.push(config);
  const middlewares = [];
  const httpServer = http.createServer((req, res) => {
    let i = 0;
    const next = () => {
      const middleware = middlewares[i++];
      if (middleware) return middleware(req, res, next);
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html>" + req.url);
    };
    next();
  });
  const server = {
    middlewares: { use: (fn) => middlewares.push(fn) },
    async listen() {
      for (const plugin of config.plugins ?? []) await plugin.configureServer?.(server);
      await new Promise((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(config.server.port, config.server.host, resolve);
      });
      return server;
    },
    async close() {
      s.closed += 1;
      httpServer.closeAllConnections();
      await new Promise((resolve) => httpServer.close(() => resolve()));
    },
  };
  return server;
}
`;

const STD_EXPORTS = { ".": { import: "./dist/node/index.js", require: "./index.cjs" }, "./package.json": "./package.json" };

/** Кладёт фейковый vite в <dir>/node_modules/vite -> путь его ESM-входа. Файла index.cjs нет никогда. */
function installFakeVite(dir, { exports: exp = STD_EXPORTS, version = "0.0.0-fake", source = FAKE_VITE } = {}) {
  const root = path.join(dir, "node_modules", "vite");
  fs.mkdirSync(path.join(root, "dist", "node"), { recursive: true });
  const pkg = { name: "vite", version, type: "module" };
  if (exp !== null) pkg.exports = exp;
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify(pkg));
  const entry = path.join(root, "dist", "node", "index.js");
  fs.writeFileSync(entry, source);
  return fs.realpathSync.native(entry);
}

const freshFake = (config = null) => (globalThis.__uiFakeVite = { loads: [], created: [], closed: 0, config });

// --- общие помощники ---

async function withTmp(fn) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ui-serve-")));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Репозиторий + каталог настроек + проект "ui"; vite: "front" | "root" | false. */
function fixture({ raw = {}, files = {}, frontDir = "app", vite = "front" } = {}) {
  const repo = makeRepo({ frontDir });
  let kit;
  try {
    kit = makeProjectsDir(
      { ui: { name: "ui", match: { remotes: ["example.invalid/harness/ui-fixture"] }, frontDir, ...raw } },
      files,
    );
    const project = loadProject({ cwd: repo.root, name: "ui", projectsDir: kit.dir });
    if (vite === "front") installFakeVite(project.frontRoot);
    if (vite === "root") installFakeVite(repo.root);
    return {
      repo,
      kit,
      project,
      cleanup: () => {
        kit.cleanup();
        repo.cleanup();
      },
    };
  } catch (err) {
    kit?.cleanup();
    repo.cleanup();
    throw err;
  }
}

const rel = (base, file) => path.relative(base, file).split(path.sep).join("/");
const uiError = (code, pattern) => (err) => err instanceof UiError && err.code === code && (pattern ? pattern.test(err.message) : true);
const abortSignal = () => AbortSignal.timeout(30000);

async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, IPV4_LOOPBACK, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitFor(fn, what, ms = 15000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`не дождались: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Сорт списка файлов и каталогов под root; skip(full) -> true пропускает запись целиком. */
function snapshot(root, skip = () => false) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (skip(full)) continue;
      if (entry.isDirectory()) {
        out.push(`${rel(root, full)}/`);
        walk(full);
      } else {
        const st = fs.statSync(full);
        out.push(`${rel(root, full)}|${st.size}|${st.mtimeMs}`);
      }
    }
  };
  walk(root);
  return out.sort();
}

// --- 1. resolveVite ---

const VITE_EXPORTS = {
  "import + require (index.cjs нет)": STD_EXPORTS,
  "без ./package.json в exports": { ".": { import: "./dist/node/index.js", require: "./index.cjs" } },
  "строка": { ".": "./dist/node/index.js", "./package.json": "./package.json" },
  "import.default": { ".": { import: { default: "./dist/node/index.js" }, require: "./index.cjs" }, "./package.json": "./package.json" },
  "default": { ".": { default: "./dist/node/index.js" }, "./package.json": "./package.json" },
  "без exports": null,
};

for (const [label, exp] of Object.entries(VITE_EXPORTS)) {
  test(`resolveVite: exports['.'] «${label}» — .import вместо require, версия и функции`, async () => {
    await withTmp(async (dir) => {
      const expected = installFakeVite(dir, { exports: exp, version: "9.9.9-fake" });
      const found = await resolveVite(dir);
      assert.equal(found.file, expected);
      assert.equal(found.version, "9.9.9-fake");
      const fns = ["loadConfigFromFile", "mergeConfig", "createServer"];
      assert.deepEqual(fns.map((fn) => typeof found.vite[fn]), ["function", "function", "function"]);
    });
  });
}

test("resolveVite: vite в корне репо при frontDir apps/web находится поиском вверх", async () => {
  const f = fixture({ frontDir: "apps/web", vite: "root" });
  try {
    const found = await resolveVite(f.project.frontRoot);
    assert.equal(path.dirname(path.dirname(path.dirname(path.dirname(path.dirname(found.file))))), f.repo.root);
    assert.equal(typeof found.vite.createServer, "function");
  } finally {
    f.cleanup();
  }
});

test("resolveVite: нет vite или нет трёх функций — UiError 2 с каталогом", async () => {
  await withTmp(async (dir) => {
    await assert.rejects(() => resolveVite(dir), (err) => {
      assert.ok(uiError(2, /^vite не найден от /)(err), err.message);
      assert.ok(err.message.includes(dir), err.message);
      assert.match(err.message, /npm ci/);
      return true;
    });
  });
  await withTmp(async (dir) => {
    installFakeVite(dir, { source: "export const createServer = 1;\n" });
    await assert.rejects(() => resolveVite(dir), (err) => uiError(2, /vite не найден от .*\n.*loadConfigFromFile/)(err));
  });
});

// --- 2. dropPlugins ---

test("dropPlugins: сплющивание, промисы, falsy, префиксы, порядок, плагин без name остаётся", async () => {
  const a = { name: "a" };
  const d = { name: "d" };
  const gen = { name: "tanstack-router:generator" };
  const split = { name: "tanstack-router:code-splitter" };
  const list = () => [a, [gen, [split]], Promise.resolve(d), false, null];

  const dropped = await dropPlugins(list(), ["tanstack-router"]);
  assert.equal(dropped.length, 2);
  assert.equal(dropped[0], a);
  assert.equal(dropped[1], d);

  // пустой список префиксов — только сплющивание, порядок сохранён
  const flat = await dropPlugins(list(), []);
  assert.deepEqual(flat.map((p) => p.name), ["a", "tanstack-router:generator", "tanstack-router:code-splitter", "d"]);

  const anon = {};
  const mixed = await dropPlugins([anon, { name: "my-tanstack-router" }, [{ name: "x-1" }, { name: "y" }], Promise.resolve([{ name: "x-2" }])], ["x-", "zzz"]);
  assert.deepEqual(mixed.map((p) => p.name), [undefined, "my-tanstack-router", "y"]);
  assert.equal(mixed[0], anon);

  assert.deepEqual(await dropPlugins(undefined, ["a"]), []);
  assert.deepEqual(await dropPlugins([], ["a"]), []);
});

// --- 3. buildViteConfig ---

test("buildViteConfig: override, без test/build, proxy проекта, allow, плагины и pages в конце", async () => {
  const f = fixture({ raw: { base: "/ui/", dropVitePlugins: ["tanstack-router"] } });
  try {
    const { vite } = await resolveVite(f.project.frontRoot);
    const keep = { name: "ui-keep" };
    const loaded = {
      path: "x",
      config: {
        base: "/static/",
        publicDir: "static",
        envDir: "env",
        test: { environment: "jsdom" },
        build: { outDir: "../dist" },
        resolve: { alias: { "@": "/src" } },
        server: { host: "dev.example.invalid", port: 5173, open: true, proxy: { "/api": `http://${IPV4_LOOPBACK}:9` }, fs: { allow: ["/extra"] } },
        plugins: [keep, [{ name: "tanstack-router:generator" }, [{ name: "tanstack-router:code-splitter" }]], Promise.resolve({ name: "ui-async" }), false, null],
      },
    };
    const cfg = await buildViteConfig(vite, f.project, { loaded, port: 4321, host: IPV4_LOOPBACK });
    const front = f.project.frontRoot;

    assert.equal(cfg.configFile, false);
    assert.equal(cfg.root, f.project.uiLocal);
    assert.equal(cfg.base, "/ui/");
    assert.equal(cfg.appType, "spa");
    assert.equal(cfg.cacheDir, uiLocalPaths(f.project).viteCache);
    assert.equal(cfg.publicDir, path.resolve(front, "static"));
    assert.equal(cfg.envDir, path.resolve(front, "env"));
    assert.equal(cfg.clearScreen, false);
    assert.equal(cfg.logLevel, "warn");
    assert.equal(cfg.server.host, IPV4_LOOPBACK);
    assert.equal(cfg.server.port, 4321);
    assert.equal(cfg.server.strictPort, true);
    assert.equal(cfg.server.open, false);
    assert.deepEqual(cfg.server.proxy, { "/api": `http://${IPV4_LOOPBACK}:9` });
    assert.ok(!("test" in cfg), "test выкинут");
    assert.ok(!("build" in cfg), "build выкинут");
    assert.deepEqual(cfg.resolve, { alias: { "@": "/src" } });

    const allow = cfg.server.fs.allow;
    assert.ok(allow.includes(front), "frontRoot разрешён");
    assert.ok(allow.includes(f.project.repoRoot), "repoRoot разрешён");
    assert.ok(allow.includes("/extra"), "allow проекта сохранён");
    assert.equal(allow.filter((dir) => dir === front).length, 1, "frontRoot один раз: searchForWorkspaceRoot дал тот же путь");

    assert.deepEqual(cfg.plugins.map((p) => p.name), ["ui-keep", "ui-async", "harness-ui:pages"]);
    assert.equal(cfg.plugins[0], keep);
  } finally {
    f.cleanup();
  }
});

test("buildViteConfig: нет конфига проекта, publicDir/envDir по умолчанию и false", async () => {
  const f = fixture();
  try {
    const { vite } = await resolveVite(f.project.frontRoot);
    const bare = await buildViteConfig(vite, f.project, { loaded: null, port: 1, host: IPV4_LOOPBACK });
    assert.equal(bare.publicDir, path.resolve(f.project.frontRoot, "public"));
    assert.equal(bare.envDir, f.project.frontRoot);
    assert.deepEqual(bare.plugins.map((p) => p.name), ["harness-ui:pages"]);
    assert.ok(bare.server.fs.allow.includes(f.project.frontRoot));

    const off = await buildViteConfig(vite, f.project, { loaded: { config: { publicDir: false, envDir: false } }, port: 1, host: IPV4_LOOPBACK });
    assert.equal(off.publicDir, false);
    assert.equal(off.envDir, false);
  } finally {
    f.cleanup();
  }
});

// node_modules-ссылка на внешний каталог: junction на Windows, symlink на POSIX (junction не требует прав)
const linkDir = (target, link) => fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");

/** Внешний каталог с fake vite в node_modules (как копия владельца) и ссылка на него из <holder>/node_modules; ссылка снимается перед rm. */
async function withLinkedNodeModules(holderOf, fn, { keepTarget = true } = {}) {
  await withTmp(async (tmp) => {
    const f = fixture({ vite: false });
    const holder = holderOf(f);
    const link = path.join(holder, "node_modules");
    try {
      const ext = path.join(tmp, "owner-copy");
      installFakeVite(ext);
      linkDir(path.join(ext, "node_modules"), link);
      if (!keepTarget) fs.rmSync(path.join(ext, "node_modules"), { recursive: true, force: true });
      await fn(f, path.join(ext, "node_modules"));
    } finally {
      try {
        fs.unlinkSync(link); // только ссылку: rm -r по ссылке прошёл бы в каталог владельца
      } catch {}
      f.cleanup();
    }
  });
}

test("buildViteConfig: node_modules фронта — ссылка на внешний каталог, её realpath в allow, прежние записи на месте", async () => {
  await withLinkedNodeModules((f) => f.project.frontRoot, async (f, target) => {
    const { vite } = await resolveVite(f.project.frontRoot);
    const cfg = await buildViteConfig(vite, f.project, { loaded: null, port: 1, host: IPV4_LOOPBACK });
    const real = fs.realpathSync.native(target);
    assert.deepEqual(cfg.server.fs.allow, [f.project.frontRoot, f.project.repoRoot, real]);
    assert.notEqual(real, path.join(f.project.frontRoot, "node_modules"), "realpath настоящий, а не путь ссылки");
  });
});

test("buildViteConfig: node_modules в корне репо — ссылка, realpath в allow; свой node_modules фронта не мешает", async () => {
  await withLinkedNodeModules((f) => f.project.repoRoot, async (f, target) => {
    const { vite } = await resolveVite(f.project.repoRoot);
    installFakeVite(f.project.frontRoot); // обычный каталог, не ссылка: в allow не попадает
    const cfg = await buildViteConfig(vite, f.project, { loaded: null, port: 1, host: IPV4_LOOPBACK });
    assert.deepEqual(cfg.server.fs.allow, [f.project.frontRoot, f.project.repoRoot, fs.realpathSync.native(target)]);
  });
});

test("buildViteConfig: фронт в корне репо и ссылка одна — realpath в allow один раз", async () => {
  await withTmp(async (tmp) => {
    const f = fixture({ vite: false, frontDir: "." });
    const link = path.join(f.project.repoRoot, "node_modules");
    try {
      installFakeVite(path.join(tmp, "owner-copy"));
      linkDir(path.join(tmp, "owner-copy", "node_modules"), link);
      assert.equal(f.project.frontRoot, f.project.repoRoot);
      const { vite } = await resolveVite(f.project.frontRoot);
      const cfg = await buildViteConfig(vite, f.project, { loaded: null, port: 1, host: IPV4_LOOPBACK });
      const real = fs.realpathSync.native(path.join(tmp, "owner-copy", "node_modules"));
      assert.deepEqual(cfg.server.fs.allow, [f.project.frontRoot, real]);
    } finally {
      try {
        fs.unlinkSync(link);
      } catch {}
      f.cleanup();
    }
  });
});

test("buildViteConfig: без ссылки allow прежний — front и repoRoot, обычный node_modules не добавляется", async () => {
  const f = fixture(); // fake vite лежит в обычном <front>/node_modules
  try {
    assert.equal(fs.lstatSync(path.join(f.project.frontRoot, "node_modules")).isSymbolicLink(), false);
    const { vite } = await resolveVite(f.project.frontRoot);
    const cfg = await buildViteConfig(vite, f.project, { loaded: null, port: 1, host: IPV4_LOOPBACK });
    assert.deepEqual(cfg.server.fs.allow, [f.project.frontRoot, f.project.repoRoot]);
  } finally {
    f.cleanup();
  }
});

// vite без файловой системы: для проверки allow хватает склейки верхнего уровня
const stubVite = { mergeConfig: (defaults, overrides) => ({ ...defaults, ...overrides }), searchForWorkspaceRoot: (dir) => dir };

test("buildViteConfig: нет node_modules — allow прежний, без ошибки", async () => {
  const f = fixture({ vite: false });
  try {
    assert.equal(fs.existsSync(path.join(f.project.frontRoot, "node_modules")), false);
    const cfg = await buildViteConfig(stubVite, f.project, { loaded: null, port: 1, host: IPV4_LOOPBACK });
    assert.deepEqual(cfg.server.fs.allow, [f.project.frontRoot, f.project.repoRoot]);
  } finally {
    f.cleanup();
  }
});

test("buildViteConfig: ссылка на удалённый каталог — молча пропускается, allow прежний", async () => {
  await withLinkedNodeModules(
    (f) => f.project.frontRoot,
    async (f) => {
      const link = path.join(f.project.frontRoot, "node_modules");
      assert.equal(fs.lstatSync(link).isSymbolicLink(), true, "ссылка на месте, цель удалена");
      assert.throws(() => fs.realpathSync.native(link), { code: "ENOENT" });
      const cfg = await buildViteConfig(stubVite, f.project, { loaded: null, port: 1, host: IPV4_LOOPBACK });
      assert.deepEqual(cfg.server.fs.allow, [f.project.frontRoot, f.project.repoRoot]);
    },
    { keepTarget: false },
  );
});

// --- 4. pageRewrite ---

test("pageRewrite: страницы макета -> index.html, остальное без изменений, next всегда", () => {
  const rewrite = pageRewrite("/ui/");
  const run = (method, url) => {
    const req = { method, url };
    let nexts = 0;
    rewrite(req, {}, () => nexts++);
    assert.equal(nexts, 1, `${method} ${url}: next один раз`);
    return req.url;
  };
  assert.equal(run("GET", "/ui/users/final?theme=dark"), "/ui/index.html?theme=dark");
  assert.equal(run("GET", "/ui/users/final?state=error&theme=dark"), "/ui/index.html?state=error&theme=dark");
  assert.equal(run("GET", "/ui/users/final"), "/ui/index.html");
  assert.equal(run("GET", "/ui/users/final/"), "/ui/index.html");
  assert.equal(run("HEAD", "/ui/users/final"), "/ui/index.html");

  const untouched = [
    "/ui/users/final.tsx",
    "/ui/@vite/client",
    "/ui/_ui/state.ts",
    "/ui/_ui/entry.tsx?t=1",
    "/ui/",
    "/ui/index.html",
    "/ui/users",
    "/ui/a/b/c",
    "/ui/Users/Final",
    "/ui/node_modules/.vite/deps/react.js",
    "/users/final",
    "/other/users/final",
  ];
  assert.deepEqual(untouched.map((url) => run("GET", url)), untouched, "GET без перезаписи");
  assert.equal(run("POST", "/ui/users/final"), "/ui/users/final");
  assert.equal(run("PUT", "/ui/users/final"), "/ui/users/final");

  const root = pageRewrite("/");
  const runRoot = (url) => {
    const req = { method: "GET", url };
    root(req, {}, () => {});
    return req.url;
  };
  assert.equal(runRoot("/users/final?theme=light"), "/index.html?theme=light");
  assert.equal(runRoot("/@vite/client"), "/@vite/client");
  assert.equal(runRoot("/_ui/entry.tsx"), "/_ui/entry.tsx");
  assert.equal(runRoot("/"), "/");
});

test("pagesPlugin: имя и один middleware в configureServer, он переписывает адрес", () => {
  const plugin = pagesPlugin("/ui/");
  assert.equal(plugin.name, "harness-ui:pages");
  const used = [];
  plugin.configureServer({ middlewares: { use: (fn) => used.push(fn) } });
  assert.equal(used.length, 1);
  const req = { method: "GET", url: "/ui/users/final" };
  used[0](req, {}, () => {});
  assert.equal(req.url, "/ui/index.html");
});

// --- 5. writeServiceFiles ---

test("writeServiceFiles: ровно нужное и только в .ui-local; git status и остальной обход не меняются", () => {
  const f = fixture({ vite: false, raw: { css: { entry: "src/index.css" } } });
  try {
    const { project, repo } = f;
    fs.writeFileSync(path.join(repo.root, "README.md"), "readme\n");
    fs.mkdirSync(path.join(project.frontRoot, "src"), { recursive: true });
    fs.writeFileSync(path.join(project.frontRoot, "src", "index.css"), "body{}\n");
    fs.mkdirSync(path.join(project.uiLocal, "users"), { recursive: true });
    const mockFile = path.join(project.uiLocal, "users", "final.tsx");
    fs.writeFileSync(mockFile, "export default function Final() { return null; }\n");
    const mockStat = fs.statSync(mockFile);

    const skip = (full) => ["node_modules", ".git"].includes(path.basename(full)) || full === project.uiLocal;
    const statusBefore = git(repo.root, "status", "--porcelain");
    const walkBefore = snapshot(repo.root, skip);
    assert.ok(statusBefore.includes("README.md"), statusBefore);

    const written = writeServiceFiles(project);
    assert.deepEqual(
      written.map((file) => rel(project.uiLocal, file)).sort(),
      ["_ui/entry.tsx", "_ui/local.css", "_ui/state.ts", "index.html"],
    );
    assert.deepEqual(written.filter((file) => rel(project.uiLocal, file).startsWith("..")), []);
    assert.deepEqual(
      snapshot(project.uiLocal).filter((line) => !line.endsWith("/")).map((line) => line.split("|")[0]),
      ["_ui/entry.tsx", "_ui/local.css", "_ui/state.ts", "index.html", "users/final.tsx"],
    );
    assert.equal(fs.readFileSync(path.join(project.uiLocal, "_ui", "entry.tsx"), "utf8"), renderEntry(project));
    assert.equal(fs.readFileSync(path.join(project.uiLocal, "_ui", "state.ts"), "utf8"), renderState(project));
    assert.equal(fs.readFileSync(path.join(project.uiLocal, "_ui", "local.css"), "utf8"), renderLocalCss(project));
    assert.equal(fs.readFileSync(path.join(project.uiLocal, "index.html"), "utf8"), renderIndexHtml(project));

    assert.equal(git(repo.root, "status", "--porcelain"), statusBefore);
    assert.deepEqual(snapshot(repo.root, skip), walkBefore);
    const exclude = fs.readFileSync(path.join(repo.root, ".git", "info", "exclude"), "utf8");
    assert.equal(exclude.split(/\r?\n/).filter((line) => line === "/app/.ui-local/").length, 1);

    // испорченный служебный файл при повторе восстановлен, макет не тронут, exclude не дублируется
    fs.writeFileSync(path.join(project.uiLocal, "_ui", "entry.tsx"), "garbage");
    writeServiceFiles(project);
    assert.equal(fs.readFileSync(path.join(project.uiLocal, "_ui", "entry.tsx"), "utf8"), renderEntry(project));
    assert.equal(fs.statSync(mockFile).mtimeMs, mockStat.mtimeMs);
    assert.equal(fs.readFileSync(mockFile, "utf8"), "export default function Final() { return null; }\n");
    const again = fs.readFileSync(path.join(repo.root, ".git", "info", "exclude"), "utf8");
    assert.equal(again.split(/\r?\n/).filter((line) => line === "/app/.ui-local/").length, 1);
    assert.equal(git(repo.root, "status", "--porcelain"), statusBefore);
  } finally {
    f.cleanup();
  }
});

test("writeServiceFiles: wrapper копируется побайтно и подключён; wrapper = null — файла и импорта нет", () => {
  const wrapperText = 'import { Provider } from "x";\r\nexport default ({ children }) => children; // юникод: ёжик\r\n';
  const f = fixture({ vite: false, raw: { wrapper: "wrapper.tsx" }, files: { "ui/wrapper.tsx": wrapperText } });
  try {
    const wrapperFile = path.join(f.project.uiLocal, "_ui", "wrapper.tsx");
    const written = writeServiceFiles(f.project);
    assert.ok(written.includes(wrapperFile));
    assert.ok(fs.readFileSync(wrapperFile).equals(fs.readFileSync(path.join(f.kit.dir, "ui", "wrapper.tsx"))));
    assert.equal(fs.readFileSync(wrapperFile, "utf8"), wrapperText);
    assert.ok(fs.readFileSync(path.join(f.project.uiLocal, "_ui", "entry.tsx"), "utf8").includes('import Wrapper from "./wrapper";'));

    const without = { ...f.project, wrapper: null };
    writeServiceFiles(without);
    assert.equal(fs.existsSync(wrapperFile), false);
    assert.ok(!fs.readFileSync(path.join(f.project.uiLocal, "_ui", "entry.tsx"), "utf8").includes("./wrapper"));
  } finally {
    f.cleanup();
  }
});

// --- 6. local.css ---

test("local.css: дословно — entry и sources по умолчанию; sources, extra; entry = null", () => {
  const a = fixture({ vite: false, raw: { css: { entry: "src/index.css" } } });
  try {
    assert.equal(renderLocalCss(a.project), '@import "../../src/index.css";\n@source "../../src";\n');
  } finally {
    a.cleanup();
  }

  const bom = String.fromCharCode(0xfeff);
  const b = fixture({
    vite: false,
    raw: { css: { entry: "src/index.css", sources: ["src", "."], extra: "extra.css" } },
    files: { "ui/extra.css": `${bom}.x{}\r\n\r\n` },
  });
  try {
    assert.equal(
      renderLocalCss(b.project),
      '@import "../../src/index.css";\n@source "../../src";\n@source "../..";\n.x{}\n',
    );
  } finally {
    b.cleanup();
  }

  const c = fixture({ vite: false, raw: { css: {} } });
  try {
    assert.equal(renderLocalCss(c.project), '@source "../../src";\n');
    const nested = { ...c.project, frontRoot: path.join(c.repo.root, "apps", "web"), uiLocal: path.join(c.repo.root, "apps", "web", ".ui-local") };
    assert.equal(renderLocalCss({ ...nested, css: { entry: "styles\\a.css", sources: ["src"], extra: null } }), '@import "../../styles/a.css";\n@source "../../src";\n');
  } finally {
    c.cleanup();
  }
});

// --- 7. index.html ---

/** Выполняет скрипт темы из index.html в песочнице -> список вызовов. */
function runThemeScript(project, search, { failStorage = false } = {}) {
  const html = renderIndexHtml(project);
  const match = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match, "в index.html нет инлайн-скрипта темы");
  const calls = [];
  vm.runInNewContext(match[1], {
    URLSearchParams,
    location: { search },
    document: { documentElement: { classList: { toggle: (name, on) => calls.push(["toggle", name, on]) } } },
    localStorage: {
      setItem: (key, value) => {
        if (failStorage) throw new Error("storage закрыт");
        calls.push(["set", key, value]);
      },
    },
  });
  return calls;
}

test("index.html: скрипт темы — dark/light, storageKey и без, без theme вызовов нет", () => {
  const f = fixture({ vite: false });
  try {
    const withKey = { ...f.project, theme: { className: "night", storageKey: "app-theme", storageValues: { light: "L", dark: "D" } } };
    assert.deepEqual(runThemeScript(withKey, "?theme=dark"), [["toggle", "night", true], ["set", "app-theme", "D"]]);
    assert.deepEqual(runThemeScript(withKey, "?x=1&theme=light&state=error"), [["toggle", "night", false], ["set", "app-theme", "L"]]);
    assert.deepEqual(runThemeScript(withKey, ""), []);
    assert.deepEqual(runThemeScript(withKey, "?theme=blue"), []);
    assert.deepEqual(runThemeScript(withKey, "?theme="), []);
    assert.doesNotThrow(() => runThemeScript(withKey, "?theme=dark", { failStorage: true }));

    const noKey = { ...f.project, theme: { className: "dark", storageKey: null, storageValues: { light: "light", dark: "dark" } } };
    assert.deepEqual(runThemeScript(noKey, "?theme=dark"), [["toggle", "dark", true]]);
    assert.deepEqual(runThemeScript(noKey, "?theme=light"), [["toggle", "dark", false]]);
    assert.deepEqual(runThemeScript(noKey, ""), []);
  } finally {
    f.cleanup();
  }
});

test("index.html: значения из project.json не ломают страницу; root-div, entry без base", () => {
  const f = fixture({ vite: false });
  try {
    const evil = { ...f.project, theme: { className: "dark", storageKey: "a</script>b", storageValues: { light: "</script>", dark: "<!--x" } } };
    const html = renderIndexHtml(evil);
    const scripts = html.match(/<script\b/g).length;
    assert.equal(html.match(/<\/script>/g).length, scripts, "закрывающих </script> ровно столько, сколько открывающих");
    assert.deepEqual(runThemeScript(evil, "?theme=dark"), [["toggle", "dark", true], ["set", "a</script>b", "<!--x"]]);
    assert.deepEqual(runThemeScript(evil, "?theme=light"), [["toggle", "dark", false], ["set", "a</script>b", "</script>"]]);

    assert.ok(html.includes('<div id="root"></div>'));
    assert.ok(html.includes('<script type="module" src="/_ui/entry.tsx"></script>'));
    assert.ok(html.includes('<html lang="ru">'));
    assert.ok(html.includes('<meta name="viewport" content="width=device-width, initial-scale=1" />'));
    assert.ok(html.indexOf("classList.toggle") < html.indexOf("/_ui/entry.tsx"), "скрипт темы стоит до entry");
  } finally {
    f.cleanup();
  }
});

// --- 8. state.ts ---

test("state.ts: MOCK_STATES, useMockState, routeOf, mockName", { skip: !process.features.typescript && "нет встроенной обрезки типов в этом node" }, async () => {
  const f = fixture({ vite: false, raw: { shots: { states: ["empty", "boom"] } } });
  const saved = Object.getOwnPropertyDescriptor(globalThis, "location");
  try {
    await withTmp(async (dir) => {
      fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
      fs.writeFileSync(path.join(dir, "state.ts"), renderState(f.project));
      const mod = await import(pathToFileURL(path.join(dir, "state.ts")).href);

      assert.deepEqual([...mod.MOCK_STATES], ["empty", "boom"]);
      assert.deepEqual([...mod.MOCK_STATES], f.project.shots.states);

      const stateFor = (search) => {
        globalThis.location = { search };
        return mod.useMockState();
      };
      assert.equal(stateFor("?state=boom"), "boom");
      assert.equal(stateFor("?theme=dark&state=empty"), "empty");
      assert.equal(stateFor("?state=bogus"), "ready");
      assert.equal(stateFor("?state="), "ready");
      assert.equal(stateFor("?state=ready"), "ready");
      assert.equal(stateFor(""), "ready");
      delete globalThis.location;
      assert.equal(mod.useMockState(), "ready", "без location — ready");

      const route = (pathname, base) => mod.routeOf(pathname, base);
      assert.deepEqual(route("/ui/users/final/", "/ui/"), { route: "users/final", key: "../users/final.tsx" });
      assert.deepEqual(route("/ui/users/final", "/ui/"), { route: "users/final", key: "../users/final.tsx" });
      assert.deepEqual(route("/users/final", "/"), { route: "users/final", key: "../users/final.tsx" });
      assert.deepEqual(route("/ui", "/ui/"), { route: "", key: null });
      assert.deepEqual(route("/ui/", "/ui/"), { route: "", key: null });
      assert.deepEqual(route("/", "/"), { route: "", key: null });
      assert.deepEqual(route("/users", "/"), { route: "users", key: null });
      assert.deepEqual(route("/_ui/entry", "/"), { route: "_ui/entry", key: null });
      assert.deepEqual(route("/Users/Final", "/"), { route: "Users/Final", key: null });
      assert.deepEqual(route("/a/b/c", "/"), { route: "a/b/c", key: null });
      assert.deepEqual(route("/shots/x", "/"), { route: "shots/x", key: null });
      assert.deepEqual(route("/compare/x", "/"), { route: "compare/x", key: null });

      assert.equal(mod.mockName("../users/final.tsx"), "users/final");
      assert.equal(mod.mockName("../a-1/b-2.tsx"), "a-1/b-2");
      const notMocks = ["../users/_part.tsx", "../users/final.test.tsx", "../_ui/entry.tsx", "../shots/x.tsx", "../Users/Final.tsx", "../a/b/c.tsx", "users/final.tsx", "../users/final.ts"];
      assert.deepEqual(notMocks.map((key) => mod.mockName(key)), notMocks.map(() => null));
    });
  } finally {
    if (saved) Object.defineProperty(globalThis, "location", saved);
    else delete globalThis.location;
    f.cleanup();
  }
});

// --- 9. entry.tsx ---

test("entry.tsx: glob, маркеры, BASE_URL, lazy один раз на модуль, wrapper по проекту", () => {
  const f = fixture({ vite: false });
  try {
    const plain = renderEntry(f.project);
    const needles = [
      '"../*/*.tsx"',
      '"!../_ui/**"',
      '"!../*/_*.tsx"',
      '"!../*/*.test.tsx"',
      "import.meta.glob(",
      "data-ui-missing",
      "Макет не найден: ",
      "Доступные: ",
      "ни одного",
      "data-ui-ready",
      "import.meta.env.BASE_URL",
      "lazy(",
      "<StrictMode>",
      "<Suspense",
      'import "./local.css";',
      'import { mockName, routeOf } from "./state";',
    ];
    assert.deepEqual(needles.filter((needle) => !plain.includes(needle)), [], "в entry.tsx нет строк");
    assert.ok(!plain.includes("./wrapper"), "без wrapper импорта нет");
    assert.ok(plain.indexOf("lazy(load)") < plain.indexOf("function Index"), "lazy создаётся на уровне модуля, до компонентов");

    const wrapped = renderEntry({ ...f.project, wrapper: "wrapper.tsx" });
    assert.ok(wrapped.includes('import Wrapper from "./wrapper";'));
    assert.ok(wrapped.includes("<Wrapper>{shown}</Wrapper>"));
    assert.ok(wrapped.includes("<StrictMode>{app}</StrictMode>"), "StrictMode — снаружи, вокруг всего");
  } finally {
    f.cleanup();
  }
});

// --- 10. startServer ---

test("startServer с фейком: url, 200, конфиг vite, плагин выкинут, страница макета, stop дважды", async () => {
  const f = fixture({ raw: { base: "/ui/", dropVitePlugins: ["drop-me"] } });
  const fake = freshFake(() => ({ plugins: [{ name: "ui-keep" }, [{ name: "drop-me-a" }, { name: "drop-me-b" }]] }));
  let server = null;
  try {
    server = await startServer(f.project);
    const m = /^http:\/\/127\.0\.0\.1:(\d+)\/ui\/$/.exec(server.url);
    assert.ok(m, server.url);

    const root = await fetch(server.url, { signal: abortSignal() });
    assert.equal(root.status, 200);
    assert.match(root.headers.get("content-type"), /text\/html/);

    const page = await fetch(`${server.url}users/final?theme=dark`, { signal: abortSignal() });
    assert.equal(page.status, 200);
    assert.equal(await page.text(), "<!doctype html>/ui/index.html?theme=dark", "запрос страницы макета переписан на index.html");

    assert.equal(fake.loads.length, 1);
    assert.equal(fake.loads[0].root, f.project.frontRoot);
    assert.equal(fake.loads[0].env.command, "serve");
    assert.equal(fake.loads[0].env.mode, "development");
    assert.equal(fake.created.length, 1);
    assert.deepEqual(fake.created[0].plugins.map((p) => p.name), ["ui-keep", "harness-ui:pages"]);
    assert.equal(fake.created[0].root, f.project.uiLocal);
    assert.equal(fake.created[0].server.port, Number(m[1]));
    assert.ok(fs.existsSync(path.join(f.project.uiLocal, "index.html")), "служебные файлы записаны до старта");

    const first = server.stop();
    const second = server.stop();
    await Promise.all([first, second]);
    await server.stop();
    assert.equal(fake.closed, 1, "close один раз");
    await assert.rejects(() => fetch(server.url, { signal: abortSignal() }), "после stop порт не отвечает");
    server = null;
  } finally {
    await server?.stop();
    f.cleanup();
  }
});

test("startServer: явный свободный порт, занятый порт — UiError 1, неверный — UiError 2, vite нет — UiError 2", async () => {
  const f = fixture({ raw: { base: "/ui/" } });
  const fake = freshFake(null);
  const blocker = net.createServer();
  try {
    const free = await freePort();
    const server = await startServer(f.project, { port: free });
    try {
      assert.equal(server.url, `http://${IPV4_LOOPBACK}:${free}/ui/`);
      assert.equal((await fetch(server.url, { signal: abortSignal() })).status, 200);
    } finally {
      await server.stop();
    }
    assert.equal(fake.closed, 1);

    await new Promise((resolve) => blocker.listen(0, IPV4_LOOPBACK, resolve));
    const busy = blocker.address().port;
    const created = fake.created.length;
    await assert.rejects(() => startServer(f.project, { port: busy }), uiError(1, new RegExp(`^Порт ${busy} занят \\(127\\.0\\.0\\.1\\)$`)));
    assert.equal(fake.created.length, created, "vite не создавали");

    await assert.rejects(() => startServer(f.project, { port: 70000 }), uiError(2, /Порт/));
    await assert.rejects(() => startServer(f.project, { port: -1 }), uiError(2, /Порт/));
    await assert.rejects(() => startServer(f.project, { port: 1.5 }), uiError(2, /Порт/));
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
    f.cleanup();
  }

  const bare = fixture({ vite: false });
  try {
    await assert.rejects(() => startServer(bare.project), uiError(2, /vite не найден от /));
  } finally {
    bare.cleanup();
  }
});

// --- 11. cli ---

test("cli: ошибки аргументов и проекта — UiError 2, сервер не поднимается", async () => {
  const f = fixture();
  const fake = freshFake(null);
  try {
    const ctx = { cwd: f.repo.root, projectsDir: f.kit.dir };
    const rejects2 = (argv) => assert.rejects(() => cli(argv, ctx), uiError(2), argv.join(" "));
    await rejects2(["--port", "abc"]);
    await rejects2(["--port", "70000"]);
    await rejects2(["--port"]);
    await rejects2(["--port=x"]);
    await rejects2(["--port", "-1"]);
    await rejects2(["--bogus"]);
    await rejects2(["extra"]);
    await rejects2(["--project"]);
    await rejects2(["--project", "--port"]);
    await assert.rejects(() => cli(["--project", "nope"], ctx), uiError(2, /nope/));
    assert.equal(fake.created.length, 0);
  } finally {
    f.cleanup();
  }
});

/** Запускает cli в фоне, перехватывая stdout/stderr с проходом в оригинал (там же идёт вывод раннера). */
async function runCli(t, argv, ctx) {
  const out = [];
  const err = [];
  for (const [stream, sink] of [[process.stdout, out], [process.stderr, err]]) {
    const original = stream.write.bind(stream);
    t.mock.method(stream, "write", (chunk, ...args) => {
      sink.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return original(chunk, ...args);
    });
  }
  const running = cli(argv, ctx);
  const failed = running.then(() => {
    throw new Error("cli завершился до печати url");
  });
  failed.catch(() => {});
  const line = await Promise.race([waitFor(() => out.find((s) => /^http:\/\/127\.0\.0\.1:\d+\/ui\/\n$/.test(s)), "url в stdout"), failed]);
  return { out, err, running, url: line.trim() };
}

test("cli: url первой строкой stdout, подсказка в stderr, abort -> stop, код 0, слушатели сигналов как были", async (t) => {
  const f = fixture({ raw: { base: "/ui/" } });
  const fake = freshFake(() => ({ plugins: [] }));
  const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  const ac = new AbortController();
  let run = null;
  try {
    run = await runCli(t, ["--project", "ui"], { cwd: f.repo.root, projectsDir: f.kit.dir, signal: ac.signal });
    assert.equal(run.out.find((s) => s.startsWith("http://")), `${run.url}\n`, "первая строка stdout — url");
    assert.ok(run.err.join("").includes(`Макеты: ${run.url}<фича>/<вариант>; Ctrl+C — остановить`), run.err.join(""));
    assert.ok(!run.out.join("").includes("Макеты:"), "подсказка не в stdout");
    assert.equal((await fetch(run.url, { signal: abortSignal() })).status, 200);
    assert.equal(process.listenerCount("SIGINT"), before[0] + 1);
    assert.equal(process.listenerCount("SIGTERM"), before[1] + 1);

    ac.abort();
    assert.equal(await run.running, 0);
    assert.equal(fake.closed, 1);
    assert.equal(process.listenerCount("SIGINT"), before[0]);
    assert.equal(process.listenerCount("SIGTERM"), before[1]);
    await assert.rejects(() => fetch(run.url, { signal: abortSignal() }));
    run = null;
  } finally {
    ac.abort();
    await run?.running.catch(() => {});
    f.cleanup();
  }
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`cli: ${signal} останавливает сервер, код 0`, { skip: process.listenerCount(signal) > 0 && `у процесса тестов уже есть слушатель ${signal}` }, async (t) => {
    const f = fixture({ raw: { base: "/ui/" } });
    const fake = freshFake(() => ({ plugins: [] }));
    const ac = new AbortController();
    let run = null;
    try {
      // порт задан явно: --port=<n> в форме с «=»
      const port = await freePort();
      run = await runCli(t, [`--port=${port}`], { cwd: f.repo.root, projectsDir: f.kit.dir, signal: ac.signal });
      assert.equal(run.url, `http://${IPV4_LOOPBACK}:${port}/ui/`);
      process.emit(signal);
      assert.equal(await run.running, 0);
      assert.equal(fake.closed, 1);
      assert.equal(process.listenerCount(signal), 0);
      run = null;
    } finally {
      ac.abort();
      await run?.running.catch(() => {});
      f.cleanup();
    }
  });
}

// --- 12. живой vite проекта ---

const LIVE_FROM = process.env.UI_LIVE_VITE_FROM ?? import.meta.dirname;

test("живой vite: страница, страница макета, state.ts, root = .ui-local, плагин выкинут, stop", async () => {
  const f = fixture({ vite: false, raw: { base: "/ui/", dropVitePlugins: ["drop-me"] } });
  globalThis.__uiLive = null;
  let server = null;
  try {
    fs.writeFileSync(
      path.join(f.project.frontRoot, "vite.config.mjs"),
      [
        "export default {",
        "  plugins: [",
        '    { name: "ui-keep", configResolved(c) { globalThis.__uiLive = { root: c.root, base: c.base, plugins: c.plugins.map((p) => p.name) }; } },',
        '    { name: "drop-me" },',
        "  ],",
        "};",
        "",
      ].join("\n"),
    );
    fs.mkdirSync(path.join(f.project.uiLocal, "users"), { recursive: true });
    fs.writeFileSync(path.join(f.project.uiLocal, "users", "final.tsx"), "export default function Final() { return null; }\n");

    const { vite, version } = await resolveVite(LIVE_FROM);
    console.log(`# живой тест: vite ${version}`);
    server = await startServerWith(vite, f.project, {});
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/ui\/$/);

    const root = await fetch(server.url, { signal: abortSignal() });
    assert.equal(root.status, 200);
    assert.match(root.headers.get("content-type"), /text\/html/);

    const page = await fetch(`${server.url}users/final`, { signal: abortSignal() });
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html/);
    assert.ok((await page.text()).includes("/ui/_ui/entry.tsx"), "страница макета — index.html с entry под base");

    const state = await fetch(`${server.url}_ui/state.ts`, { signal: abortSignal() });
    assert.equal(state.status, 200);
    assert.ok((await state.text()).includes("MOCK_STATES"));

    const seen = globalThis.__uiLive;
    assert.ok(seen, "configResolved плагина проекта вызван");
    assert.equal(path.resolve(seen.root), path.resolve(f.project.uiLocal), "root vite — .ui-local");
    assert.equal(seen.base, "/ui/");
    assert.ok(seen.plugins.includes("ui-keep"), seen.plugins.join(","));
    assert.ok(seen.plugins.includes("harness-ui:pages"), seen.plugins.join(","));
    assert.ok(!seen.plugins.includes("drop-me"), "drop-me выкинут");

    await server.stop();
    await assert.rejects(() => fetch(server.url, { signal: abortSignal() }), "после stop fetch падает");
    server = null;
  } finally {
    await server?.stop();
    delete globalThis.__uiLive;
    f.cleanup();
  }
});
