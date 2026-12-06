// Тесты serve-svelte.mjs: node --test "*.test.mjs". vite и vite-plugin-svelte — фейки в процессе:
// настоящие Vite 8 и Svelte 5 проверяются живой проверкой (спека ui-flow-svelte-astro).
import { IPV4_LOOPBACK } from "./common.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { UiError } from "./project.mjs";
import { renderState, startServerWith } from "./serve.mjs";
import { SVELTE_PLUGIN, buildViteConfig, renderSvelteEntry, writeServiceFiles } from "./serve-svelte.mjs";
import { makeUiProject } from "./testkit.mjs";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function mergeConfig(defaults, overrides) {
  const out = { ...defaults };
  for (const [key, value] of Object.entries(overrides)) {
    const current = out[key];
    if (Array.isArray(current) && Array.isArray(value)) out[key] = [...current, ...value];
    else if (isObj(current) && isObj(value)) out[key] = mergeConfig(current, value);
    else out[key] = value;
  }
  return out;
}
const fakeVite = { mergeConfig };
const names = (config) => config.plugins.map((p) => p.name);
const posix = (file) => file.split(path.sep).join("/");
const svelteProject = (raw = {}, files = {}) => makeUiProject({ raw: { framework: "svelte", ...raw }, files });
const kitPlugins = () =>
  Promise.resolve([
    { name: SVELTE_PLUGIN },
    { name: "vite-plugin-svelte:compile" },
    { name: "vite-plugin-sveltekit-setup" },
    { name: "vite-plugin-sveltekit-guard" },
  ]);
const opts = (plugins, loadSveltePlugin) => ({ loaded: { config: { plugins } }, port: 0, host: IPV4_LOOPBACK, loadSveltePlugin });

test("svelte state.ts: макет — a.svelte; _part.svelte и x.test.svelte макетами не считаются", { skip: !process.features.typescript && "нет встроенной обрезки типов в этом node" }, async () => {
  const f = svelteProject();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-svelte-state-"));
  try {
    fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
    fs.writeFileSync(path.join(dir, "state.ts"), renderState(f.project, "svelte"));
    const mod = await import(pathToFileURL(path.join(dir, "state.ts")).href);
    const keys = ["../servers/a.svelte", "../servers/_part.svelte", "../servers/x.test.svelte", "../servers/a.tsx"];
    assert.deepEqual(keys.map((key) => mod.mockName(key)), ["servers/a", null, null, null]);
    assert.deepEqual(mod.routeOf("/servers/a", "/"), { route: "servers/a", key: "../servers/a.svelte" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    f.cleanup();
  }
});

test("svelte entry.ts: glob .svelte без _* и *.test.*, mount в #app, data-ui-ready после монтирования", () => {
  const f = svelteProject();
  try {
    const entry = renderSvelteEntry(f.project);
    const needles = ['"../*/*.svelte"', '"!../*/_*.svelte"', '"!../*/*.test.svelte"', 'document.getElementById("app")', "data-ui-missing"];
    assert.deepEqual(needles.filter((needle) => !entry.includes(needle)), []);
    assert.match(entry, /mount\(Mock, [^\n]*\);\n\s*flushSync\(\);\n\s*document\.documentElement\.setAttribute\("data-ui-ready", ""\);/, "mount -> flushSync -> готовность");
  } finally {
    f.cleanup();
  }
});

test("svelte: wrapper = null — entry монтирует макет без обёртки, wrapper.svelte и root.svelte нет", () => {
  const f = svelteProject();
  try {
    const written = writeServiceFiles(f.project).map((file) => posix(path.relative(f.project.uiLocal, file))).sort();
    assert.deepEqual(written, ["_ui/entry.ts", "_ui/local.css", "_ui/state.ts", "index.html"]);
    const entry = fs.readFileSync(path.join(f.project.uiLocal, "_ui", "entry.ts"), "utf8");
    assert.ok(entry.includes("mount(Mock, { target, intro: false });"));
    assert.ok(!entry.includes("root.svelte"));
    assert.ok(fs.readFileSync(path.join(f.project.uiLocal, "index.html"), "utf8").includes('<div id="app"></div>'));
  } finally {
    f.cleanup();
  }
});

test("svelte: wrapper — копия wrapper.svelte побайтно, root.svelte оборачивает макет, entry монтирует Root", () => {
  const wrapperText = "<script>\r\n  let { children } = $props();\r\n</script>\r\n{@render children()} <!-- ёжик -->\r\n";
  const f = svelteProject({ wrapper: "wrapper.svelte" }, { "ui/wrapper.svelte": wrapperText });
  try {
    writeServiceFiles(f.project);
    const ui = path.join(f.project.uiLocal, "_ui");
    assert.equal(fs.readFileSync(path.join(ui, "wrapper.svelte"), "utf8"), wrapperText);
    assert.ok(fs.readFileSync(path.join(ui, "root.svelte"), "utf8").includes("<Wrapper><Mock /></Wrapper>"));
    assert.ok(fs.readFileSync(path.join(ui, "entry.ts"), "utf8").includes("mount(Root, { target, props: { mock: Mock }, intro: false });"));
    writeServiceFiles({ ...f.project, wrapper: null });
    assert.equal(fs.existsSync(path.join(ui, "root.svelte")), false, "без wrapper старый root.svelte удалён");
  } finally {
    f.cleanup();
  }
});

test("svelte: SvelteKit — плагины kit выкинуты, vite-plugin-svelte из sveltekit() остаётся один, $lib -> src/lib", async () => {
  const f = svelteProject({ dropVitePlugins: ["drop-me"] });
  try {
    const loadSveltePlugin = async () => assert.fail("svelte() не нужен: он уже есть в sveltekit()");
    const config = await buildViteConfig(fakeVite, f.project, opts([kitPlugins(), { name: "drop-me" }, { name: "keep" }], loadSveltePlugin));
    assert.deepEqual(names(config), [SVELTE_PLUGIN, "vite-plugin-svelte:compile", "keep", "harness-ui:pages"]);
    assert.equal(config.resolve.alias.$lib, posix(path.join(f.project.frontRoot, "src", "lib")));
  } finally {
    f.cleanup();
  }
});

test("svelte: в плагинах проекта svelte() нет — ставится svelte() проекта с configFile: false", async () => {
  const f = svelteProject();
  try {
    const seen = [];
    const loadSveltePlugin = async () => (inline) => (seen.push(inline), [{ name: SVELTE_PLUGIN }, { name: "vite-plugin-svelte:compile" }]);
    const config = await buildViteConfig(fakeVite, f.project, opts([{ name: "keep" }], loadSveltePlugin));
    assert.deepEqual(names(config), [SVELTE_PLUGIN, "vite-plugin-svelte:compile", "keep", "harness-ui:pages"]);
    assert.deepEqual(seen, [{ configFile: false }]);
  } finally {
    f.cleanup();
  }
});

test("svelte: svelte.config.js во фронте — vite-plugin-svelte проекта заменён на svelte({ configFile: <он> })", async () => {
  const f = svelteProject();
  try {
    const configFile = path.join(f.project.frontRoot, "svelte.config.js");
    fs.writeFileSync(configFile, "export default {};\n");
    const seen = [];
    const loadSveltePlugin = async () => (inline) => (seen.push(inline), { name: SVELTE_PLUGIN, fresh: true });
    const config = await buildViteConfig(fakeVite, f.project, opts([{ name: SVELTE_PLUGIN }, { name: "vite-plugin-svelte:compile" }], loadSveltePlugin));
    assert.deepEqual(names(config), [SVELTE_PLUGIN, "harness-ui:pages"]);
    assert.equal(config.plugins[0].fresh, true);
    assert.deepEqual(seen, [{ configFile }]);
  } finally {
    f.cleanup();
  }
});

test("svelte: нет @sveltejs/vite-plugin-svelte в node_modules проекта — UiError 2 с каталогом", async () => {
  const f = svelteProject();
  try {
    await assert.rejects(
      () => buildViteConfig(fakeVite, f.project, opts([])),
      (err) => err instanceof UiError && err.code === 2 && err.message.includes("@sveltejs/vite-plugin-svelte не найден"),
    );
  } finally {
    f.cleanup();
  }
});

test("svelte startServerWith: служебные файлы svelte записаны, конфиг vite — без kit, root = .ui-local", async () => {
  const f = svelteProject();
  const created = [];
  const vite = {
    mergeConfig,
    loadConfigFromFile: async () => ({ config: { plugins: [kitPlugins()] } }),
    createServer: async (config) => (created.push(config), { listen: async () => {}, close: async () => {} }),
  };
  try {
    const server = await startServerWith(vite, f.project);
    await server.stop();
    assert.ok(fs.existsSync(path.join(f.project.uiLocal, "_ui", "entry.ts")));
    assert.deepEqual(names(created[0]), [SVELTE_PLUGIN, "vite-plugin-svelte:compile", "harness-ui:pages"]);
    assert.equal(created[0].root, f.project.uiLocal);
  } finally {
    f.cleanup();
  }
});
