// Поле framework в project.json (project.mjs): node --test "*.test.mjs".
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { UiError, validateProject } from "./project.mjs";
import { FIXTURE_PROJECTS } from "./testkit.mjs";

const FIXTURE_DIR = path.join(FIXTURE_PROJECTS, "my-app");
const fixtureRaw = () => JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, "project.json"), "utf8"));
const rejects = (raw, pattern) =>
  assert.throws(() => validateProject(raw, FIXTURE_DIR), (err) => err instanceof UiError && err.code === 2 && pattern.test(err.message));

test("framework: без поля — react, svelte и astro принимаются", () => {
  assert.equal(validateProject(fixtureRaw(), FIXTURE_DIR).framework, "react");
  assert.equal(validateProject({ ...fixtureRaw(), framework: "svelte" }, FIXTURE_DIR).framework, "svelte");
  assert.equal(validateProject({ ...fixtureRaw(), framework: "astro", wrapper: null }, FIXTURE_DIR).framework, "astro");
});

test("framework: неизвестное значение — UiError 2, текст называет допустимые", () => {
  rejects({ ...fixtureRaw(), framework: "other" }, /поле framework — «other» — допустимо: "react", "svelte", "astro"/);
});

test("framework astro с wrapper — UiError 2: обёртки у astro нет", () => {
  // wrapper — любой существующий файл каталога фикстуры: проверка астро идёт после проверки файла
  rejects({ ...fixtureRaw(), framework: "astro", wrapper: "project.json" }, /поле wrapper — у framework "astro" обёртки нет/);
});
