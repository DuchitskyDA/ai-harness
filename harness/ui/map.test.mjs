// map check: сверка карты продукта с кодом (harness-iqoo.4). Фикстура — fixtures/product-map.md,
// варианты карты делаются в памяти.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { USAGE, cli, parseMap } from "./map.mjs";
import { UiError } from "./project.mjs";
import { makeProjectsDir, makeRepo } from "./testkit.mjs";

const FIXTURE = fs.readFileSync(path.join(import.meta.dirname, "fixtures", "product-map.md"), "utf8");
const CODE_FILES = [
  "apps/web/src/pages/home/index.tsx",
  "apps/api/src/auth/auth.controller.ts",
  "apps/web/src/pages/requests/index.tsx",
  "apps/web/src/pages/catalog/item.tsx",
];

const DEMO = {
  name: "demo",
  match: { dirs: ["demo"] },
  frontDir: "app",
  productMap: { from: "project", path: "product-map.md" },
};

/** Прогон cli: mapText — текст карты (null — файла нет), files — файлы кода в repo.root. */
async function runMap(mapText, { files = CODE_FILES, project = DEMO, argv = ["check", "--project", "demo"], extra, projectFiles = {} } = {}) {
  const repo = makeRepo();
  const pd = makeProjectsDir({ demo: project }, { ...(mapText === null ? {} : { "demo/product-map.md": mapText }), ...projectFiles });
  try {
    for (const rel of files) {
      fs.mkdirSync(path.dirname(path.join(repo.root, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo.root, rel), "");
    }
    if (extra) extra(repo.root);
    const out = [];
    let code;
    let error;
    try {
      code = await cli(argv, { cwd: repo.root, projectsDir: pd.dir, deps: { write: (t) => out.push(t) } });
    } catch (err) {
      assert.ok(err instanceof UiError, String(err?.stack));
      code = err.code;
      error = err.message;
    }
    const text = out.join("");
    return { code, error, text, lines: text.split("\n").filter(Boolean), file: path.join(pd.dir, "demo", "product-map.md") };
  } finally {
    repo.cleanup();
    pd.cleanup();
  }
}

const REGISTRY = fs.readFileSync(path.join(import.meta.dirname, "fixtures", "rules", "rules.json"), "utf8");
const WITH_VERIFY = { ...DEMO, verify: { sources: { repo: "~/docs", commit: "a".repeat(40) } } };
const WITH_RULES = { project: WITH_VERIFY, projectFiles: { "demo/rules.json": REGISTRY } };
const withSource = (value) => FIXTURE.replace("- Тогда: в шапке видно имя демо-пользователя\n", `$&- Источник: ${value}\n`);
const SRC_N = 17;

const SCEN_CARD = /\n### Сценарий: Открытие карточки из каталога\r?\n(- .*\r?\n?){3}/;

test("clean_map_exit_0", async () => {
  const r = await runMap(FIXTURE);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.text.trim(), `Карта ${r.file}: расхождений нет (фич 3, сценариев 3)`);
});

test("feature_without_scenario", async () => {
  const text = FIXTURE.replace(SCEN_CARD, "\n");
  assert.notEqual(text, FIXTURE);
  const r = await runMap(text);
  assert.equal(r.code, 1, r.text);
  assert.ok(r.lines.some((l) => l.includes("Карточка позиции") && l.includes("нет ни одного сценария")), r.text);
  assert.equal(r.lines.at(-1), "Расхождений: 1");
});

test("unknown_status", async () => {
  const r = await runMap(FIXTURE.replace("Статус: сломано", "Статус: готово"));
  assert.equal(r.code, 1);
  assert.ok(r.lines.some((l) => l.includes("Статус «готово»")), r.text);
});

test("missing_path", async () => {
  const r = await runMap(FIXTURE, { files: CODE_FILES.filter((f) => !f.endsWith("item.tsx")) });
  assert.equal(r.code, 1);
  assert.ok(r.lines.some((l) => l.includes("apps/web/src/pages/catalog/item.tsx") && l.includes("не существует")), r.text);
});

test("several_problems_in_line_order", async () => {
  const text = FIXTURE.replace(SCEN_CARD, "\n").replace("Статус: сломано", "Статус: готово");
  const r = await runMap(text, { files: CODE_FILES.filter((f) => !f.endsWith("item.tsx")) });
  assert.equal(r.code, 1);
  const probs = r.lines.slice(0, -1);
  assert.equal(probs.length, 3, r.text);
  const nums = probs.map((l) => Number(l.slice(r.file.length + 1).split(":")[0]));
  assert.ok(nums.every(Number.isInteger), r.text);
  assert.deepEqual(nums, [...nums].sort((a, b) => a - b));
  assert.equal(r.lines.at(-1), "Расхождений: 3");
});

test("scenario_without_then_exit_2", async () => {
  const text = FIXTURE.replace(/- Тогда: в списке остаются.*\r?\n/, "");
  const r = await runMap(text);
  assert.equal(r.code, 2);
  assert.match(r.error, /product-map\.md:\d+: /);
});

test("stray_line_exit_2", async () => {
  const r = await runMap(FIXTURE.replace("auth.controller.ts\n", "auth.controller.ts\nПривет\n"));
  assert.equal(r.code, 2);
});

test("unchecked_iff_dashes_and_bad_date", async () => {
  const a = await runMap(FIXTURE.replace("Стенд: —\nПроверено: —", "Стенд: —\nПроверено: 2026-10-08"));
  assert.equal(a.code, 1);
  assert.ok(a.lines.some((l) => l.includes("«не проверено» тогда и только тогда")), a.text);
  const b = await runMap(FIXTURE.replace("Проверено: 2026-10-08", "Проверено: 2026-13-40"));
  assert.equal(b.code, 1);
  assert.ok(b.lines.some((l) => l.includes("нужна дата")), b.text);
});

test("dir_path_and_outside_root", async () => {
  const a = await runMap(FIXTURE, {
    files: CODE_FILES.filter((f) => !f.includes("pages/home")),
    extra: (root) => {
      fs.mkdirSync(path.join(root, "apps/web/src/pages"), { recursive: true });
      fs.writeFileSync(path.join(root, "apps/web/src/pages/home"), "");
    },
  });
  assert.equal(a.code, 1);
  assert.ok(a.lines.some((l) => l.includes("— не каталог")), a.text);
  const b = await runMap(FIXTURE.replace("- apps/api/src/auth/auth.controller.ts", "- ../x.ts"));
  assert.equal(b.code, 1);
  assert.ok(b.lines.some((l) => l.includes("вне git-корня")), b.text);
});

test("duplicate_feature", async () => {
  const dup = FIXTURE.slice(FIXTURE.indexOf("## Фича: Главная"), FIXTURE.indexOf("## Фича: Список заявок"));
  const r = await runMap(`${FIXTURE}\n${dup}`);
  assert.equal(r.code, 1);
  assert.ok(r.lines.some((l) => l.includes("повторяется")), r.text);
});

test("title_mismatch", async () => {
  const r = await runMap(FIXTURE.replace("Карта продукта: demo", "Карта продукта: other"));
  assert.equal(r.code, 1);
  assert.ok(r.lines.some((l) => l.includes("«other»") && l.includes("«demo»")), r.text);
});

test("no_map_and_bad_call_exit_2", async () => {
  const { productMap, ...noMap } = DEMO;
  const a = await runMap(FIXTURE, { project: noMap });
  assert.equal(a.code, 2);
  assert.ok(a.error.includes("нет productMap"), a.error);
  const b = await runMap(null);
  assert.equal(b.code, 2);
  assert.ok(b.error.includes("нет файла карты"), b.error);
  const c = await runMap(FIXTURE, { argv: [] });
  assert.equal(c.code, 2);
  assert.ok(c.error.includes(USAGE), c.error);
  const d = await runMap(FIXTURE, { argv: ["check", "extra"] });
  assert.equal(d.code, 2);
  assert.ok(d.error.includes(USAGE), d.error);
});

test("parse_map_code_missing_at_eof_points_to_feature", () => {
  const text = "# Карта продукта: demo\n## Фича: X\nСтатус: не проверено\nСтенд: —\nПроверено: —\n";
  assert.throws(
    () => parseMap(text),
    (err) => err instanceof UiError && err.code === 2 && err.message === "строка 2: ожидалась строка «Код:»",
  );
});

test("parse_map_shape", () => {
  const map = parseMap(FIXTURE);
  assert.equal(map.features.length, 3);
  assert.equal(map.features[0].code.length, 2);
  assert.equal(map.features[0].scenarios[0].given, "stand up выполнил вход демо-пользователем");
});

test("parse_map_shape_source", () => {
  const map = parseMap(FIXTURE);
  assert.equal(map.features[0].scenarios[0].source, null);
  assert.deepEqual(map.features[1].scenarios[0].source, { line: 29, rules: [] });
  const withRules = parseMap(withSource("R-001 , R-004"));
  assert.deepEqual(withRules.features[0].scenarios[0].source, { line: SRC_N, rules: ["R-001", "R-004"] });
});

test("source_known_rules_exit_0", async () => {
  const r = await runMap(withSource("R-001, R-004"), WITH_RULES);
  assert.equal(r.code, 0, r.text);
  assert.ok(r.text.includes("расхождений нет"), r.text);
});

test("source_unknown_rule", async () => {
  const r = await runMap(withSource("R-001, R-099"), WITH_RULES);
  assert.equal(r.code, 1, r.text);
  assert.equal(r.lines[0], `${r.file}:${SRC_N}: фича «Главная»: сценарий «Главная после входа»: правила R-099 нет в реестре`);
});

test("source_stage2_rule", async () => {
  const r = await runMap(withSource("R-005"), WITH_RULES);
  assert.equal(r.code, 1, r.text);
  assert.ok(r.lines[0].includes(`:${SRC_N}: `) && r.lines[0].includes("правило R-005 — этап 2"), r.text);
});

test("source_without_verify", async () => {
  const r = await runMap(withSource("R-001"));
  assert.equal(r.code, 1, r.text);
  assert.ok(r.lines[0].includes("ссылка на правила без verify в project.json"), r.text);
});

test("source_registry_missing_exit_2", async () => {
  const r = await runMap(withSource("R-001"), { project: WITH_VERIFY });
  assert.equal(r.code, 2);
  assert.ok(r.error.includes("нет файла реестра"), r.error);
});

test("source_bad_value_exit_2", async () => {
  const msg = `product-map.md:${SRC_N}: в сценарии «Главная после входа» строка «- Источник:» — R-id через «, » или «реализационный»`;
  const a = await runMap(withSource("R-1"), WITH_RULES);
  assert.equal(a.code, 2);
  assert.ok(a.error.includes(msg), a.error);
  const b = await runMap(withSource(""), WITH_RULES);
  assert.equal(b.code, 2);
  assert.ok(b.error.includes(msg), b.error);
});

test("duplicate_title_quotes", async () => {
  const body = "- Дано: а@- Когда: б@- Тогда: в@".replace(/@/g, String.fromCharCode(10));
  const first = "### Сценарий: „Сбросить“ очищает поиск" + String.fromCharCode(10) + body;
  const second = first.replace("„Сбросить“", "«Сбросить»");
  const r = await runMap([FIXTURE.trimEnd(), "", first, second].join(String.fromCharCode(10)));
  assert.equal(r.code, 1, r.text);
  assert.equal(r.lines.length, 2, r.text);
  assert.ok(r.lines[0].includes("фича «Карточка позиции»: сценарий ««Сбросить» очищает поиск» повторяется"), r.text);
});
