// ui — единая точка входа: node ~/.harness/ui/cli.mjs <подкоманда> [...].
// Подкоманды — модули serve.mjs, shots.mjs, compare.mjs, live.mjs, stand.mjs, map.mjs,
// page.mjs, rules.mjs, bpmn.mjs, visual.mjs, sources-sync.mjs, tests-run.mjs, decisions.mjs, coverage.mjs (экспорт cli(argv, ctx)), подгружаются лениво. Коды выхода: 0 — готово, 1 — не получилось, 2 — неверный
// вызов или ошибка настроек.

import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { UiError } from "./project.mjs";

export const HELP = [
  "ui — макеты, снимки и страница сравнения (оснастка, только локально)",
  "",
  "Использование: node ~/.harness/ui/cli.mjs <подкоманда> [--project <имя>] [аргументы]",
  "",
  "  serve   [--port <n>]                                  dev-сервер макетов; адрес — первой строкой, до Ctrl+C",
  "  shots   <фича>/<вариант> [--states] [--url <адрес>] [--mask]   PNG по набору проекта в .ui-local/shots/<фича>-<вариант>/",
  "  compare variants <каталог> <каталог> [...]            варианты рядом, HTML в .ui-local/compare/",
  "  compare pair <макет> <финал>                          «Макет <-> Финал», HTML в .ui-local/compare/",
  "          [--label <каталог>=<подпись>]                 своя подпись колонки, можно несколько",
  "  live    <адрес> --task <id> [--name <имя>] [--wait <css>] [--role <роль>] [--mask] [--audit] [--scope <css>]  PNG живого экрана в .ui-local/<id>/live/",
  "  stand   up --stand local|develop --task <id>          поднять стенд и войти (develop: --role <роль>); состояние в .ui-local/<id>/stand.json",
  "  stand   down --task <id>                              погасить свой стенд по .ui-local/<id>/stand.json",
  "  stand   role --task <id> --role <роль>                сессия роли в browser-state.json валидатора (local и develop)",
  "  stand   account --role <роль> --user <логин>          файл учётки роли develop вне git; пароль печатается один раз",
  "  map     check                                         сверить карту продукта (productMap) с кодом проекта",
  "  page    build --task <id>                             страница среза из run.json в .ui-local/<id>/page.html",
  "  rules   check                                         проверить цитаты реестра правил на коммите источников (verify)",
  "  bpmn    paths <файл.bpmn> [--json]                    пути процесса BPMN по дорожкам и шлюзам",
  "  visual  <фича> --task <id> [--name <имя>]             отличия живого экрана от финала ui-flow, HTML в .ui-local/<id>/visual/",
  "          [--threshold <доля>]                          доля отличных пикселей, до которой пара «совпала» (умолч. 0.001)",
  "  sources-sync [--to <ref>] [--no-fetch] [--apply]      что изменилось в источниках после коммита verify; --apply сдвигает коммит",
  "  tests-run --task <id> [--base <ref>]                  тесты verify.tests на стенде задачи; итог в .ui-local/<id>/verify.json",
  "          [--grep <шаблон>]                             RegExp или подстрока по имени теста, поверх отбора по diff",
  "  decisions build --task <id>                           страницы решений и находок в .ui-local/<id>/",
  "  decisions pull <ответы.json>... [--apply]             ответы владельца в реестр и decisions.json",
  "  coverage check                                        правила этапа 1 и пути BPMN без сценария карты",
  "  audit   <адрес> --task <id> [--wait <css>] [--role <роль>] [--scope <css>] [--json]  DOM-аудит усечений, переносов и скролла",
  "",
  "Проект — по git-корню текущего каталога (remote origin, имя репозитория) или --project <имя>.",
  "Настройки: ~/.harness/ui/projects/<имя>/project.json",
  "Макет: <фронт>/.ui-local/<фича>/<вариант>.tsx, .svelte или .astro — по framework в project.json; каталог исключён через .git/info/exclude.",
  "Каталог без «/» в compare — это .ui-local/shots/<каталог>. Маршрут shots — без ведущего слэша.",
  "Коды выхода: 0 — готово, 1 — не получилось, 2 — неверный вызов или настройки.",
].join("\n");

const SUBCOMMANDS = {
  serve: () => import("./serve.mjs"),
  shots: () => import("./shots.mjs"),
  compare: () => import("./compare.mjs"),
  live: () => import("./live.mjs"),
  stand: () => import("./stand.mjs"),
  map: () => import("./map.mjs"),
  page: () => import("./page.mjs"),
  rules: () => import("./rules.mjs"),
  bpmn: () => import("./bpmn.mjs"),
  visual: () => import("./visual.mjs"),
  "sources-sync": () => import("./sources-sync.mjs"),
  "tests-run": () => import("./tests-run.mjs"),
  decisions: () => import("./decisions.mjs"),
  coverage: () => import("./coverage.mjs"),
  audit: () => import("./dom-audit.mjs"),
};

/** Диспетчер: возвращает код выхода, process.exit не вызывает. */
export async function main(argv, ctx = {}) {
  const [command, ...rest] = argv;
  if (command === undefined || command === "-h" || command === "--help" || command === "help") {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (!Object.hasOwn(SUBCOMMANDS, command)) {
    process.stderr.write(`Неизвестная подкоманда «${command}».\n\n${HELP}\n`);
    return 2;
  }
  try {
    const mod = await SUBCOMMANDS[command]();
    const code = await mod.cli(rest, ctx);
    return typeof code === "number" ? code : 0;
  } catch (err) {
    if (err instanceof UiError) {
      process.stderr.write(`${err.message}\n`);
      return err.code;
    }
    process.stderr.write(`${err?.stack ?? err}\n`);
    return 1;
  }
}

/**
 * Файл запущен напрямую? Сравнение через realpath: на junction ~/.harness в
 * argv[1] путь через junction, а в import.meta.url — настоящий.
 */
function isDirectRun() {
  try {
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    const entry = fs.realpathSync(process.argv[1]);
    return process.platform === "win32" ? self.toLowerCase() === entry.toLowerCase() : self === entry;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  process.exitCode = await main(process.argv.slice(2));
}
