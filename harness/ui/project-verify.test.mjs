// Тесты поля verify в project.json (harness-9w7o.1): node --test harness/ui/project-verify.test.mjs
// Отдельный файл: project.test.mjs уже на потолке 600 строк.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { UiError, validateProject } from "./project.mjs";
import { FIXTURE_PROJECTS } from "./testkit.mjs";

const FIXTURE_DIR = path.join(FIXTURE_PROJECTS, "my-app");
const COMMIT = "d0dc06f8f71803a1be235865e0c42473894a9b01";
const withVerify = (verify) => validateProject({ ...JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, "project.json"), "utf8")), verify }, FIXTURE_DIR);
const verifyError = (verify, pattern) =>
  assert.throws(() => withVerify(verify), (err) => {
    assert.ok(err instanceof UiError);
    assert.equal(err.code, 2);
    assert.match(err.message, pattern);
    return true;
  });

test("verify: умолчания и нормализация; без verify или null — null", () => {
  assert.deepEqual(withVerify({ sources: { repo: "~/docs", commit: COMMIT }, tests: "t\\e2e" }).verify, {
    sources: { repo: "~/docs", commit: COMMIT }, rules: "rules.json", decisions: "decisions.json", tests: "t/e2e", mask: [],
  });
  assert.equal(withVerify(null).verify, null);
  assert.equal(withVerify(undefined).verify, null);
});

test("verify: ошибки — код 2 с именем поля", () => {
  const sources = { repo: "~/docs", commit: COMMIT };
  verifyError({ sources, x: 1 }, /поле verify\.x — неизвестное поле/);
  verifyError({}, /поле verify\.sources — обязательное поле/);
  verifyError({ sources: { repo: "~/d", commit: "abc1234" } }, /поле verify\.sources\.commit — нужен полный хеш коммита \(40 знаков 0-9a-f\)/);
  verifyError({ sources: { repo: "docs", commit: COMMIT } }, /поле verify\.sources\.repo — нужен путь от ~ или абсолютный/);
  verifyError({ sources, rules: "../r.json" }, /поле verify\.rules/);
});

test("verify.mask: умолчание [], список сохраняется", () => {
  const sources = { repo: "~/docs", commit: COMMIT };
  assert.deepEqual(withVerify({ sources }).verify.mask, []);
  assert.deepEqual(withVerify({ sources, mask: [".amount", "td.date"] }).verify.mask, [".amount", "td.date"]);
});

test("verify.mask: не массив и пустая строка — код 2", () => {
  const sources = { repo: "~/docs", commit: COMMIT };
  verifyError({ sources, mask: "td" }, /verify\.mask/);
  verifyError({ sources, mask: [""] }, /verify\.mask/);
});

test("verify: расширение реестра и абсолютный каталог тестов", () => {
  const sources = { repo: "~/docs", commit: COMMIT };
  verifyError({ sources, rules: "r.md" }, /поле verify\.rules — .*\.json/);
  verifyError({ sources, decisions: "d.txt" }, /поле verify\.decisions/);
  verifyError({ sources, tests: "/abs" }, /поле verify\.tests/);
});
