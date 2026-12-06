// Тесты cli.mjs: node --test "harness/ui/*.test.mjs"
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { HELP, main } from "./cli.mjs";

const UI_DIR = import.meta.dirname;
const run = (args, cli = path.join(UI_DIR, "cli.mjs")) =>
  spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", windowsHide: true });

test("без подкоманды — справка в stdout, код 0", () => {
  const r = run([]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${HELP}\n`);
  const missing = ["Использование:", "serve", "shots", "compare", "live", "project.json"].filter((word) => !r.stdout.includes(word));
  assert.deepEqual(missing, [], "в справке нет слов");
});

test("--help и help — та же справка, код 0", () => {
  const results = ["--help", "-h", "help"].map((arg) => run([arg]));
  assert.deepEqual(results.map((r) => r.status), [0, 0, 0], results.map((r) => r.stderr).join());
  assert.deepEqual(results.map((r) => r.stdout), Array(3).fill(`${HELP}\n`));
});

test("неизвестная подкоманда — код 2, в stderr «Неизвестная подкоманда» и справка", () => {
  const r = run(["bogus"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Неизвестная подкоманда «bogus»\./);
  assert.ok(r.stderr.includes(HELP), "справка после сообщения");
  assert.equal(r.stdout, "");
  // имена из прототипа объекта подкомандами не считаются
  assert.equal(run(["constructor"]).status, 2);
});

test("cli через junction каталога печатает справку", () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ui-test-")));
  const link = path.join(base, "link");
  try {
    fs.symlinkSync(UI_DIR, link, process.platform === "win32" ? "junction" : "dir");
    const r = run([], path.join(link, "cli.mjs"));
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes("Использование:"), r.stdout);
    const bogus = run(["bogus"], path.join(link, "cli.mjs"));
    assert.equal(bogus.status, 2);
  } finally {
    // сначала убираем саму ссылку и убеждаемся, что настоящий каталог цел; только потом чистим base
    try {
      fs.unlinkSync(link);
    } catch {
      // ссылки уже нет или не создалась
    }
    assert.ok(fs.existsSync(path.join(UI_DIR, "cli.mjs")), "каталог ui не должен пострадать");
    if (!fs.existsSync(link)) fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }
});

const CONTRACT_LINES = [
  ["stand", "up --stand local|develop --task <id>", "поднять стенд и войти (develop: --role <роль>); состояние в .ui-local/<id>/stand.json"],
  ["stand", "down --task <id>", "погасить свой стенд по .ui-local/<id>/stand.json"],
  ["stand", "role --task <id> --role <роль>", "сессия роли в browser-state.json валидатора (local и develop)"],
  ["stand", "account --role <роль> --user <логин>", "файл учётки роли develop вне git; пароль печатается один раз"],
  ["map", "check", "сверить карту продукта (productMap) с кодом проекта"],
  ["page", "build --task <id>", "страница среза из run.json в .ui-local/<id>/page.html"],
  ["rules", "check", "проверить цитаты реестра правил на коммите источников (verify)"],
  ["bpmn", "paths <файл.bpmn> [--json]", "пути процесса BPMN по дорожкам и шлюзам"],
  ["visual", "<фича> --task <id> [--name <имя>]", "отличия живого экрана от финала ui-flow, HTML в .ui-local/<id>/visual/"],
  ["", "[--threshold <доля>]", "доля отличных пикселей, до которой пара «совпала» (умолч. 0.001)"],
  ["sources-sync", "[--to <ref>] [--no-fetch] [--apply]", "что изменилось в источниках после коммита verify; --apply сдвигает коммит"],
  ["tests-run", "--task <id> [--base <ref>]", "тесты verify.tests на стенде задачи; итог в .ui-local/<id>/verify.json"],
  ["", "[--grep <шаблон>]", "RegExp или подстрока по имени теста, поверх отбора по diff"],
  ["decisions", "build --task <id>", "страницы решений и находок в .ui-local/<id>/"],
  ["decisions", "pull <ответы.json>... [--apply]", "ответы владельца в реестр и decisions.json"],
  ["coverage", "check", "правила этапа 1 и пути BPMN без сценария карты"],
].map(([name, args, text]) => `  ${`${name} `.padEnd(8)}${args}`.padEnd(56) + text);

test("справка перечисляет stand, map, page, rules, bpmn, visual строками контракта", () => {
  const lines = HELP.split(/\r?\n/);
  assert.deepEqual(CONTRACT_LINES.filter((line) => !lines.includes(line)), [], "в справке нет строк контракта");
  const live = lines.findIndex((l) => l.startsWith("  live "));
  assert.deepEqual(lines.slice(live + 1, live + 1 + CONTRACT_LINES.length), CONTRACT_LINES);
});

test("help_has_no_glued_lines", () => {
  assert.deepEqual(HELP.split(/\r?\n/).filter((line) => /^ {2}[a-z-]+\[/.test(line)), []);
});

const COMMANDS = [
  ["serve", /Неизвестный аргумент/], ["shots", /Нет маршрута/], ["compare", /режим variants или pair/],
  ["live", /Нет адреса/], ["stand", /Нужно действие/], ["map", /Использование/], ["page", /подкоманда/],
  ["rules", /Использование/], ["bpmn", /Использование/], ["visual", /Нужна фича/], ["sources-sync", /Использование/],
  ["tests-run", /Лишний аргумент/], ["decisions", /Использование/], ["coverage", /Использование/],
  ["audit", /cli\.mjs audit /],
];

for (const [command, diagnostic] of COMMANDS) {
  test(`cli направляет ${command} в свой обработчик`, async (t) => {
    const chunks = [];
    t.mock.method(process.stderr, "write", (text) => (chunks.push(String(text)), true));
    const args = ["serve", "sources-sync", "tests-run"].includes(command) ? [command, "--unexpected"] : [command];
    assert.equal(await main(args), 2, chunks.join(""));
    assert.match(chunks.join(""), diagnostic);
  });
}
