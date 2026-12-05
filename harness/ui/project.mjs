// Настройки проекта для пакета ui: формат projects/<имя>/project.json, правило
// сопоставления проекта с репозиторием и правило файла направления (designDoc).
// Этот файл — единственное описание контракта: отдельных .md нет.
//
// ─── project.json ──────────────────────────────────────────────────────────
// JSON без комментариев, UTF-8; загрузчик срезает BOM, страж читает с кодировкой
// utf-8-sig. Неизвестное поле (верхнего уровня и вложенное) — ошибка.
//
//  поле                 тип                      умолч.              смысл и проверка
//  name                 string                   обяз.               ^[a-z0-9_][a-z0-9_-]*$, совпадает с именем каталога projects/<имя>
//  match.remotes        string[]                 []                  подстроки remote origin, сравнение через remoteKey()
//  match.dirs           string[]                 []                  имя основного репозитория, без учёта регистра;
//                                                                    в remotes и dirs вместе — хотя бы 1 элемент
//  frontDir             string                   обяз.               каталог фронта от git-корня: `\` -> `/`, срезать ведущие `./` и крайние `/`;
//                                                                    `.` или пусто — корень (хранится как "."); `..` или абсолютный путь — ошибка
//  base                 string                   "/"                 vite base dev-сервера; начинается и кончается на `/`
//  theme.className      string                   "dark"              класс на <html> в тёмной теме
//  theme.storageKey     string|null              null                ключ localStorage; пишется до загрузки макета
//  theme.storageValues  {light, dark: string}    {light:"light",dark:"dark"}  значения ключа для каждой темы
//  readySelector        string                   "[data-ui-ready]"   чего ждут снимки (вместе с `[data-ui-missing]`)
//  shots.presets        [{name,width,height,theme}]  3 пресета       непустой; name ^[a-z0-9][a-z0-9-]*$ и уникален;
//                                                                    width, height — целые > 0; theme — light или dark
//  shots.states         string[]                 [empty,loading,error]  каждое ^[a-z][a-z0-9-]*$, без повторов, не "ready"
//  designDoc            string                   ""                  файл направления, правило ниже
//  dropVitePlugins      string[]                 []                  плагин выкидывается, если его name начинается с любой строки списка
//  framework            "react"|"svelte"|"astro"  "react"             чем рендерятся макеты .ui-local: .tsx, .svelte или .astro (serve.mjs)
//  wrapper              string|null              null                обёртка провайдеров, путь от projects/<имя>/; файл должен существовать;
//                                                                    у framework "astro" — ошибка: макет сам берёт layout проекта
//  css.entry            string|null              null                css проекта, путь от frontDir
//  css.sources          string[]                 ["src"]             каталоги для `@source`, пути от frontDir
//  css.extra            string|null              null                css-вставка, путь от projects/<имя>/, дописывается в конец; файл должен существовать
//  productMap           {from, path}|null        null                карта продукта; файл может ещё не существовать
//  productMap.from      "repo"|"project"         обяз.               repo — от git-корня рабочей копии проекта (в worktree — его корень);
//                                                                    project — от projects/<имя>/ оснастки
//  productMap.path      string                   обяз.               относительный, без `..` (`\` -> `/`), оканчивается на .md
//  verify               {sources,...}|null       null                проверка источников правил (harness-9w7o.1); поля и умолчания ниже,
//                                                                    форматы реестра, результатов и решений — шапка rules.mjs
//  verify.sources       {repo, commit}           обяз.               repo — путь от ~ или абсолютный; commit — полный хеш (40 знаков)
//  verify.rules, .decisions string               rules.json, decisions.json  relPath от projects/<имя>/, .json
//  verify.tests         string                   "tests"             каталог тестов проверки, relPath от projects/<имя>/
//  stands               {local, develop}         оба null            другие ключи — «неизвестное поле»
//  stands.local.compose string                   обяз.               compose-файл от git-корня (relPath: `\` -> `/`, ведущие ./ срезаны)
//  stands.local.envFile string                   ".env"              файл ключей от git-корня; значения читает только stand.mjs
//  stands.local.migrate string[]                 обяз.               argv миграций, cwd — git-корень
//  stands.local.beforeSeedSql string[]           []                  SQL-операторы: после migrate и до seed выполняются psql в сервисе postgres
//                                                                    compose-проекта стенда (только его БД); нужны, когда миграция кладёт
//                                                                    данные, которые сид не перезапишет (хеш пароля администратора)
//  stands.local.seed    string[]                 обяз.               argv сида, cwd — git-корень
//  stands.local.seedEnv {KEY: string}            {}                  литеральные переменные сида; KEY ^[A-Z_][A-Z0-9_]*$;
//                                                                    KEY с PASS, SECRET или TOKEN (без учёта регистра) — ошибка
//  stands.local.services string[]               нет (все)           сервисы compose, которые поднимает up; порты и адреса — только у них
//  stands.local.env     {KEY: string}            {}                  литеральные переменные окружения api; адреса стенда их перекрывают
//  stands.local.api     {start, url, ready}      обяз.               start — argv dev-сервера; url, ready — http(s)-адреса; готов — HTTP 200 по ready
//  stands.local.web     {start, url}             обяз.               готов — HTTP 200 по url
//  stands.local.readyTimeoutSec  integer > 0     180                 потолок ожидания готовности, секунды
//  stands.local.login   {url, user, passwordKey}|{url, roles}  обяз. url — страница входа, одна для всех ролей; прежняя форма
//                                                                    {url, user, passwordKey} — одна роль "default"; roles вместе с user
//                                                                    или passwordKey — ошибка; user — логин (не секрет); passwordKey —
//                                                                    ИМЯ ключа пароля, ^[A-Z_][A-Z0-9_]*$
//  stands.local.login.roles {<роль>: {user, passwordKey, envFile}} —  непустой; <роль> ^[a-z][a-z0-9-]*$; первая по порядку —
//                                                                    роль по умолчанию; envFile роли — файл её ключа от git-корня
//                                                                    (умолч. stands.local.envFile), в окружение сида не идёт
// Загруженный login: { url, roles: {<роль>: {user, passwordKey, envFile}}, defaultRole }; у прежней формы roles = { default: … }.
//  stands.develop.url   string                   обяз.               http(s)-адрес общего стенда
//  stands.develop.login {url, credentials}|{url, roles}  обяз.       прежняя форма {url, credentials} — одна роль "default"; roles вместе с
//                                                                    credentials — ошибка; credentials — файл учётки .json: относительный путь
//                                                                    от projects/<имя>/ оснастки (приватный репозиторий) либо путь от ~ или абсолютный; `..` — ошибка
//  stands.develop.login.roles {<роль>: {credentials, setup?}} —  непустой; <роль> ^[a-z][a-z0-9-]*$; первая по порядку — роль по умолчанию;
//                                                                    setup — непустая строка: как выдать роль на стенде (печатает отказ «нет файла учётки»)
// Загруженный develop.login: { url, roles: {<роль>: {credentials, setup?}}, defaultRole }; у прежней формы roles = { default: … }
// (login.credentials у загруженного проекта нет). Схема — develop-login.mjs.
//  stands.develop.writes boolean                 false               true — владелец разрешил validator создавать и менять данные
//                                                                    на общем стенде; без него develop только для чтения
// argv — непустой массив непустых строк. Неизвестный ключ на любом уровне stands — «неизвестное поле».
// Секретов в project.json нет: только имена ключей и путь к файлу учётки.
//
// Пути в wrapper и css.* — относительные, без `..` (`\` заменяется на `/`).
// Ошибка в поле — UiError с кодом 2 и текстом
//   `<путь к project.json>: поле <имя.через.точку> — <что не так>`.
//
// Загруженный проект (loadProject) содержит поля с подставленными умолчаниями и вычисленные:
//   projectDir      каталог projects/<имя>
//   repoRoot        path.resolve(вывод `git rev-parse --show-toplevel`)
//   repoName        имя основного репозитория (см. правило сопоставления)
//   remote          remote origin как есть, "" если origin нет
//   frontRoot       repoRoot/frontDir
//   uiLocal         frontRoot/.ui-local
//   designDocPath   абсолютный путь или null; существование файла не проверяется
//   verify          { sources: {repo, commit}, rules, decisions, tests } | null
//   productMapPath  resolveProductMap(productMap, { repoRoot, projectDir }): абсолютный путь или null
// Пути — родные для ОС (path.resolve/join); в exclude и css — только `/`.
//
// ─── Правило сопоставления (страж повторяет его дословно на Python) ─────────
// 1. root = `git -C <cwd> rev-parse --show-toplevel`. Ошибка — UiError 2
//    `Не git-репозиторий: <cwd>` (для стража — «проект не настроен»).
// 2. common = `git -C <root> rev-parse --git-common-dir`; относительный путь считается
//    от root. repoName = имя родительского каталога common в нижнем регистре
//    (имя каталога worktree может отличаться).
// 3. remote = `git -C <root> remote get-url origin`; при ошибке — "".
//    remoteKey(s): s.trim().toLowerCase(), `\` -> `/`, срезать хвостовые `/`, затем
//    хвост `.git`, затем снова хвостовые `/`. Элементы match.remotes нормализуются
//    той же функцией.
// 4. Проекты — подкаталоги projects/, в которых есть project.json, по имени по
//    возрастанию. Кандидаты проекта: (2, длина r) для каждого r из remotes, если
//    remoteKey(remote) непуст и содержит remoteKey(r); (1, длина d) для каждого d
//    из dirs, если d.lower() == repoName. Оценка проекта — наибольший из
//    кандидатов; проект без кандидатов не подходит.
// 5. Побеждает наибольшая оценка: сначала вид (remote 2 > dirs 1), затем длина.
//    При равенстве — первый по имени. Если не подошёл никто — UiError 2
//    «Проект не настроен в оснастке…». Явный `--project <имя>` сопоставление
//    пропускает.
// На битом project.json загрузчик падает (код 2, путь к файлу), страж такой файл
// пропускает. git вызывается через execFileSync без оболочки, с windowsHide.
//
// ─── designDoc -> путь (одинаково в загрузчике и в страже) ──────────────────
//   ""              направления нет (designDocPath = null)
//   ~, ~/…, ~\…     от домашнего каталога (os.homedir / Path.home)
//   абсолютный      как есть
//   иначе           repoRoot/designDoc (корень текущей рабочей копии; в worktree — корень worktree)
// У настроенного проекта без направления его место — локально,
// ~/.harness/ui/projects/<имя>/DESIGN.md; в репозитории проекта оно не
// создаётся. После создания этот путь с `~` вписывается в designDoc.
//
// ─── Карта продукта (markdown; разбор — map.mjs, пример — fixtures/product-map.md) ───
// Путь карты: from=project -> <каталог projects>/<имя>/<path>; from=repo -> <git-корень>/<path>
// (resolveProductMap; страж повторяет правило). Пути в разделе «Код:» — всегда от git-корня проекта.
//   • первая непустая строка `# Карта продукта: <name из project.json>`; строки, начинающиеся с `> `, —
//     комментарии; пустые строки пропускаются везде;
//   • фича: `## Фича: <название>` (уникально в файле), далее по порядку `Статус: проверено|не проверено|сломано`,
//     `Стенд: local|develop|—`, `Проверено: ГГГГ-ММ-ДД|—`, `Код:` и под ним одна и больше строк
//     `- <путь от git-корня проекта>` (каталог — с `/` на конце); прочерк — знак U+2014;
//   • «не проверено» тогда и только тогда, когда Стенд и Проверено — «—»;
//   • сценарий внутри фичи: `### Сценарий: <название>` (уникально в фиче) и ровно три строки по порядку
//     `- Дано: <текст>`, `- Когда: <текст>`, `- Тогда: <текст>`; ввода пароля руками в сценарии нет —
//     вход делает stand up;
//   • роль сценария — в начале «Дано»: `- Дано: роль <роль>; <текст>`, <роль> — ключ stands.local.login.roles или
//     stands.develop.login.roles (по стенду прогона);
//     без префикса — роль по умолчанию; строк Дано/Когда/Тогда ровно три;
//   • источник сценария (разбор — harness-9w7o.4): необязательная четвёртая строка после «Тогда» —
//     `- Источник: R-001, R-014` (R-id реестра verify.rules через «, ») или `- Источник: реализационный`;
//     без строки сценарий реализационный и проверкой требования не считается; R-id ищет findRule (rules.mjs);
//   • статус фичи после обхода: хоть один её сценарий failed — сломано; все пройденные passed — проверено;
//     иначе прежний.
//
// ─── run.json (результат обхода; пишет validator, читает page.mjs; пример — fixtures/run.json) ───
// <фронт>/.ui-local/<id>/run.json. version 1; bead (id задачи, тот же, что в --task), project — строки; stand — "local"|"develop";
// kind — "slice"|"tour" (tour — стартовый обход: сценарий = экран, один шаг then со снимком);
// startedAt, finishedAt — ISO 8601 UTC; summary — от 5 до 10 непустых строк разбора;
// scenarios — непустой массив {feature, title, status, note?, steps}: feature — название фичи из карты;
// status — "passed"|"failed"|"skipped"; note обязателен при failed и skipped; steps — непустой массив
// {kind, text, status, shot, note?}: kind — "given"|"when"|"then"; status как у сценария; shot — null или путь
// от .ui-local/<id>/ под ^shots/\d{2}-\d{2}-[a-z0-9][a-z0-9-]*\.png$ (номер сценария и шага с 01).
// Статус сценария: failed, если хоть один шаг failed; passed, если все passed; иначе skipped.
// Ни пароли, ни Basic в run.json не пишутся; адрес develop — без user:pass@.
//
// ─── stand.json и файл учётки (пишет и читает stand.mjs) ────────────────────
// <фронт>/.ui-local/<id>/stand.json, без паролей и значений envFile:
//   { "version": 1, "bead", "project", "stand": "local"|"develop", "startedAt": ISO 8601 UTC,
//     "compose": { "project": "ui-<id>", "file": "<абс. путь>", "override": "<абс. путь compose.override.yml>" } | null,
//     "ports": { "<сервис>:<порт контейнера>": n, "api": n, "web": n }, "urls": { "api", "web", "login" }  (только local),
//     "processes": [ { "name", "pid", "image": "<абс. путь исполняемого файла>" } ],
//     "auth": "<абс. путь .ui-local/auth/<стенд>.json>",
//     "role": "<роль в browser-state.json>", "roles": { "<роль>": "<абс. путь .ui-local/<id>/auth/<роль>.json>" } }
//     (role, roles: у local все роли входа; у develop — роли, в которые входили через stand up --role и stand role)
// У develop: compose null, processes []. Имя compose-проекта — ui- + id в нижнем регистре, символы вне
// [a-z0-9_-] заменены на `-`. У каждой роли develop свой файл учётки (resolveDevelopCredentials): UTF-8 JSON
// {"user", "password"}, необязательно "basic": {"user", "password"}; нет файла — stand up и stand role дают код 1.
// Файл роли пишет `stand account --role <роль> --user <логин>`: новый пароль, права 0600, Basic переносится из файла
// роли или роли по умолчанию; только для credentials с путём от ~ или абсолютным.
// Раскладка .ui-local/: auth/<стенд>.json (сессия браузера; auth — служебное имя, RESERVED в layout.mjs; у local копия
// сливается в ~/.config/harness/<имя>/browser-state.json — его читает Playwright MCP проекта),
// <id>/{stand.json, compose.override.yml, logs/{compose,migrate,seed,api,web}.log, auth/<роль>.json, run.json, shots/, page.html}.
// У local auth/local.json — сессия роли по умолчанию; `stand role` кладёт в browser-state.json сессию другой роли.
// У develop auth/develop.json — сессия роли из up; `stand role` входит заново, сессии ролей — <id>/auth/<роль>.json.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseDevelopStand, resolveDevelopCredentials } from "./develop-login.mjs";

export { resolveDevelopCredentials };

/** Ошибка с кодом выхода: 1 — не получилось, 2 — неверный вызов или настройки. */
export class UiError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.name = "UiError";
    this.code = code;
  }
}

export const PROJECTS_DIR = path.join(import.meta.dirname, "projects");

const NAME_RE = /^[a-z0-9_][a-z0-9_-]*$/;
const PRESET_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const STATE_RE = /^[a-z][a-z0-9-]*$/;
const CLASS_RE = /^[A-Za-z_-][A-Za-z0-9_-]*$/;
const TOP_KEYS = [
  "name", "match", "frontDir", "base", "theme", "readySelector",
  "shots", "designDoc", "framework", "dropVitePlugins", "wrapper", "css", "productMap", "stands", "verify",
];
const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]*$/;
/** Имя роли входа стенда (local и develop): ключ login.roles, значение --role у stand role. */
export const ROLE_RE = /^[a-z][a-z0-9-]*$/;
const SECRET_KEY_RE = /pass|secret|token/i;

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export const isAbsLike = (s) => s.startsWith("/") || /^[A-Za-z]:/.test(s);

function defaultPresets() {
  return [
    { name: "1440-light", width: 1440, height: 900, theme: "light" },
    { name: "1440-dark", width: 1440, height: 900, theme: "dark" },
    { name: "400-light", width: 400, height: 860, theme: "light" },
  ];
}

/**
 * Приводит frontDir к виду `apps/web` (или "." для корня репозитория).
 * Возвращает { ok: true, value } или { ok: false, reason } — без исключения,
 * чтобы validateProject мог добавить путь к файлу и имя поля.
 */
function tryNormalizeFrontDir(raw) {
  if (typeof raw !== "string") return { ok: false, reason: "должно быть строкой" };
  const s = raw.trim().replaceAll("\\", "/");
  if (isAbsLike(s)) return { ok: false, reason: `абсолютный путь «${raw}» не годится: нужен путь от git-корня` };
  const parts = s.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.includes("..")) return { ok: false, reason: `«${raw}» выходит за git-корень (..)` };
  return { ok: true, value: parts.length === 0 ? "." : parts.join("/") };
}

/** Нормализация frontDir так же, как в загрузчике; неверный — UiError 2. */
export function normalizeFrontDir(raw) {
  const r = tryNormalizeFrontDir(raw);
  if (!r.ok) throw new UiError(`frontDir: ${r.reason}`, 2);
  return r.value;
}

/** Вложенный объект: undefined -> {}, лишние ключи — ошибка. */
const sectionOf = (fail) => (value, field, keys) => {
  if (value === undefined) return {};
  if (!isObj(value)) fail(field, "ожидается объект");
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) fail(`${field}.${key}`, "неизвестное поле");
  }
  return value;
};

/** Массив непустых строк: undefined -> копия def; check(item) -> текст ошибки или null. */
const stringListOf = (fail, nonEmptyString) => (value, field, { def, check = () => null }) => {
  if (value === undefined) return [...def];
  if (!Array.isArray(value)) fail(field, "ожидается массив строк");
  value.forEach((item, i) => {
    nonEmptyString(item, `${field}[${i}]`);
    const problem = check(item);
    if (problem) fail(`${field}[${i}]`, problem);
  });
  return [...value];
};

/** Относительный путь без `..`; `\` -> `/`, ведущие `./` срезаны. */
const relPathOf = (fail, nonEmptyString) => (value, field, { allowRoot = false } = {}) => {
  nonEmptyString(value, field);
  const s = value.trim().replaceAll("\\", "/");
  if (isAbsLike(s)) fail(field, `путь «${value}» должен быть относительным`);
  const parts = s.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.includes("..")) fail(field, `путь «${value}» не должен содержать ..`);
  if (parts.length === 0) {
    if (!allowRoot) fail(field, `«${value}» — нужен путь к файлу`);
    return ".";
  }
  return parts.join("/");
};

/** Файл rel от projects/<имя>/ должен существовать. */
const existingFileOf = (fail, projectDir) => (rel, field) => {
  const abs = path.join(projectDir, rel);
  let ok = false;
  try {
    ok = fs.statSync(abs).isFile();
  } catch {
    ok = false;
  }
  if (!ok) fail(field, `файла нет: ${abs}`);
};

/** Проверки полей project.json в projectDir; fail — UiError 2 `<файл>: поле <поле> — <что>`. Их же получают parseVerify и parseDevelopStand. */
function projectChecks(projectDir) {
  const file = path.join(projectDir, "project.json");
  const fail = (field, what) => {
    throw new UiError(`${file}: поле ${field} — ${what}`, 2);
  };
  const nonEmptyString = (value, field) => {
    if (typeof value !== "string" || value.trim() === "") fail(field, "ожидается непустая строка");
    return value;
  };
  return {
    fail,
    nonEmptyString,
    section: sectionOf(fail),
    stringList: stringListOf(fail, nonEmptyString),
    relPath: relPathOf(fail, nonEmptyString),
    existingFile: existingFileOf(fail, projectDir),
    requiredOf: (obj, key, field) => {
      if (obj[key] === undefined) fail(`${field}.${key}`, "обязательное поле");
      return obj[key];
    },
    argv: (value, field) => {
      if (!Array.isArray(value) || value.length === 0 || value.some((a) => typeof a !== "string" || a.trim() === "")) {
        fail(field, "ожидается непустой массив строк");
      }
      return [...value];
    },
    httpUrl: (value, field) => {
      if (typeof value !== "string" || !/^https?:\/\/\S+$/i.test(value)) fail(field, "нужен адрес http:// или https://");
      return value;
    },
    envName: (value, field) => {
      if (typeof value !== "string" || !ENV_KEY_RE.test(value)) fail(field, `«${value}» не подходит под ${ENV_KEY_RE}`);
      return value;
    },
    roleRe: ROLE_RE,
    isAbsLike,
  };
}

/** Корень — объект без лишних полей; name по NAME_RE и равен имени каталога. */
function checkRootAndName(raw, c, projectDir) {
  if (!isObj(raw)) c.fail("(корень)", "ожидается объект JSON");
  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.includes(key)) c.fail(key, "неизвестное поле");
  }
  if (raw.name === undefined) c.fail("name", "обязательное поле");
  if (typeof raw.name !== "string" || !NAME_RE.test(raw.name)) {
    c.fail("name", `«${raw.name}» не подходит под ${NAME_RE}`);
  }
  if (raw.name !== path.basename(projectDir)) {
    c.fail("name", `«${raw.name}» не совпадает с именем каталога «${path.basename(projectDir)}»`);
  }
}

function parseMatch(raw, c) {
  const m = c.section(raw.match, "match", ["remotes", "dirs"]);
  const remotes = c.stringList(m.remotes, "match.remotes", {
    def: [],
    check: (r) => (remoteKey(r) === "" ? "после нормализации пусто" : null),
  });
  const dirs = c.stringList(m.dirs, "match.dirs", {
    def: [],
    check: (d) => (/[\\/]/.test(d) ? "нужно имя каталога, без разделителей пути" : null),
  });
  if (remotes.length + dirs.length === 0) c.fail("match", "нужен хотя бы один элемент в remotes или dirs");
  return { remotes, dirs };
}

function parseFrontDir(raw, c) {
  if (raw.frontDir === undefined) c.fail("frontDir", "обязательное поле");
  const front = tryNormalizeFrontDir(raw.frontDir);
  if (!front.ok) c.fail("frontDir", front.reason);
  return front.value;
}

function parseBase(raw, c) {
  const base = raw.base === undefined ? "/" : raw.base;
  if (typeof base !== "string" || !/^\/(?:[^\s?#\\/]+\/)*$/.test(base)) {
    c.fail("base", `«${base}» — путь должен начинаться и кончаться на «/»`);
  }
  return base;
}

function parseTheme(raw, c) {
  const t = c.section(raw.theme, "theme", ["className", "storageKey", "storageValues"]);
  const className = t.className === undefined ? "dark" : t.className;
  if (typeof className !== "string" || !CLASS_RE.test(className)) {
    c.fail("theme.className", `«${className}» — нужно одно имя класса`);
  }
  const storageKey = t.storageKey === undefined ? null : t.storageKey;
  if (storageKey !== null) c.nonEmptyString(storageKey, "theme.storageKey");
  const sv = c.section(t.storageValues, "theme.storageValues", ["light", "dark"]);
  const storageValues = {
    light: sv.light === undefined ? "light" : c.nonEmptyString(sv.light, "theme.storageValues.light"),
    dark: sv.dark === undefined ? "dark" : c.nonEmptyString(sv.dark, "theme.storageValues.dark"),
  };
  return { className, storageKey, storageValues };
}

function parsePresets(list, c) {
  if (list === undefined) return defaultPresets();
  if (!Array.isArray(list) || list.length === 0) c.fail("shots.presets", "ожидается непустой массив пресетов");
  const seen = new Set();
  return list.map((p, i) => {
    const at = `shots.presets[${i}]`;
    if (!isObj(p)) c.fail(at, "ожидается объект {name, width, height, theme}");
    for (const key of Object.keys(p)) {
      if (!["name", "width", "height", "theme"].includes(key)) c.fail(`${at}.${key}`, "неизвестное поле");
    }
    if (typeof p.name !== "string" || !PRESET_NAME_RE.test(p.name)) {
      c.fail(`${at}.name`, `«${p.name}» не подходит под ${PRESET_NAME_RE}`);
    }
    if (seen.has(p.name)) c.fail(`${at}.name`, `«${p.name}» повторяется`);
    seen.add(p.name);
    for (const dim of ["width", "height"]) {
      if (!Number.isInteger(p[dim]) || p[dim] <= 0) c.fail(`${at}.${dim}`, "нужно целое число больше 0");
    }
    if (p.theme !== "light" && p.theme !== "dark") c.fail(`${at}.theme`, "нужно light или dark");
    return { name: p.name, width: p.width, height: p.height, theme: p.theme };
  });
}

function parseShots(raw, c) {
  const s = c.section(raw.shots, "shots", ["presets", "states"]);
  const presets = parsePresets(s.presets, c);
  const seenStates = new Set();
  const states = c.stringList(s.states, "shots.states", {
    def: ["empty", "loading", "error"],
    check: (st) => {
      if (!STATE_RE.test(st)) return `«${st}» не подходит под ${STATE_RE}`;
      if (st === "ready") return "«ready» зарезервировано за обычным видом макета";
      if (seenStates.has(st)) return `«${st}» повторяется`;
      seenStates.add(st);
      return null;
    },
  });
  return { presets, states };
}

function parseDesignDoc(raw, c) {
  const designDoc = raw.designDoc === undefined ? "" : raw.designDoc;
  if (typeof designDoc !== "string") c.fail("designDoc", "ожидается строка");
  return designDoc;
}

export const FRAMEWORKS = ["react", "svelte", "astro"];

function parseFramework(raw, c) {
  if (raw.framework === undefined) return "react";
  if (!FRAMEWORKS.includes(raw.framework)) {
    c.fail("framework", `«${raw.framework}» — допустимо: ${FRAMEWORKS.map((f) => `"${f}"`).join(", ")}`);
  }
  return raw.framework;
}

const COMMIT_RE = /^[0-9a-f]{40}$/;
const HOME_RE = /^~(?:[\\/]|$)/;

/** raw (значение verify из project.json) -> нормализованный verify или null. check — fail, section, nonEmptyString, relPath. */
function parseVerify(raw, check) {
  const { fail, section, nonEmptyString, relPath } = check;
  if (raw === undefined || raw === null) return null;
  const v = section(raw, "verify", ["sources", "rules", "decisions", "tests", "mask"]);
  if (v.sources === undefined) fail("verify.sources", "обязательное поле");
  const src = section(v.sources, "verify.sources", ["repo", "commit"]);
  if (src.repo === undefined) fail("verify.sources.repo", "обязательное поле");
  nonEmptyString(src.repo, "verify.sources.repo");
  if (!HOME_RE.test(src.repo) && !path.isAbsolute(src.repo) && !/^[A-Za-z]:/.test(src.repo)) {
    fail("verify.sources.repo", "нужен путь от ~ или абсолютный");
  }
  if (src.commit === undefined) fail("verify.sources.commit", "обязательное поле");
  if (typeof src.commit !== "string" || !COMMIT_RE.test(src.commit)) {
    fail("verify.sources.commit", "нужен полный хеш коммита (40 знаков 0-9a-f)");
  }
  const jsonFile = (value, field, def) => {
    if (value === undefined) return def;
    const rel = relPath(value, field);
    if (!rel.endsWith(".json")) fail(field, `«${value}» — нужен файл .json`);
    return rel;
  };
  const mask = v.mask ?? [];
  if (!Array.isArray(mask) || mask.some((s) => typeof s !== "string" || s.trim() === "")) {
    fail("verify.mask", "нужен массив CSS-селекторов (непустые строки)");
  }
  return {
    sources: { repo: src.repo, commit: src.commit },
    rules: jsonFile(v.rules, "verify.rules", "rules.json"),
    decisions: jsonFile(v.decisions, "verify.decisions", "decisions.json"),
    tests: v.tests === undefined ? "tests" : relPath(v.tests, "verify.tests"),
    mask,
  };
}

/** Необязательный путь к существующему файлу от projects/<имя>/: undefined и null -> null. */
function optionalFile(value, field, c) {
  if (value === undefined || value === null) return null;
  const rel = c.relPath(value, field);
  c.existingFile(rel, field);
  return rel;
}

function parseCss(raw, c) {
  const css = c.section(raw.css, "css", ["entry", "sources", "extra"]);
  const entry = css.entry === undefined || css.entry === null ? null : c.relPath(css.entry, "css.entry");
  let sources = ["src"];
  if (css.sources !== undefined) {
    if (!Array.isArray(css.sources)) c.fail("css.sources", "ожидается массив строк");
    sources = css.sources.map((p, i) => c.relPath(p, `css.sources[${i}]`, { allowRoot: true }));
  }
  const extra = optionalFile(css.extra, "css.extra", c);
  return { entry, sources, extra };
}

function parseProductMap(raw, c) {
  if (raw.productMap === undefined || raw.productMap === null) return null;
  const pm = c.section(raw.productMap, "productMap", ["from", "path"]);
  if (pm.from === undefined) c.fail("productMap.from", "обязательное поле");
  if (pm.from !== "repo" && pm.from !== "project") c.fail("productMap.from", `«${pm.from}» — нужно repo или project`);
  if (pm.path === undefined) c.fail("productMap.path", "обязательное поле");
  const mapPath = c.relPath(pm.path, "productMap.path");
  if (!mapPath.endsWith(".md")) c.fail("productMap.path", `«${pm.path}» — нужен файл .md`);
  return { from: pm.from, path: mapPath };
}

/** Строковые переменные окружения из project.json. */
function parseEnvMap(value, at, { fail, isObj, envName, secretRe }) {
  const out = {};
  if (value === undefined) return out;
  if (!isObj(value)) fail(at, "ожидается объект {KEY: строка}");
  for (const [key, val] of Object.entries(value)) {
    envName(key, `${at}.${key}`);
    if (secretRe.test(key)) fail(`${at}.${key}`, "похоже на секрет: в project.json только имена ключей, значение — в envFile");
    if (typeof val !== "string") fail(`${at}.${key}`, "ожидается строка");
    out[key] = val;
  }
  return out;
}

/** stands.local.login -> { url, roles, defaultRole }; envFile — умолчание envFile роли. */
function parseLocalLogin(value, { c, envFile }) {
  const f = "stands.local.login";
  const loginRaw = c.section(value, f, ["url", "user", "passwordKey", "roles"]);
  const url = c.httpUrl(c.requiredOf(loginRaw, "url", f), `${f}.url`);
  const loginRole = (v, at) => {
    const r = c.section(v, at, ["user", "passwordKey", "envFile"]);
    return {
      user: c.nonEmptyString(c.requiredOf(r, "user", at), `${at}.user`),
      passwordKey: c.envName(c.requiredOf(r, "passwordKey", at), `${at}.passwordKey`),
      envFile: r.envFile === undefined ? envFile : c.relPath(r.envFile, `${at}.envFile`),
    };
  };
  let roles;
  if (loginRaw.roles === undefined) {
    // прежняя форма {url, user, passwordKey} — одна роль default
    roles = { default: loginRole({ user: loginRaw.user, passwordKey: loginRaw.passwordKey }, f) };
  } else {
    if (loginRaw.user !== undefined || loginRaw.passwordKey !== undefined) c.fail(f, "либо user и passwordKey, либо roles");
    if (!isObj(loginRaw.roles) || Object.keys(loginRaw.roles).length === 0) {
      c.fail(`${f}.roles`, "ожидается непустой объект {роль: {user, passwordKey}}");
    }
    roles = {};
    for (const [name, v] of Object.entries(loginRaw.roles)) {
      const at = `${f}.roles.${name}`;
      if (!ROLE_RE.test(name)) c.fail(at, `имя роли не подходит под ${ROLE_RE}`);
      roles[name] = loginRole(v, at);
    }
  }
  return { url, roles, defaultRole: Object.keys(roles)[0] };
}

/** stands.local.api и stands.local.web. */
function parseLocalServers(l, c) {
  const f = "stands.local";
  const apiRaw = c.section(c.requiredOf(l, "api", f), `${f}.api`, ["start", "url", "ready"]);
  const api = {
    start: c.argv(c.requiredOf(apiRaw, "start", `${f}.api`), `${f}.api.start`),
    url: c.httpUrl(c.requiredOf(apiRaw, "url", `${f}.api`), `${f}.api.url`),
    ready: c.httpUrl(c.requiredOf(apiRaw, "ready", `${f}.api`), `${f}.api.ready`),
  };
  const webRaw = c.section(c.requiredOf(l, "web", f), `${f}.web`, ["start", "url"]);
  const web = {
    start: c.argv(c.requiredOf(webRaw, "start", `${f}.web`), `${f}.web.start`),
    url: c.httpUrl(c.requiredOf(webRaw, "url", `${f}.web`), `${f}.web.url`),
  };
  return { api, web };
}

function parseLocalStand(value, c) {
  if (value === undefined || value === null) return null;
  const f = "stands.local";
  const l = c.section(value, f, ["compose", "envFile", "migrate", "beforeSeedSql", "seed", "seedEnv", "api", "web", "readyTimeoutSec", "login", "services", "env"]);
  const envMap = (v, at) => parseEnvMap(v, at, { fail: c.fail, isObj, envName: c.envName, secretRe: SECRET_KEY_RE });
  const compose = c.relPath(c.requiredOf(l, "compose", f), `${f}.compose`);
  const envFile = l.envFile === undefined ? ".env" : c.relPath(l.envFile, `${f}.envFile`);
  const migrate = c.argv(c.requiredOf(l, "migrate", f), `${f}.migrate`);
  const beforeSeedSql = l.beforeSeedSql === undefined ? [] : c.argv(l.beforeSeedSql, `${f}.beforeSeedSql`);
  const seed = c.argv(c.requiredOf(l, "seed", f), `${f}.seed`);
  const services = l.services === undefined ? null : c.argv(l.services, `${f}.services`);
  const apiEnv = envMap(l.env, `${f}.env`);
  const seedEnv = envMap(l.seedEnv, `${f}.seedEnv`);
  const { api, web } = parseLocalServers(l, c);
  const readyTimeoutSec = l.readyTimeoutSec === undefined ? 180 : l.readyTimeoutSec;
  if (!Number.isInteger(readyTimeoutSec) || readyTimeoutSec <= 0) c.fail(`${f}.readyTimeoutSec`, "нужно целое число больше 0");
  const login = parseLocalLogin(c.requiredOf(l, "login", f), { c, envFile });
  return { compose, envFile, migrate, beforeSeedSql, seed, seedEnv, services, env: apiEnv, api, web, readyTimeoutSec, login };
}

/**
 * Проверяет сырой JSON и подставляет умолчания. projectDir — каталог
 * projects/<имя>, в нём лежит project.json. Вычисленных полей репозитория тут
 * нет — их добавляет loadProject.
 */
export function validateProject(raw, projectDir) {
  const c = projectChecks(projectDir);
  checkRootAndName(raw, c, projectDir);
  const match = parseMatch(raw, c);
  const frontDir = parseFrontDir(raw, c);
  const base = parseBase(raw, c);
  const theme = parseTheme(raw, c);
  const readySelector = raw.readySelector === undefined ? "[data-ui-ready]" : c.nonEmptyString(raw.readySelector, "readySelector");
  const shots = parseShots(raw, c);
  const designDoc = parseDesignDoc(raw, c);
  const framework = parseFramework(raw, c);
  const dropVitePlugins = c.stringList(raw.dropVitePlugins, "dropVitePlugins", { def: [] });
  const wrapper = optionalFile(raw.wrapper, "wrapper", c);
  if (framework === "astro" && wrapper !== null) {
    c.fail("wrapper", "у framework \"astro\" обёртки нет: макет .astro сам берёт layout проекта");
  }
  const css = parseCss(raw, c);
  const productMap = parseProductMap(raw, c);
  const st = c.section(raw.stands, "stands", ["local", "develop"]);
  const local = parseLocalStand(st.local, c);
  const verify = parseVerify(raw.verify, c);
  const develop = st.develop === undefined || st.develop === null ? null : parseDevelopStand(st.develop, c);

  return {
    name: raw.name,
    match,
    frontDir,
    base,
    theme,
    readySelector,
    shots,
    designDoc,
    framework,
    dropVitePlugins,
    wrapper,
    css,
    productMap,
    stands: { local, develop },
    verify,
    projectDir,
  };
}

/** Читает и проверяет projects/<имя>/project.json. Битый файл — UiError 2 с путём. */
function readProject(projectDir) {
  const file = path.join(projectDir, "project.json");
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    throw new UiError(`${file}: не читается — ${err.message}`, 2);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new UiError(`${file}: неверный JSON — ${err.message}`, 2);
  }
  return validateProject(raw, projectDir);
}

/** Проверенные проекты по имени каталога; подкаталоги без project.json пропускаются. */
export function listProjects(projectsDir = PROJECTS_DIR) {
  let names;
  try {
    names = fs.readdirSync(projectsDir).sort();
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  const projects = [];
  for (const name of names) {
    const dir = path.join(projectsDir, name);
    let isProject = false;
    try {
      isProject = fs.statSync(dir).isDirectory() && fs.existsSync(path.join(dir, "project.json"));
    } catch {
      isProject = false;
    }
    if (isProject) projects.push(readProject(dir));
  }
  return projects;
}

/** Ключ remote для сравнения подстрокой: регистр, `\`, хвостовые `/` и `.git` не важны. */
export function remoteKey(s) {
  let key = String(s).trim().toLowerCase().replaceAll("\\", "/");
  key = key.replace(/\/+$/, "");
  key = key.replace(/\.git$/, "");
  key = key.replace(/\/+$/, "");
  return key;
}

/**
 * Проект, подходящий под { remote, repoName }, или null. Чистая функция.
 * Оценка — (вид, длина): remote (2) бьёт dirs (1), длиннее бьёт короче,
 * при равенстве побеждает имя, первое по алфавиту.
 */
export function matchProject(projects, { remote = "", repoName = "" } = {}) {
  const rk = remoteKey(remote);
  const repo = String(repoName).toLowerCase();
  const byName = [...projects].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  let best = null;
  let bestScore = [0, 0];
  for (const project of byName) {
    let score = [0, 0];
    const consider = (kind, length) => {
      if (kind > score[0] || (kind === score[0] && length > score[1])) score = [kind, length];
    };
    for (const r of project.match?.remotes ?? []) {
      const key = remoteKey(r);
      if (rk !== "" && key !== "" && rk.includes(key)) consider(2, key.length);
    }
    for (const d of project.match?.dirs ?? []) {
      if (d.toLowerCase() === repo) consider(1, d.length);
    }
    if (score[0] === 0) continue;
    if (score[0] > bestScore[0] || (score[0] === bestScore[0] && score[1] > bestScore[1])) {
      best = project;
      bestScore = score;
    }
  }
  return best;
}

/** designDoc -> абсолютный путь или null (правило в шапке файла). */
export function resolveDesignDoc(designDoc, repoRoot) {
  if (!designDoc) return null;
  if (designDoc === "~") return os.homedir();
  if (designDoc.startsWith("~/") || designDoc.startsWith("~\\")) {
    return path.join(os.homedir(), designDoc.slice(2));
  }
  if (path.isAbsolute(designDoc)) return designDoc;
  return path.resolve(repoRoot, designDoc);
}

/** Путь карты продукта: from=project — от projectDir, from=repo — от repoRoot; null без карты. */
export function resolveProductMap(productMap, { repoRoot, projectDir }) {
  if (!productMap) return null;
  return path.join(productMap.from === "project" ? projectDir : repoRoot, productMap.path);
}

function gitOut(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).replace(/[\r\n]+$/, "");
}

/** Общий каталог git (`.git` основного репозитория); относительный путь — от repoRoot. */
export function gitCommonDir(repoRoot) {
  return path.resolve(repoRoot, gitOut(repoRoot, ["rev-parse", "--git-common-dir"]));
}

function repoInfo(cwd) {
  let root;
  try {
    root = path.resolve(gitOut(cwd, ["rev-parse", "--show-toplevel"]));
  } catch (err) {
    if (err.code === "ENOENT") throw new UiError("git не найден в PATH", 2);
    throw new UiError(`Не git-репозиторий: ${cwd}`, 2);
  }
  let repoName;
  try {
    repoName = path.basename(path.dirname(gitCommonDir(root))).toLowerCase();
  } catch {
    throw new UiError(`Не git-репозиторий: ${cwd}`, 2);
  }
  let remote = "";
  try {
    remote = gitOut(root, ["remote", "get-url", "origin"]);
  } catch {
    remote = "";
  }
  return { repoRoot: root, repoName, remote };
}

/**
 * Проект для текущего каталога (по правилу сопоставления) или по имени.
 * Синхронно; ошибки — UiError с кодом 2.
 */
export function loadProject({ cwd = process.cwd(), name = null, projectsDir = PROJECTS_DIR } = {}) {
  const info = repoInfo(path.resolve(cwd));
  let project;
  if (name !== null) {
    const dir = path.join(projectsDir, name);
    const file = path.join(dir, "project.json");
    if (!NAME_RE.test(name) || !fs.existsSync(file)) {
      throw new UiError(`Проект «${name}» не найден: нет ${file}`, 2);
    }
    project = readProject(dir);
  } else {
    project = matchProject(listProjects(projectsDir), info);
    if (!project) {
      throw new UiError(
        `Проект не настроен в оснастке: remote «${info.remote || "нет origin"}», репозиторий «${info.repoName}», корень ${info.repoRoot}.\n` +
          `Заведи настройки: ${path.join(projectsDir, "<имя>", "project.json")}`,
        2,
      );
    }
  }
  const frontRoot = path.resolve(info.repoRoot, project.frontDir);
  return {
    ...project,
    repoRoot: info.repoRoot,
    repoName: info.repoName,
    remote: info.remote,
    frontRoot,
    uiLocal: path.join(frontRoot, ".ui-local"),
    designDocPath: resolveDesignDoc(project.designDoc, info.repoRoot),
    productMapPath: resolveProductMap(project.productMap, { repoRoot: info.repoRoot, projectDir: project.projectDir }),
  };
}

/** Вынимает `--project x` / `--project=x` из argv: { name, rest }. */
export function takeProjectFlag(argv) {
  let name = null;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    let value = null;
    if (arg === "--project") {
      value = argv[++i];
      if (value === undefined || value === "" || value.startsWith("-")) {
        throw new UiError("После --project нужно имя проекта.", 2);
      }
    } else if (arg.startsWith("--project=")) {
      value = arg.slice("--project=".length);
      if (value === "") throw new UiError("После --project= нужно имя проекта.", 2);
    } else {
      rest.push(arg);
      continue;
    }
    if (name !== null) throw new UiError("--project указан дважды.", 2);
    name = value;
  }
  return { name, rest };
}
