// Тесты compare.mjs: npm --prefix harness/ui test
// Всё пишется во временный каталог ОС (makeRepo) и убирается в finally.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";

import { MAX_BYTES, USAGE, buildPage, cli, defaultLabels, pageName, parseArgs, run, screenName } from "./compare.mjs";
import { shotPlan, uiLocalPaths } from "./layout.mjs";
import { UiError, loadProject } from "./project.mjs";
import { FIXTURE_PROJECTS, git, makeRepo } from "./testkit.mjs";

const UI_DIR = import.meta.dirname;

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

const entry = ({ file, width, theme, state = null }) => ({
  file,
  preset: file.replace(/\.png$/, ""),
  state,
  width,
  height: 900,
  theme,
});
const PLAN = [
  entry({ file: "1440-light.png", width: 1440, theme: "light" }),
  entry({ file: "1440-dark.png", width: 1440, theme: "dark" }),
  entry({ file: "400-light.png", width: 400, theme: "light" }),
  entry({ file: "1440-light-empty.png", width: 1440, theme: "light", state: "empty" }),
  entry({ file: "1440-light-loading.png", width: 1440, theme: "light", state: "loading" }),
  entry({ file: "1440-light-error.png", width: 1440, theme: "light", state: "error" }),
  entry({ file: "1440-light-offline.png", width: 1440, theme: "light", state: "offline" }),
];

/** Колонка страницы: те же снимки под разными подписями. */
const column = ({ label, files, source = label, image = PNG }) => ({
  label,
  source,
  images: Object.fromEntries(files.map((file) => [file, image])),
});

const count = (text, part) => text.split(part).length - 1;
const headings = (html) => [...html.matchAll(/<h2>(.*?)<\/h2>/g)].map((m) => m[1]);
const captions = (html) => [...html.matchAll(/<figcaption>(.*?)<\/figcaption>/g)].map((m) => m[1]);
const cssOf = (html) => html.slice(html.indexOf("<style>") + "<style>".length, html.indexOf("</style>"));
const scriptOf = (html) => html.slice(html.indexOf("<script>") + "<script>".length, html.indexOf("</script>"));

/** Число `{` минус `}` до позиции: 0 — правило стоит вне @media. */
const depthAt = (css, pos) => count(css.slice(0, pos), "{") - count(css.slice(0, pos), "}");

/** Текст блока, открытого первой `{` после start, вместе со вложенными. */
function blockAfter(css, start) {
  const open = css.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === "{") depth++;
    if (css[i] === "}" && --depth === 0) return css.slice(open, i + 1);
  }
  throw new Error("блок не закрыт");
}

/** Временный репозиторий + проект my-app; убирается в finally. */
async function withProject(fn) {
  const repo = makeRepo();
  try {
    const project = loadProject({ cwd: repo.root, name: "my-app", projectsDir: FIXTURE_PROJECTS });
    return await fn(project, repo);
  } finally {
    repo.cleanup();
  }
}

/** Кладёт PNG в <shots>/<slug>/. files — имена (PNG) или { имя: Buffer }. */
function putShots(project, slug, files = shotPlan(project).map((e) => e.file)) {
  const dir = path.join(uiLocalPaths(project).shots, slug);
  fs.mkdirSync(dir, { recursive: true });
  const entries = Array.isArray(files) ? files.map((name) => [name, PNG]) : Object.entries(files);
  for (const [name, data] of entries) fs.writeFileSync(path.join(dir, name), data);
  return dir;
}

const refuses = (promise, pattern, code = 2) =>
  assert.rejects(promise, (err) => {
    assert.ok(err instanceof UiError, `не UiError: ${err}`);
    assert.equal(err.code, code, err.message);
    assert.match(err.message, pattern);
    return true;
  });

const throwsUi = (fn, pattern, code = 2) =>
  assert.throws(fn, (err) => {
    assert.ok(err instanceof UiError, `не UiError: ${err}`);
    assert.equal(err.code, code, err.message);
    assert.match(err.message, pattern);
    return true;
  });

test("предел страницы — 16 000 000 байт", () => {
  assert.equal(MAX_BYTES, 16_000_000);
});

test("defaultLabels: Вариант A…, Макет/Финал, больше 26 — код 2", () => {
  assert.deepEqual(defaultLabels("variants", 3), ["Вариант A", "Вариант B", "Вариант C"]);
  const all = defaultLabels("variants", 26);
  assert.equal(all.length, 26);
  assert.equal(all[25], "Вариант Z");
  assert.deepEqual(defaultLabels("pair", 2), ["Макет", "Финал"]);
  throwsUi(() => defaultLabels("variants", 27), /26/);
  throwsUi(() => defaultLabels("pair", 3), /ровно два/);
  throwsUi(() => defaultLabels("side", 2), /неизвестен/);
});

test("parseArgs: режим, каталоги, --label в двух формах", () => {
  assert.deepEqual(parseArgs(["variants", "users-a", "users-b"]), {
    mode: "variants",
    dirs: ["users-a", "users-b"],
    labels: {},
  });
  assert.deepEqual(parseArgs(["pair", "users-b", "users-final"]).dirs, ["users-b", "users-final"]);
  // обе формы, в любом месте после режима, деление по первому «=», подпись обрезается
  const parsed = parseArgs([
    "variants",
    "--label",
    "users-b=Компактный",
    "users-a",
    "--label=users-a=  Ширина = 2  ",
    "users-b",
  ]);
  assert.deepEqual(parsed.dirs, ["users-a", "users-b"]);
  assert.deepEqual(parsed.labels, { "users-b": "Компактный", "users-a": "Ширина = 2" });
});

const BAD_ARGS = [
    [[], /variants или pair/],
    [["variants", "a"], /от двух/],
    [["pair", "a", "b", "c"], /ровно два/],
    [["side", "a", "b"], /variants или pair/],
    [["variants", "a", "b", "--x"], /Неизвестный флаг «--x»\./],
    [["variants", "a", "b", "-x"], /Неизвестный флаг «-x»\./],
    [["variants", "a", "b", "--label", "a"], /нет «=»/],
    [["variants", "a", "b", "--label", "=X"], /пустой каталог/],
    [["variants", "a", "b", "--label", "a="], /пустая подпись/],
    [["variants", "a", "b", "--label", "a=   "], /пустая подпись/],
    [["variants", "a", "b", "--label"], /После --label/],
    [["variants", "a", "b", "--label="], /нет «=»/],
    [["variants", "a", "b", "--label", "a=X", "--label=a=Y"], /указан дважды/],
];
BAD_ARGS.forEach(([argv, pattern]) => {
  test(`parseArgs: отказ разбора — код 2 — ${argv.join(" ")}`, () => {
    throwsUi(() => parseArgs(argv), pattern);
  });
});

test("parseArgs: отказ разбора — справка в тексте", () => {
  // справка — в тексте отказа о неверном вызове
  throwsUi(() => parseArgs([]), new RegExp(USAGE.split("\n")[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("buildPage самодостаточна: один инлайн-скрипт, ни внешних ссылок, ни style=", () => {
  const html = buildPage({
    mode: "variants",
    columns: [column({ label: "Вариант A", files: ["1440-light.png"] }), column({ label: "Вариант B", files: ["1440-light.png"] })],
    plan: PLAN,
  });
  const bannedInHtml = ["<link", "http://", "https://", "url(", "@import", " style="].filter((banned) => html.includes(banned));
  assert.deepEqual(bannedInHtml, [], "в странице есть запрещённое");
  // скрипт ровно один и без src; сеть и модальные окна артефакта недоступны
  assert.equal(count(html, "<script"), 1);
  assert.ok(html.includes("<script>"), "скрипт инлайновый, без атрибутов");
  assert.ok(!/<script[^>]*\ssrc=/i.test(html), "у скрипта нет src");
  assert.ok(!html.includes('src="http'), "внешних src нет");
  const js = scriptOf(html);
  const bannedInJs = ["fetch(", "XMLHttpRequest", "import(", "alert(", "confirm(", "prompt(", "WebSocket", "sendBeacon", "location"].filter((banned) => js.includes(banned));
  assert.deepEqual(bannedInJs, [], "в скрипте есть запрещённое");
  new vm.Script(js); // синтаксис скрипта валиден
  const absent = ['<meta charset="utf-8">', 'name="viewport"', "<style>", 'lang="ru"', "<!doctype html>"].filter((wanted) => !html.includes(wanted));
  assert.deepEqual(absent, [], "в странице нет нужного");
  assert.equal(count(html, "data:image/png;base64,"), 2);
  assert.ok(html.includes("grid-template-columns: repeat(2, minmax(0, 1fr))"), "число колонок — в <style>");
});

test("увеличение по клику: хук у каждой img, оверлей и скрипт по одному, картинка не дублируется", () => {
  const files = ["1440-light.png", "1440-dark.png", "400-light.png"];
  const html = buildPage({
    mode: "variants",
    columns: [column({ label: "Вариант A", files }), column({ label: "Вариант B", files: files.slice(0, 2) })],
    plan: PLAN,
  });
  const imgs = [...html.matchAll(/<img [^>]*>/g)].map((m) => m[0]);
  assert.equal(imgs.length, 5);
  const hookless = imgs.flatMap((tag) => [" data-zoom", 'tabindex="0"', 'role="button"'].filter((hook) => !tag.includes(hook)).map((hook) => `${tag}: нет «${hook}»`));
  assert.deepEqual(hookless, [], "у <img> нет хука");
  // оверлей без своей <img>: картинку в него кладёт скрипт, берёт src нажатой — файл не растёт на снимок
  assert.equal(count(html, "<img "), 5);
  assert.equal(count(html, "data:image/png;base64,"), 5);
  assert.equal(count(html, PNG.toString("base64")), 5);
  const overhead = Buffer.byteLength(html) - 5 * Buffer.byteLength(`data:image/png;base64,${PNG.toString("base64")}`);
  assert.ok(overhead < 20_000, `оверлей и скрипт раздули страницу: ${overhead} байт без снимков`);

  assert.equal(count(html, 'id="zoom"'), 1);
  assert.equal(count(html, 'class="zoom-close"'), 1);
  assert.equal(count(html, 'class="zoom-body"'), 1);
  assert.equal(count(html, "<script>"), 1);
  assert.equal(count(html, "</script>"), 1);
  assert.ok(html.indexOf('id="zoom"') < html.indexOf("<script>"), "оверлей раньше скрипта, который его ищет");
  assert.ok(/<div class="zoom" id="zoom"[^>]* hidden>/.test(html), "оверлей скрыт до клика");

  const js = scriptOf(html);
  const missingInJs = ['"click"', '"keydown"', '"Escape"', '"Enter"', '" "', "closest(", "currentSrc", "img[data-zoom]"].filter((wanted) => !js.includes(wanted));
  assert.deepEqual(missingInJs, [], "в скрипте нет нужного");
  assert.ok(!html.includes("data:image", html.indexOf("<script>")), "в скрипте и после него нет data:URI");

  const css = cssOf(html);
  assert.match(css, /\.cell img\[data-zoom\] \{[^}]*cursor: zoom-in/);
  assert.match(css, /\.zoom-body \{[^}]*overflow: auto/, "прокрутка по обеим осям");
  assert.match(css, /\.zoom-body img \{[^}]*max-width: none/, "натуральный размер");
  assert.match(css, /\.zoom\[hidden\] \{ display: none/);
  assert.match(css, /\.zoom-bar \{[^}]*var\(--soft\)/, "оверлей берёт токены темы");
  assert.match(css, /\.zoom-close \{[^}]*var\(--fg\)/);
  assert.match(css, /\.cell img\[data-zoom\]:focus-visible/, "у фокусируемой картинки есть кольцо");
});

test("тема: data-theme побеждает системную в обе стороны", () => {
  const html = buildPage({ mode: "pair", columns: [column({ label: "Макет", files: ["a.png"] }), column({ label: "Финал", files: ["a.png"] })] });
  const css = cssOf(html);

  const light = css.indexOf(':root, :root[data-theme="light"]');
  assert.ok(light >= 0, "нет светлого блока");
  assert.equal(depthAt(css, light), 0, "светлый блок вне @media");
  const dark = css.indexOf(':root[data-theme="dark"]');
  assert.ok(dark >= 0, "нет тёмного блока");
  assert.equal(depthAt(css, dark), 0, "тёмный блок вне @media");
  assert.ok(dark > light, "явный тёмный — после светлого");

  const media = css.indexOf("@media (prefers-color-scheme: dark)");
  assert.ok(media >= 0, "нет системной тёмной темы");
  assert.equal(depthAt(css, media), 0);
  assert.ok(blockAfter(css, media).includes(':root:not([data-theme="light"])'), "системная тёмная не должна бить явную светлую");
  assert.ok(dark > media, "явный тёмный — после системного, при равной специфичности он побеждает");

  // декларации: в имени медиа-условия prefers-color-scheme тот же текст, его не считаем
  assert.equal((css.match(/(?<![-\w])color-scheme: dark/g) ?? []).length, 2);
  assert.equal(count(css, "--bg: #0d1117"), 2);
  assert.ok(!css.includes("color-scheme: light dark"), "общий color-scheme убирает выбор темы");
  const body = css.match(/(?:^|\n)body \{[^}]*\}/);
  assert.ok(body && body[0].includes("background: var(--bg)"), "у body явный фон");
});

test("400px: одна колонка, картинка не шире ячейки", () => {
  const css = cssOf(
    buildPage({ mode: "variants", columns: [column({ label: "Вариант A", files: ["a.png"] }), column({ label: "Вариант B", files: ["a.png"] })] }),
  );
  const media = css.indexOf("@media (max-width: 720px)");
  assert.ok(media >= 0, "нет правила для узкого экрана");
  assert.ok(blockAfter(css, media).includes("grid-template-columns: 1fr"), "на узком экране одна колонка");
  assert.ok(css.includes("minmax(0, 1fr)"), "колонка сетки не растёт от картинки");
  assert.match(css, /\.cell \{[^}]*min-width: 0/);
  assert.match(css, /img \{[^}]*max-width: 100%[^}]*height: auto/);
  assert.ok(css.includes("overflow-wrap: anywhere"), "длинные подписи переносятся");
});

test("строки: план, затем по алфавиту; заголовки человеческие", () => {
  const files = [
    "z-extra.png",
    "1440-light-offline.png",
    "b-extra.png",
    "1440-light-error.png",
    "400-light.png",
    "1440-light-loading.png",
    "1440-dark.png",
    "1440-light-empty.png",
    "1440-light.png",
  ];
  const html = buildPage({
    mode: "variants",
    columns: [column({ label: "Вариант A", files }), column({ label: "Вариант B", files: files.slice(0, 3) })],
    plan: PLAN,
  });
  assert.deepEqual(headings(html), [
    "1440 px · светлая",
    "1440 px · тёмная",
    "400 px · светлая",
    "1440 px · светлая · пусто",
    "1440 px · светлая · загрузка",
    "1440 px · светлая · ошибка",
    "1440 px · светлая · offline",
    "b-extra",
    "z-extra",
  ]);
  // строка плана без единого снимка не показывается
  const only = buildPage({
    mode: "pair",
    columns: [column({ label: "Макет", files: ["400-light.png"] }), column({ label: "Финал", files: ["400-light.png"] })],
    plan: PLAN,
  });
  assert.deepEqual(headings(only), ["400 px · светлая"]);
});

test("нет снимка: пропуск в колонке помечен, остальные картинки на месте", () => {
  const plan3 = ["1440-light.png", "1440-dark.png", "400-light.png"];
  const html = buildPage({
    mode: "variants",
    columns: [column({ label: "Вариант A", files: plan3 }), column({ label: "Вариант B", files: ["1440-light.png", "400-light.png"] })],
    plan: PLAN,
  });
  assert.equal(count(html, '<div class="none">нет снимка</div>'), 1);
  assert.equal(count(html, "data:image/png;base64,"), 5);
  assert.equal(headings(html).length, 3);
});

test("подпись, источник и заголовок экранируются", () => {
  const evil = "<img src=x onerror=1>";
  const html = buildPage({
    mode: "pair",
    columns: [column({ label: evil, files: ["a.png"], source: `s"<b>&'` }), column({ label: 'Финал "1"', files: ["a.png"] })],
  });
  assert.ok(html.includes("&lt;img src=x onerror=1&gt;"), "подпись экранирована");
  assert.ok(!html.includes("<img src=x"), "сырой тег не прошёл");
  assert.ok(!html.includes("<b>"), "источник в легенде экранирован");
  assert.ok(html.includes("&quot;&lt;b&gt;&amp;&#39;"), "источник — в легенде, экранированный");
  assert.ok(html.includes("Финал &quot;1&quot;"));
  // alt — атрибут в кавычках: кавычка из подписи не закрывает его
  const badAlts = [...html.matchAll(/<img alt="([^"]*)" src="data:/g)].filter((alt) => alt[1].includes("<"));
  assert.deepEqual(badAlts, []);
  assert.equal(count(html, "<img "), 2);
});

test("screenName: общий префикс без суффикса варианта; общего нет — пусто", () => {
  assert.equal(screenName(["connections-a", "connections-final"]), "connections");
  assert.equal(screenName(["ui-kit-a", "ui-kit-b"]), "ui-kit");
  assert.equal(screenName(["users-a", "users-abc"]), "users");
  assert.equal(screenName(["alpha", "beta"]), "");
  assert.equal(pageName("my-app", ["connections-a", "connections-final"]), "my-app · connections");
  assert.equal(pageName("my-app", ["alpha", "beta"]), "my-app");
});

test("buildPage: name — в <title> и <h1>, экранируется; без name — прежние заголовки", () => {
  const columns = [column({ label: "Макет", files: ["a.png"] }), column({ label: "Финал", files: ["a.png"] })];
  const named = buildPage({ mode: "pair", columns, name: "my-app · <b>&x" });
  assert.ok(named.includes("<title>my-app · &lt;b&gt;&amp;x — Макет и финал</title>"));
  assert.ok(named.includes("<h1>my-app · &lt;b&gt;&amp;x — Макет и финал</h1>"));
  assert.ok(!named.includes("<b>&x"));
  const plain = buildPage({ mode: "pair", columns });
  assert.ok(plain.includes("<title>Макет и финал: Макет, Финал</title>"));
  assert.ok(plain.includes("<h1>Макет и финал</h1>"));
});

test("run: экран в заголовке — общий префикс каталогов, без префикса — только проект", async () => {
  await withProject(async (project) => {
    putShots(project, "connections-a");
    putShots(project, "connections-final");
    putShots(project, "alpha");
    putShots(project, "beta");
    const same = fs.readFileSync((await run(project, { mode: "pair", dirs: ["connections-a", "connections-final"] })).file, "utf8");
    assert.ok(same.includes("<title>my-app · connections — Макет и финал</title>"));
    const other = fs.readFileSync((await run(project, { mode: "variants", dirs: ["alpha", "beta"] })).file, "utf8");
    assert.ok(other.includes("<title>my-app — Варианты рядом</title>"));
    assert.ok(other.includes("<h1>my-app — Варианты рядом</h1>"));
  });
});

test("buildPage: режим и число колонок — код 2", () => {
  const one = [column({ label: "Вариант A", files: ["a.png"] })];
  const three = ["a", "b", "c"].map((l) => column({ label: l, files: ["a.png"] }));
  throwsUi(() => buildPage({ mode: "variants", columns: one }), /от двух/);
  throwsUi(() => buildPage({ mode: "pair", columns: three }), /ровно два/);
  throwsUi(() => buildPage({ mode: "side", columns: three }), /неизвестен/);
});

test("больше maxBytes — UiError 1 с «предел», размером и тяжёлыми снимками", () => {
  const big = Buffer.alloc(3000, 7);
  const columns = [column({ label: "Вариант A", files: ["a.png", "b.png"], source: "users-a", image: big }), column({ label: "Вариант B", files: ["a.png"], source: "users-b", image: PNG })];
  throwsUi(
    () => buildPage({ mode: "variants", columns, maxBytes: 100 }),
    /Страница вышла 0,0 МБ \(\d+ байт\) при пределе 100 байт: артефакт её не примет\. Тяжелее всего: Вариант A \/ a\.png — 0,0 МБ; Вариант A \/ b\.png — 0,0 МБ; Вариант B \/ a\.png — 0,0 МБ\. Сократите набор: меньше каталогов или снимки без --states\./,
    1,
  );
  // предел включительно: ровно maxBytes проходит, на байт меньше — нет
  const okHtml = buildPage({ mode: "variants", columns });
  const size = Buffer.byteLength(okHtml);
  assert.equal(buildPage({ mode: "variants", columns, maxBytes: size }), okHtml);
  throwsUi(() => buildPage({ mode: "variants", columns, maxBytes: size - 1 }), /предел/, 1);
});

test("размер в тексте предела — мегабайты в странице, три самых тяжёлых из шести", () => {
  const heavy = Buffer.alloc(6_000_000, 1); // в странице base64: 8 000 000 байт
  const light = Buffer.alloc(300_000, 1);
  const columns = [
    column({ label: "Вариант A", files: ["a.png", "b.png"], source: "users-a", image: light }),
    { label: "Вариант B", source: "users-b", images: { "a.png": heavy, "b.png": light, "c.png": light } },
    column({ label: "Вариант C", files: ["a.png"], source: "users-c", image: light }),
  ];
  assert.throws(
    () => buildPage({ mode: "variants", columns, maxBytes: 5_000_000 }),
    (err) => {
      assert.ok(err instanceof UiError);
      assert.equal(err.code, 1);
      assert.match(err.message, /^Страница вышла 10,\d МБ \(\d+ байт\) при пределе 5000000 байт/);
      assert.ok(err.message.includes("Тяжелее всего: Вариант B / a.png — 8,0 МБ; Вариант A / a.png — 0,4 МБ; "), err.message);
      // 1 в размере страницы + 3 в перечне: остальные снимки не названы
      assert.equal((err.message.match(/ МБ/g) ?? []).length, 4, err.message);
      return true;
    },
  );
});

test("run variants: файл в .ui-local/compare, подписи A/B, легенда, git status пуст", async () => {
  await withProject(async (project, repo) => {
    const plan = shotPlan(project).map((e) => e.file);
    assert.equal(plan.length, 3);
    putShots(project, "users-a");
    putShots(project, "users-b");

    const { file, bytes } = await run(project, { mode: "variants", dirs: ["users-a", "users-b"] });
    assert.equal(file, path.join(uiLocalPaths(project).compare, "compare-variants-users-a--users-b.html"));
    assert.equal(bytes, fs.statSync(file).size);

    const html = fs.readFileSync(file, "utf8");
    assert.equal(Buffer.byteLength(html), bytes);
    assert.equal(count(html, "<img "), 6);
    assert.equal(count(html, "data:image/png;base64,"), 6);
    assert.deepEqual(headings(html), ["1440 px · светлая", "1440 px · тёмная", "400 px · светлая"]);
    assert.deepEqual(captions(html), ["Вариант A", "Вариант B", "Вариант A", "Вариант B", "Вариант A", "Вариант B"]);
    assert.ok(html.includes("<h1>my-app · users — Варианты рядом</h1>"));
    assert.ok(html.includes("<title>my-app · users — Варианты рядом</title>"));
    assert.ok(html.includes('<p class="src">Вариант A — users-a · Вариант B — users-b</p>'), "легенда");
    assert.deepEqual(captions(html).filter((caption) => caption.includes("users-")), [], "имя каталога — не в подписи");
    assert.ok(!html.replace(/<p class="src">.*?<\/p>/, "").includes("users-a"), "имя каталога — только в легенде");
    assert.equal(git(repo.root, "status", "--porcelain"), "", "нет изменений в git");
  });
});

test("run variants: снимки состояний показываются по плану", async () => {
  await withProject(async (project) => {
    const withStates = shotPlan(project, { states: true }).map((e) => e.file);
    putShots(project, "users-a", withStates);
    putShots(project, "users-b", withStates.slice(0, 3));
    const { file } = await run(project, { mode: "variants", dirs: ["users-a", "users-b"] });
    const html = fs.readFileSync(file, "utf8");
    assert.deepEqual(headings(html), [
      "1440 px · светлая",
      "1440 px · тёмная",
      "400 px · светлая",
      "1440 px · светлая · пусто",
      "1440 px · светлая · загрузка",
      "1440 px · светлая · ошибка",
    ]);
    assert.equal(count(html, '<div class="none">нет снимка</div>'), 3);
  });
});

test("run pair: Макет и Финал", async () => {
  await withProject(async (project) => {
    putShots(project, "users-b");
    putShots(project, "users-final");
    const { file } = await run(project, { mode: "pair", dirs: ["users-b", "users-final"] });
    assert.equal(path.basename(file), "compare-pair-users-b--users-final.html");
    const html = fs.readFileSync(file, "utf8");
    assert.ok(html.includes("<h1>my-app · users — Макет и финал</h1>"));
    assert.ok(html.includes("<title>my-app · users — Макет и финал</title>"));
    assert.ok(html.includes('<p class="meta">Макет, Финал</p>'), "подписи остаются в .meta");
    assert.deepEqual([...new Set(captions(html))], ["Макет", "Финал"]);
    assert.ok(html.includes('<p class="src">Макет — users-b · Финал — users-final</p>'));
  });
});

test("run: labels заменяют подпись; чужой ключ — код 2", async () => {
  await withProject(async (project) => {
    putShots(project, "users-a");
    putShots(project, "users-b");
    const { file } = await run(project, {
      mode: "variants",
      dirs: ["users-a", "users-b"],
      labels: { "users-b": "  Компактный  " },
    });
    const html = fs.readFileSync(file, "utf8");
    assert.deepEqual([...new Set(captions(html))], ["Вариант A", "Компактный"]);
    assert.ok(!html.includes("Вариант B"));
    assert.ok(html.includes("Компактный — users-b"), "легенда связывает подпись с каталогом");
    assert.equal(path.basename(file), "compare-variants-users-a--users-b.html", "подпись в имя файла не идёт");

    // сырой тег в подписи не проходит
    const xss = await run(project, { mode: "variants", dirs: ["users-a", "users-b"], labels: { "users-a": "<img src=x onerror=1>" } });
    const xssHtml = fs.readFileSync(xss.file, "utf8");
    assert.ok(xssHtml.includes("&lt;img src=x onerror=1&gt;"));
    assert.ok(!xssHtml.includes("<img src=x"));

    await refuses(
      run(project, { mode: "variants", dirs: ["users-a", "users-b"], labels: { nope: "X" } }),
      /«nope».*users-a, users-b/s,
    );
    await refuses(run(project, { mode: "variants", dirs: ["users-a", "users-b"], labels: { "users-a": "   " } }), /пустая подпись/);
  });
});

test("run: путь с разделителем берётся как есть", async () => {
  await withProject(async (project, repo) => {
    putShots(project, "users-a");
    const outside = path.join(repo.base, "elsewhere", "mock x");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "1440-light.png"), PNG);
    fs.writeFileSync(path.join(outside, "NOTES.PNG"), PNG); // расширение — без учёта регистра

    const { file } = await run(project, { mode: "pair", dirs: [outside, "users-a"] });
    assert.equal(path.dirname(file), uiLocalPaths(project).compare);
    assert.equal(path.basename(file), "compare-pair-mock-x--users-a.html", "метка — basename, лишнее заменено на «-»");
    const html = fs.readFileSync(file, "utf8");
    assert.ok(html.includes("Макет — mock x · Финал — users-a"), "в легенде — исходный basename");
    assert.ok(headings(html).includes("NOTES"), "незнакомый PNG в верхнем регистре");
  });
});

test("run: отказы кода 2", async () => {
  await withProject(async (project, repo) => {
    putShots(project, "users-a");
    putShots(project, "users-b");
    fs.mkdirSync(path.join(uiLocalPaths(project).shots, "empty"), { recursive: true });
    const onlyText = path.join(uiLocalPaths(project).shots, "texts");
    fs.mkdirSync(onlyText, { recursive: true });
    fs.writeFileSync(path.join(onlyText, "notes.txt"), "x");
    const aFile = path.join(repo.base, "just-a-file.txt");
    fs.writeFileSync(aFile, "x");
    const go = (dirs, mode = "variants") => run(project, { mode, dirs });

    await refuses(go(["users-a", "users-zz"]), /Каталога нет: .*users-zz.*shots <фича>\/<вариант>/);
    await refuses(go(["users-a", "empty"]), /В каталоге нет PNG: .*empty/);
    await refuses(go(["users-a", "texts"]), /В каталоге нет PNG/);
    await refuses(go(["users-a", ".."]), /Каталог «\.\.»/);
    await refuses(go(["users-a", "Users-A"]), /Каталог «Users-A»/);
    await refuses(go(["users-a", "users-a"]), /указан дважды/);
    await refuses(go(["users-a", path.join(uiLocalPaths(project).shots, "users-a")]), /указан дважды/);
    await refuses(go([aFile, "users-a"]), /Это не каталог/);
    await refuses(go(["users-a"]), /от двух/);
    await refuses(go(["users-a", "users-b", "empty"], "pair"), /ровно два/);
    await refuses(go(["users-a", "users-b"], "side"), /неизвестен/);
    await refuses(go(Array.from({ length: 27 }, (_, i) => `v${i}`)), /26/);
    assert.ok(!fs.existsSync(uiLocalPaths(project).compare), "при отказе страница не пишется");
  });
});

test("run: сверх предела — UiError 1, html не создан", async () => {
  await withProject(async (project) => {
    const huge = { "1440-light.png": Buffer.alloc(6_500_000, 1) };
    putShots(project, "users-a", huge);
    putShots(project, "users-b", huge);
    await refuses(run(project, { mode: "variants", dirs: ["users-a", "users-b"] }), /предел.*16000000 байт/s, 1);
    await refuses(
      run(project, { mode: "variants", dirs: ["users-a", "users-b"] }),
      /Вариант A \/ 1440-light\.png — 8,7 МБ; Вариант B \/ 1440-light\.png — 8,7 МБ/,
      1,
    );
    const dir = uiLocalPaths(project).compare;
    const written = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith(".html")) : [];
    assert.deepEqual(written, []);
  });
});

test("cli: путь и «Страница:», код 0", async () => {
  await withProject(async (project, repo) => {
    putShots(project, "users-a");
    putShots(project, "users-b");
    const r = spawnSync(
      process.execPath,
      [path.join(UI_DIR, "fixtures", "cli.mjs"), "compare", "variants", "users-a", "users-b", "--project", "my-app", "--label", "users-a=Широкий"],
      { cwd: repo.root, encoding: "utf8", windowsHide: true },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const lines = r.stdout.trimEnd().split(/\r?\n/);
    assert.equal(lines.length, 2, r.stdout);
    assert.ok(fs.existsSync(lines[0]), `нет файла ${lines[0]}`);
    assert.equal(lines[0], path.join(uiLocalPaths(project).compare, "compare-variants-users-a--users-b.html"));
    assert.match(lines[1], /^Страница: \d+ байт, колонок 2$/);
    assert.equal(Number(lines[1].match(/\d+/)[0]), fs.statSync(lines[0]).size);
    const html = fs.readFileSync(lines[0], "utf8");
    assert.ok(html.includes("Широкий"));
    assert.ok(!html.includes("Вариант A"), "подпись заменена");
    assert.equal(git(repo.root, "status", "--porcelain"), "");
  });
});

test("cli: неверный вызов — код 2, текст в stderr", async () => {
  await withProject(async (project, repo) => {
    putShots(project, "users-a");
    const badCalls = [["compare"], ["compare", "variants", "users-a"], ["compare", "variants", "users-a", "users-b", "--x"]];
    const results = badCalls.map((args) =>
      spawnSync(process.execPath, [path.join(UI_DIR, "fixtures", "cli.mjs"), ...args, "--project", "my-app"], {
        cwd: repo.root,
        encoding: "utf8",
        windowsHide: true,
      }),
    );
    assert.deepEqual(results.map((r) => r.status), [2, 2, 2], results.map((r) => r.stdout + r.stderr).join("\n"));
    assert.deepEqual(results.filter((r) => !/Использование:/.test(r.stderr)), []);
    assert.deepEqual(results.map((r) => r.stdout), ["", "", ""]);
    // ошибка на диске (нет каталога) — тоже код 2 и текст со следующим шагом
    const missing = spawnSync(process.execPath, [path.join(UI_DIR, "fixtures", "cli.mjs"), "compare", "pair", "users-a", "nope", "--project", "my-app"], {
      cwd: repo.root,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /Каталога нет: .*nope.*shots <фича>\/<вариант>/);
  });
});

test("cli в процессе: неверный вызов — UiError с кодом 2, process.exit не вызывается", async () => {
  await refuses(cli([]), /variants или pair/);
  await refuses(cli(["variants", "a", "--project"]), /После --project/);
  await withProject(async (_project, repo) => {
    await refuses(cli(["variants", "a", "b", "--project", "no_such_project"], { cwd: repo.root, projectsDir: FIXTURE_PROJECTS }), /не найден/);
  });
});

// Раскладка «по вариантам» (больше трёх каталогов): группы по ключу подписи до « · », по 2 снимка в ряд.
const NINE = ["a", "b", "c"].flatMap((key) =>
  ["Админ", "Субадмин", "Остальные"].map((state) => column({ label: `${key} · ${state}`, files: ["1440-light.png"] })),
);
const sections = (html) => [...html.matchAll(/<section class="group"[^>]*>([\s\S]*?)<\/section>/g)].map((m) => m[1]);

test("до трёх каталогов — рядом в одну строку, как раньше", () => {
  const html = buildPage({ mode: "variants", columns: NINE.slice(0, 3), plan: PLAN });
  assert.ok(html.includes("repeat(3, minmax(0, 1fr))"), "три колонки рядом");
  assert.equal(count(html, '<section class="group"'), 0);
  assert.ok(html.includes('<p class="meta">'));
});

test("больше трёх: разделы по ключу подписи, в разделе подписи состояний, сетка 2", () => {
  const html = buildPage({ mode: "variants", columns: NINE, plan: PLAN });
  const groups = sections(html);
  assert.equal(groups.length, 3);
  assert.deepEqual(
    groups.map((g) => g.match(/<h2>(.*?)<\/h2>/)[1]),
    ["Вариант a", "Вариант b", "Вариант c"],
  );
  assert.deepEqual(captions(groups[1]), ["Админ", "Субадмин", "Остальные"]);
  assert.ok(cssOf(html).includes("repeat(2, minmax(0, 1fr))"), "по два снимка в ряд");
  assert.ok(!html.includes("repeat(9,"), "девяти колонок нет");
  assert.ok(!html.includes('<p class="meta">'), "склейки подписей нет");
  assert.equal(count(html, '<li><a href="#group-'), 3, "оглавление из трёх групп");
  assert.equal(count(html, "<li>a · Админ — "), 1, "легенда списком, строка на каталог");
});

test("больше трёх: alt снимка — полная подпись и строка плана", () => {
  const html = buildPage({ mode: "variants", columns: NINE, plan: PLAN });
  assert.ok(html.includes('alt="b · Субадмин: 1440 px · светлая"'));
});

test("больше трёх без « · »: каждая подпись — свой раздел без подписи над снимком", () => {
  const columns = ["Один", "Два", "Три", "Четыре"].map((label) => column({ label, files: ["1440-light.png"] }));
  const groups = sections(buildPage({ mode: "variants", columns, plan: PLAN }));
  assert.deepEqual(groups.map((g) => g.match(/<h2>(.*?)<\/h2>/)[1]), ["Один", "Два", "Три", "Четыре"]);
  assert.deepEqual(groups.flatMap(captions), []);
});

test("больше трёх: одна строка плана — под заголовком страницы, несколько — подзаголовком в разделе", () => {
  const one = buildPage({ mode: "variants", columns: NINE, plan: PLAN });
  assert.equal(count(one, "<h3>"), 0);
  assert.equal(count(one, '<p class="row-title">1440 px · светлая</p>'), 1);
  const two = NINE.map((c) => column({ label: c.label, files: ["1440-light.png", "1440-dark.png"] }));
  const html = buildPage({ mode: "variants", columns: two, plan: PLAN });
  assert.deepEqual([...sections(html)[0].matchAll(/<h3>(.*?)<\/h3>/g)].map((m) => m[1]), [
    "1440 px · светлая",
    "1440 px · тёмная",
  ]);
});

test("больше трёх: подпись без « · » не сливается с группой того же ключа и с такой же подписью", () => {
  const columns = ["a", "a · Админ", "Один", "Один"].map((label) => column({ label, files: ["1440-light.png"] }));
  const groups = sections(buildPage({ mode: "variants", columns, plan: PLAN }));
  assert.deepEqual(groups.map((g) => g.match(/<h2>(.*?)<\/h2>/)[1]), ["a", "Вариант a", "Один", "Один"]);
});

test("до трёх каталогов стилей разделов в странице нет", () => {
  const html = buildPage({ mode: "pair", columns: NINE.slice(0, 2), plan: PLAN });
  assert.ok(!cssOf(html).includes(".group"), "стили разделов только в раскладке по вариантам");
});
