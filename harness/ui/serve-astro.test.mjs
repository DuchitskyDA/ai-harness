// Тесты serve-astro.mjs и astro-integration.mjs: node --test "*.test.mjs". Процесс astro — фейк (deps.spawn):
// настоящий Astro 7 с островами Svelte проверяется живой проверкой (спека ui-flow-svelte-astro).
import { IPV4_LOOPBACK } from "./common.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { LISTENING, awaitedIsland, harnessIntegration, restoreScroll, revealIsland, rewriteUrl, saveScroll, withHarness } from "./astro-integration.mjs";
import { UiError } from "./project.mjs";
import { listAstroMocks, renderAstroState, resolveAstroBin, startAstroServer, writeAstroServiceFiles } from "./serve-astro.mjs";
import { makeUiProject } from "./testkit.mjs";

const astroProject = (raw = {}) => makeUiProject({ raw: { framework: "astro", ...raw } });
const put = (file, text = "") => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const putAll = (root, rels) => rels.forEach((rel) => put(path.join(root, rel)));
const routes = new Set(["servers/a"]);
const uiError = (code, pattern) => (err) => err instanceof UiError && err.code === code && pattern.test(err.message);

/** Фейковый node_modules/astro с bin во фронте проекта. */
function installFakeAstro(frontRoot) {
  const dir = path.join(frontRoot, "node_modules", "astro");
  put(path.join(dir, "package.json"), JSON.stringify({ name: "astro", version: "0.0.0-fake", bin: { astro: "./bin/astro.mjs" } }));
  put(path.join(dir, "bin", "astro.mjs"));
  return path.join(dir, "bin", "astro.mjs");
}

/** Фейковый процесс: потоки, kill -> exit; calls — аргументы spawn. */
function fakeSpawn(onStart) {
  const calls = [];
  const spawn = (command, args, options) => {
    const child = new EventEmitter();
    Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, kills: 0 });
    child.kill = () => {
      child.kills += 1;
      setImmediate(() => {
        child.signalCode = "SIGTERM";
        child.emit("exit", null, "SIGTERM");
      });
    };
    calls.push({ command, args, options, child });
    setImmediate(() => onStart(child));
    return child;
  };
  return { spawn, calls };
}

test("astro: макеты — только <фича>/<вариант>.astro; _*, *.test.*, служебные фичи и чужие расширения — нет", () => {
  const f = astroProject();
  try {
    putAll(f.project.uiLocal, ["servers/a.astro", "servers/_part.astro", "servers/x.test.astro", "shots/x.astro", "Bad/c.astro", "servers/b.svelte"]);
    assert.deepEqual(listAstroMocks(f.project), [{ route: "servers/a", file: path.join(f.project.uiLocal, "servers", "a.astro") }]);
  } finally {
    f.cleanup();
  }
});

test("astro rewriteUrl: корень в список, макет в /_ui/m, неизвестный в missing с query, прочее не трогаем", () => {
  assert.equal(rewriteUrl("/?theme=light", routes), "/_ui?theme=light");
  assert.equal(rewriteUrl("/servers/a/?theme=dark&state=empty", routes), "/_ui/m/servers/a?theme=dark&state=empty");
  assert.equal(rewriteUrl("/servers/zzz?theme=dark", routes), "/_ui/missing?route=servers%2Fzzz&theme=dark");
  assert.equal(rewriteUrl("/_ui/m/servers/a", routes), null);
  assert.equal(rewriteUrl("/src/components/Counter.svelte?svelte", routes), null);
});

test("astro rewriteUrl: адрес приходит без base — его снимает baseMiddleware Astro; base в пути — не макет", () => {
  // project.base "/ui/": браузер просит /ui/servers/a, Astro до middleware оснастки делает из него /servers/a
  assert.equal(rewriteUrl("/servers/a", routes), "/_ui/m/servers/a");
  assert.equal(rewriteUrl("/ui/servers/a", routes), null);
});

/** Фейковый astro-island: client, opts, дети с прямоугольниками или без, родительский остров. */
function island({ client = "load", opts = {}, rendered = true, parent = null } = {}) {
  const attrs = { client, opts: JSON.stringify(opts) };
  return {
    getAttribute: (name) => attrs[name] ?? null,
    children: [{ getClientRects: () => (rendered ? [{}] : []) }],
    parentElement: { closest: () => parent },
  };
}
const noMatch = () => false;

test("astro awaitedIsland: client:media без совпадения и всё внутри него не ждём, с совпадением и load — ждём", () => {
  const media = island({ client: "media", opts: { value: "(min-width: 2000px)" } });
  assert.equal(awaitedIsland(media, noMatch), false);
  assert.equal(awaitedIsland(island({ parent: media }), noMatch), false, "client:load внутри негидратируемого client:media");
  assert.equal(awaitedIsland(media, () => true), true);
  assert.equal(awaitedIsland(island(), noMatch), true);
});

test("astro awaitedIsland: client:visible без отрисованного содержимого не ждём, с ним — ждём", () => {
  assert.equal(awaitedIsland(island({ client: "visible", rendered: false }), noMatch), false);
  assert.equal(awaitedIsland(island({ client: "visible" }), noMatch), true);
});

test("astro saveScroll: прокрутка всех предков, первое значение на элемент не перезаписывается", () => {
  const root = { scrollLeft: 0, scrollTop: 5, parentElement: null };
  const panel = { scrollLeft: 1, scrollTop: 0, parentElement: root };
  const saved = new Map();
  saveScroll({ parentElement: panel }, saved);
  panel.scrollTop = 800;
  saveScroll({ parentElement: panel }, saved);
  assert.deepEqual([...saved.values()], [[1, 0], [0, 5]]);
});

test("astro revealIsland: прокручивает первый отрисованный элемент, прокрутку предков запоминает до прокрутки", () => {
  const panel = { scrollLeft: 7, scrollTop: 0, parentElement: null };
  const scrolled = [];
  const hidden = { getClientRects: () => [], scrollIntoView: () => assert.fail("скрытый элемент не прокручиваем") };
  // scrollIntoView прокручивает панель, как в браузере: запомнить нужно позицию до неё
  const shown = { getClientRects: () => [{}], parentElement: panel, scrollIntoView: (opts) => (scrolled.push(opts), (panel.scrollTop = 800)) };
  const saved = new Map();
  assert.equal(revealIsland({ children: [hidden, shown] }, saved), true);
  assert.deepEqual(scrolled, [{ block: "center" }]);
  assert.deepEqual([...saved.entries()], [[panel, [7, 0]]]);
  assert.equal(revealIsland({ children: [hidden] }, new Map()), false);
});

test("astro restoreScroll: каждому запомненному элементу возвращается его прокрутка по обеим осям", () => {
  const panel = { scrollLeft: 30, scrollTop: 800 };
  const html = { scrollLeft: 0, scrollTop: 1200 };
  restoreScroll(new Map([[panel, [12, 0]], [html, [0, 40]]]));
  assert.deepEqual([panel, html], [{ scrollLeft: 12, scrollTop: 0 }, { scrollLeft: 0, scrollTop: 40 }]);
});

test("astro READY_SCRIPT: функции встроены, прокрутка к острову и её возврат вызываются до готовности", () => {
  const scripts = [];
  harnessIntegration({ mocks: [] }).hooks["astro:config:setup"]({ injectRoute: () => {}, injectScript: (stage, code) => scripts.push(code) });
  const ready = scripts[2];
  const embedded = [awaitedIsland, saveScroll, revealIsland, restoreScroll].map((fn) => ready.includes(fn.toString()));
  assert.deepEqual(embedded, [true, true, true, true]);
  assert.match(ready, /island\.getAttribute\("client"\) === "visible" && revealIsland\(island, saved\)\) await frames\(\);[\s\S]*\n {2}restoreScroll\(saved\);[\s\S]*setAttribute\("data-ui-ready", ""\);\n\}\nmarkReady\(\);/);
});

test("astro интеграция: astro:server:start печатает метку порта и выходит по концу stdin", () => {
  const written = [];
  const exits = [];
  const stdin = new PassThrough();
  const proc = { stdin, stdout: { write: (text) => written.push(text) }, exit: (code) => exits.push(code) };
  harnessIntegration({ mocks: [] }, proc).hooks["astro:server:start"]({ address: { port: 4321 } });
  stdin.emit("end");
  assert.deepEqual(written, [`${LISTENING} 4321\n`]);
  assert.deepEqual(exits, [0]);
});

test("astro интеграция: маршруты с prerender: false, скрипты темы, css и готовности", () => {
  const injected = [];
  const scripts = [];
  const options = { base: "/", mocks: [{ route: "servers/a", file: "/f/.ui-local/servers/a.astro" }], index: "/i.astro", missing: "/m.astro", themeScript: "THEME", localCss: "/f/.ui-local/_ui/local.css" };
  harnessIntegration(options).hooks["astro:config:setup"]({ injectRoute: (r) => injected.push(r), injectScript: (stage, code) => scripts.push([stage, code]) });
  assert.deepEqual(injected.map((r) => `${r.pattern} ${r.entrypoint} ${r.prerender}`), [
    "/_ui /i.astro false",
    "/_ui/missing /m.astro false",
    "/_ui/m/servers/a /f/.ui-local/servers/a.astro false",
  ]);
  assert.deepEqual(scripts.slice(0, 2), [["head-inline", "THEME"], ["page-ssr", 'import "/f/.ui-local/_ui/local.css";']]);
  assert.equal(scripts[2][0], "page");
  assert.ok(scripts[2][1].includes("astro-island[ssr]") && scripts[2][1].includes('setAttribute("data-ui-ready"'));
});

test("astro withHarness: base, без dev toolbar, интеграция после интеграций проекта, vite проекта сохранён и дополнен", () => {
  const project = { site: "https://x.invalid", integrations: [{ name: "svelte" }], vite: { define: { A: "1" }, server: { fs: { allow: ["/p"] } } }, devToolbar: { placement: "x" } };
  const options = { base: "/ui/", mocks: [], viteCache: "/c/vite", astroCache: "/c/astro", allow: ["/front"] };
  const config = withHarness(project, options);
  assert.deepEqual([config.site, config.base, config.trailingSlash, config.cacheDir], ["https://x.invalid", "/ui/", "ignore", "/c/astro"]);
  assert.deepEqual(config.devToolbar, { placement: "x", enabled: false });
  assert.deepEqual(config.integrations.map((i) => i.name), ["svelte", "harness-ui"]);
  assert.deepEqual(config.vite, { define: { A: "1" }, cacheDir: "/c/vite", server: { fs: { allow: ["/p", "/front"] } } });
});

test("astro служебные файлы: конфиг импортирует astro.config проекта и интеграцию оснастки, файлы только в _ui", () => {
  const f = astroProject();
  try {
    put(path.join(f.project.frontRoot, "astro.config.mjs"), "export default {};\n");
    put(path.join(f.project.uiLocal, "servers", "a.astro"));
    const { config, written } = writeAstroServiceFiles(f.project);
    const text = fs.readFileSync(config, "utf8");
    assert.deepEqual(written.map((file) => path.relative(f.project.uiLocal, file).split(path.sep).join("/")).sort(), [
      "_ui/astro.config.mjs", "_ui/index.astro", "_ui/local.css", "_ui/missing.astro", "_ui/state.ts",
    ]);
    assert.ok(text.includes('import project from "../../astro.config.mjs";'));
    assert.ok(text.includes(pathToFileURL(path.join(import.meta.dirname, "astro-integration.mjs")).href));
    assert.ok(text.includes('"route": "servers/a"') && text.includes("export default withHarness(project, {"));
  } finally {
    f.cleanup();
  }
});

test("astro служебные файлы: без astro.config проекта — withHarness({}, ...), импорта проекта нет", () => {
  const f = astroProject();
  try {
    const text = fs.readFileSync(writeAstroServiceFiles(f.project).config, "utf8");
    assert.ok(text.includes("export default withHarness({}, {"));
    assert.ok(!text.includes("import project"));
  } finally {
    f.cleanup();
  }
});

test("astro state.ts: useMockState(Astro.url) читает ?state, неизвестное — ready, без адреса и окна — ready", { skip: !process.features.typescript && "нет встроенной обрезки типов в этом node" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-astro-state-"));
  try {
    fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
    fs.writeFileSync(path.join(dir, "state.ts"), renderAstroState({ shots: { states: ["empty", "error"] } }));
    const mod = await import(pathToFileURL(path.join(dir, "state.ts")).href);
    assert.equal(mod.useMockState(new URL("http://h/servers/a?theme=dark&state=error")), "error");
    assert.equal(mod.useMockState("http://h/servers/a?state=bogus"), "ready");
    assert.equal(mod.useMockState(), "ready");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("astro resolveAstroBin: bin из node_modules проекта; пакета нет — UiError 2", () => {
  const f = astroProject();
  try {
    assert.throws(() => resolveAstroBin(f.project.frontRoot), uiError(2, /astro не найден/));
    const bin = installFakeAstro(f.project.frontRoot);
    assert.equal(resolveAstroBin(f.project.frontRoot), bin);
  } finally {
    f.cleanup();
  }
});

test("astro startAstroServer: url по метке порта, --config от корня фронта, телеметрия выключена, stop один kill", async () => {
  const f = astroProject({ base: "/ui/" });
  try {
    installFakeAstro(f.project.frontRoot);
    const { spawn, calls } = fakeSpawn((child) => child.stdout.write(`{"level":"info","message":"ready"}\n${LISTENING} 4321\n`));
    const server = await startAstroServer(f.project, {}, { spawn, onOutput: () => assert.fail("info не выводится") });
    await Promise.all([server.stop(), server.stop()]);
    const { args, options, child } = calls[0];
    assert.equal(server.url, `http://${IPV4_LOOPBACK}:4321/ui/`);
    assert.deepEqual(args.slice(1, 5), ["dev", "--root", f.project.frontRoot, "--config"]);
    assert.equal(args[5], ".ui-local/_ui/astro.config.mjs");
    assert.deepEqual([options.env.ASTRO_TELEMETRY_DISABLED, options.env.ASTRO_DISABLE_UPDATE_CHECK, child.kills], ["1", "true", 1]);
  } finally {
    f.cleanup();
  }
});

test("astro startAstroServer: процесс вышел до метки — UiError 1 с хвостом вывода, ничего не выведено дважды", async () => {
  const f = astroProject();
  try {
    installFakeAstro(f.project.frontRoot);
    const printed = [];
    const { spawn } = fakeSpawn((child) => {
      child.stderr.end("[ConfigNotFound] нет конфига\n");
      child.stderr.on("end", () => setImmediate(() => ((child.exitCode = 1), child.emit("exit", 1, null))));
    });
    await assert.rejects(
      () => startAstroServer(f.project, {}, { spawn, onOutput: (line) => printed.push(line) }),
      uiError(1, /astro dev завершился до готовности \(код 1\)\nВывод astro:\n\[ConfigNotFound\] нет конфига/),
    );
    assert.deepEqual(printed, []);
  } finally {
    f.cleanup();
  }
});
