// page.test.mjs — page build: страница среза из run.json (harness-iqoo.5). Лёгкие тесты: диск только во временных каталогах.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { ZOOM_CSS, ZOOM_IMG_ATTRS, ZOOM_TAIL } from "./compare.mjs";

import { USAGE, buildSlicePage, cli, runPage, validateRun } from "./page.mjs";
import { UiError, loadProject } from "./project.mjs";
import { makeProjectsDir, makeRepo } from "./testkit.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUN = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures", "run.json"), "utf8"));
const MAP_TEXT = fs.readFileSync(path.join(HERE, "fixtures", "product-map.md"), "utf8");

const clone = (v) => JSON.parse(JSON.stringify(v));
const count = (text, part) => text.split(part).length - 1;
const allShots = (run) => run.scenarios.flatMap((s) => s.steps.map((st) => st.shot)).filter(Boolean);
const imagesFor = (run, size) => new Map(allShots(run).map((s) => [s, Buffer.alloc(size, 1)]));

function step(n, status, extra = {}) {
  return { kind: "when", text: `шаг ${n}`, status, shot: `shots/01-${String(n).padStart(2, "0")}-s.png`, ...extra };
}

test("fixture_page_has_summary_scenarios_shots_map", () => {
  const { html, shown, total } = buildSlicePage({ run: RUN, images: imagesFor(RUN, 1000), mapText: MAP_TEXT });
  assert.deepEqual(RUN.summary.filter((line) => !html.includes(line)), [], "в странице нет строк итога");
  assert.ok(html.includes("Главная после входа") && html.includes("пройден"));
  assert.ok(html.includes("Фильтр по статусу") && html.includes("не пройден"));
  assert.ok(html.includes("в списке остались заявки в статусе «Черновик»"));
  assert.equal(count(html, "data:image/png;base64,"), 5);
  assert.ok(html.includes("Карта продукта после обхода") && html.includes("## Фича: Главная"));
  assert.deepEqual([shown, total], [5, 5]);
  assert.ok(!html.includes("Выборка ключевых кадров"));
  assert.ok(!/<script[^>]*\ssrc=/i.test(html) && !html.includes('src="http') && !html.includes('href="http'));
});

test("big_set_fits_16mb_with_sample_note", () => {
  const run = clone(RUN);
  run.scenarios = [{ feature: "Ф", title: "Большой", status: "passed", steps: Array.from({ length: 12 }, (_, i) => step(i + 1, "passed")) }];
  const { html, shown } = buildSlicePage({ run, images: imagesFor(run, 1_500_000), mapText: MAP_TEXT });
  assert.ok(Buffer.byteLength(html) <= 16_000_000);
  assert.ok(html.includes("Выборка ключевых кадров"));
  assert.ok(shown > 0 && shown < 12);
  assert.equal(count(html, "data:image/png;base64,"), shown);
  assert.ok(html.includes(ZOOM_TAIL));
});

test("sample_priority_failed_and_last", () => {
  const run = clone(RUN);
  run.scenarios = [
    {
      feature: "Ф",
      title: "Падает",
      status: "failed",
      note: "n",
      steps: [step(1, "passed"), step(2, "failed", { note: "x" }), step(3, "passed"), step(4, "passed")],
    },
  ];
  const { html, shown } = buildSlicePage({ run, images: imagesFor(run, 30_000), mapText: { missing: "нет" }, maxBytes: 100_000 });
  assert.equal(shown, 2);
  assert.ok(Buffer.byteLength(html) <= 100_000);
  assert.equal(count(html, "data:image/png;base64,"), 2);
  assert.ok(html.includes('alt="шаг 2"') && html.includes('alt="шаг 4"'));
  assert.ok(!html.includes('alt="шаг 1"') && !html.includes('alt="шаг 3"'));
});

test("text_is_escaped", () => {
  const run = clone(RUN);
  run.summary[0] = "<script>alert(1)</script>";
  const { html } = buildSlicePage({ run, images: new Map(), mapText: MAP_TEXT });
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(!html.includes("<script>alert"));
  assert.equal(count(html, "<script"), 1);
});

test("userinfo_stripped", () => {
  const run = clone(RUN);
  const hostAndPath = "dev.example.test/x";
  run.scenarios[1].note = `открыт https://dev:pw@${hostAndPath}`;
  const { html } = buildSlicePage({ run, images: new Map(), mapText: `см. https://a:b@${hostAndPath}` });
  assert.ok(html.includes("https://dev.example.test/x"));
  assert.ok(!html.includes("dev:pw@") && !html.includes("a:b@"));
});

test("validate_run_errors", () => {
  const msg = (mut) => {
    const run = clone(RUN);
    mut(run);
    try {
      validateRun(run);
    } catch (err) {
      assert.ok(err instanceof UiError && err.code === 2);
      return err.message;
    }
    return assert.fail("ожидалась ошибка");
  };
  assert.deepEqual(validateRun(clone(RUN)), RUN);
  assert.match(msg((r) => (r.scenarios[0].steps[1].shot = "shots/1-1-x.png")), /scenarios\[0\]\.steps\[1\]\.shot/);
  assert.match(msg((r) => (r.summary = r.summary.slice(0, 4))), /summary/);
  assert.match(msg((r) => delete r.scenarios[1].note), /scenarios\[1\]\.note/);
});

function demoKit({ withMap = true } = {}) {
  const repo = makeRepo();
  const projects = makeProjectsDir({
    demo: {
      name: "demo",
      match: { remotes: ["example.invalid/harness/ui-fixture"] },
      frontDir: "app",
      ...(withMap ? { productMap: { from: "repo", path: "docs/product-map.md" } } : {}),
    },
  });
  if (withMap) {
    fs.mkdirSync(path.join(repo.root, "docs"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, "docs", "product-map.md"), MAP_TEXT);
  }
  const ctx = { cwd: repo.root, projectsDir: projects.dir };
  const project = loadProject({ ...ctx, name: "demo" });
  const taskDir = path.join(project.uiLocal, "demo-1");
  fs.mkdirSync(path.join(taskDir, "shots"), { recursive: true });
  fs.writeFileSync(path.join(taskDir, "run.json"), JSON.stringify(RUN));
  for (const s of allShots(RUN)) fs.writeFileSync(path.join(taskDir, s), Buffer.alloc(1000, 1));
  return {
    ctx,
    project,
    taskDir,
    cleanup: () => {
      projects.cleanup();
      repo.cleanup();
    },
  };
}

test("missing_shot_file_warns", async () => {
  const kit = demoKit();
  try {
    fs.rmSync(path.join(kit.taskDir, "shots/01-03-header.png"));
    const warns = [];
    const res = await runPage(kit.project, { task: "demo-1" }, { warn: (m) => warns.push(m) });
    const html = fs.readFileSync(res.file, "utf8");
    assert.equal(res.file, path.join(kit.taskDir, "page.html"));
    assert.ok(html.includes("снимка нет: shots/01-03-header.png"));
    assert.ok(warns.length > 0);
    assert.deepEqual([res.shown, res.total], [4, 5]);
  } finally {
    kit.cleanup();
  }
});

test("cli_build_codes", async () => {
  const kit = demoKit();
  try {
    const out = [];
    const deps = { write: (t) => out.push(t), warn: () => {} };
    const ctx = { ...kit.ctx, deps };
    const argv = ["build", "--task", "demo-1", "--project", "demo"];
    assert.equal(await cli(argv, ctx), 0);
    assert.ok(fs.existsSync(path.join(kit.taskDir, "page.html")));
    assert.match(out.join(""), /Страница: \d+ байт, снимков 5 из 5/);

    const code2 = (e) => e instanceof UiError && e.code === 2;
    await assert.rejects(cli(["build", "--task", "demo-2", "--project", "demo"], ctx), code2);
    await assert.rejects(cli(["build", "--project", "demo"], ctx), (e) => code2(e) && e.message.includes(USAGE));

    fs.writeFileSync(path.join(kit.taskDir, "run.json"), JSON.stringify({ ...RUN, bead: "other" }));
    await assert.rejects(cli(argv, ctx), code2);
  } finally {
    kit.cleanup();
  }
});

test("cli_build_without_product_map", async () => {
  const kit = demoKit({ withMap: false });
  try {
    const deps = { write: () => {} };
    assert.equal(await cli(["build", "--task=demo-1", "--project", "demo"], { ...kit.ctx, deps }), 0);
    assert.ok(fs.readFileSync(path.join(kit.taskDir, "page.html"), "utf8").includes("Карты продукта нет"));
  } finally {
    kit.cleanup();
  }
});

test("zoom_hook_on_every_img_one_overlay", () => {
  const { html } = buildSlicePage({ run: RUN, images: imagesFor(RUN, 1000), mapText: MAP_TEXT });
  const imgs = [...html.matchAll(/<img [^>]*>/g)];
  assert.equal(imgs.length, 5);
  assert.deepEqual(imgs.filter((m) => !m[0].includes(ZOOM_IMG_ATTRS)).map((m) => m[0]), [], "у <img> нет хука увеличения");
  assert.equal(count(html, 'id="zoom"'), 1);
  assert.equal(count(html, "<script"), 1);
  assert.ok(!/<script[^>]*\ssrc=/i.test(html));
  assert.ok(html.includes(ZOOM_TAIL));
  assert.match(html, /<div class="zoom" id="zoom"[^>]* hidden>/);
  assert.ok(html.indexOf('id="zoom"') > html.lastIndexOf("<img "));
  assert.ok(!html.includes("data:image", html.indexOf("<script>")));
  assert.ok(html.includes(ZOOM_CSS) && html.includes("--soft: var(--card)"));
  assert.match(html, /\.step img\[data-zoom\] \{[^}]*cursor: zoom-in/);
  assert.ok(html.includes("Клик по снимку открывает его в натуральном размере; Esc или клик по фону закрывает."));
});

test("zoom_script_keyboard_and_click_in_vm", () => {
  const { html } = buildSlicePage({ run: RUN, images: imagesFor(RUN, 1000), mapText: MAP_TEXT });
  const js = html.slice(html.indexOf("<script>") + 8, html.indexOf("</script>"));
  const handlers = {};
  const classes = new Set();
  let child = null;
  const body = {
    textContent: "", scrollTop: 0, scrollLeft: 0, clientWidth: 100, clientHeight: 100,
    appendChild(el) { child = el; }, focus() {},
  };
  const cap = { textContent: "" };
  const closeBtn = { focus() {} };
  const zoom = {
    hidden: true,
    querySelector: (sel) => ({ ".zoom-body": body, ".zoom-cap": cap, ".zoom-close": closeBtn })[sel],
  };
  let focused = 0;
  const hit = (s) => s === "img[data-zoom]";
  const img = { alt: "шаг 1", src: "data:image/png;base64,AAAA", currentSrc: "", focus() { focused++; }, matches: hit, closest: (s) => (hit(s) ? img : null) };
  const document = {
    documentElement: { classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) } },
    getElementById: () => zoom,
    createElement: () => ({}),
    addEventListener: (type, fn) => { handlers[type] = fn; },
    activeElement: null,
  };
  const ev = (key, target) => ({ key, target, repeat: false, shiftKey: false, preventDefault() {} });
  vm.runInNewContext(js, { document });

  handlers.keydown(ev("Enter", img));
  assert.equal(zoom.hidden, false);
  assert.equal(cap.textContent, "шаг 1");
  assert.equal(child.src, img.src);
  assert.ok(classes.has("zoomed"));
  handlers.keydown(ev("Escape", body));
  assert.equal(zoom.hidden, true);
  assert.ok(!classes.has("zoomed"));
  assert.equal(focused, 1);
  handlers.keydown(ev(" ", img));
  assert.equal(zoom.hidden, false);
  handlers.keydown(ev("Escape", body));
  handlers.click({ target: img });
  assert.equal(zoom.hidden, false);
});
