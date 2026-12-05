// stand-auth — вход в браузере, сессии и файлы учётки develop (harness-lj61, вынос из stand.mjs).
// Пароли не печатаются и не пишутся в stand.json и логи. Модуль не касается сети машины и чужих процессов.
//
// Файл учётки роли develop: UTF-8 JSON {"user","password"}, необязательно "basic": {"user","password"} — HTTP Basic
// шлюза стенда. Читает stand.mjs (up, role), пишет `stand account` (writeDevelopAccount) с правами 0600.
//
// API: signIn, switchStorageState, mergeStorageState, writeJson, readJsonOrNull, sharedStateFile,
// readDevelopAccount(file, role, setup?) -> {user, password, basic?}, writeDevelopAccount(file, user, basic?) -> пароль.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { launchBrowser } from "./common.mjs";
import { UiError } from "./project.mjs";
import { READY_TIMEOUT_MS } from "./shots.mjs";

const USER_SELECTOR = "form input:not([type=password]):not([type=hidden]):not([type=checkbox]):not([type=radio])";
const PASSWORD_SELECTOR = "input[type=password]";
const FORMAT = 'формат {"user","password"}, необязательно "basic"';

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const nonEmpty = (v) => typeof v === "string" && v !== "";

const sameKey = (a, b, keys) => keys.every((k) => a?.[k] === b?.[k]);

/**
 * Смена роли в сессии браузера: из existing уходят cookie (name+domain+path) и origin, которые есть в fresh
 * или в сессиях любой роли (roleStates), затем добавляется fresh; прочие поля — как у mergeStorageState.
 * При roleStates = [] результат равен mergeStorageState(existing, fresh).
 */
export function switchStorageState(existing, fresh, roleStates) {
  const gone = [fresh, ...roleStates];
  const cookies = (existing?.cookies ?? []).filter((c) => !gone.some((st) => (st?.cookies ?? []).some((g) => sameKey(c, g, ["name", "domain", "path"]))));
  const origins = (existing?.origins ?? []).filter((o) => !gone.some((st) => (st?.origins ?? []).some((g) => g.origin === o.origin)));
  return { ...(existing ?? {}), ...fresh, cookies: [...cookies, ...(fresh?.cookies ?? [])], origins: [...origins, ...(fresh?.origins ?? [])] };
}

/** Слияние сессии браузера: чужие cookie и origin сохраняются, совпавшие по ключу заменяются. */
export const mergeStorageState = (existing, fresh) => switchStorageState(existing, fresh, []);

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** JSON-файл или null, если файла нет или он не читается. */
export function readJsonOrNull(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** browser-state.json, который читает Playwright MCP проекта. */
export const sharedStateFile = (d, project) => path.join(d.home, ".config", "harness", project.name, "browser-state.json");

/** Вход через браузер -> storageState (записан в authFile). Пароль нигде не печатается; role — только для текста отказа. */
export async function signIn(d, { loginUrl, user, password, httpCredentials, authFile, role }) {
  const pw = await d.loadPlaywright();
  const browser = await launchBrowser(pw);
  try {
    const context = await browser.newContext(httpCredentials ? { httpCredentials } : {});
    try {
      const page = await context.newPage();
      const loginPath = new URL(loginUrl).pathname;
      try {
        await page.goto(loginUrl, { waitUntil: "load" });
        await page.waitForSelector(PASSWORD_SELECTOR, { state: "visible", timeout: READY_TIMEOUT_MS });
        await page.fill(USER_SELECTOR, user);
        await page.fill(PASSWORD_SELECTOR, password);
        await page.press(PASSWORD_SELECTOR, "Enter");
        await page.waitForURL((u) => new URL(u).pathname !== loginPath, { timeout: READY_TIMEOUT_MS });
      } catch {
        throw new UiError(`вход не удался${role ? ` (роль ${role})` : ""}: ${loginUrl}`, 1);
      }
      const state = await context.storageState();
      writeJson(authFile, state);
      return state;
    } finally {
      await context.close?.().catch?.(() => {});
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * Файл учётки роли develop -> { user, password, basic? }. Нет файла — UiError 1 с командой `stand account`
 * и (при заданном setup) строкой «как выдать роль на стенде»; нечитаемый, не JSON или с неверными полями — UiError 1.
 */
export function readDevelopAccount(file, role, setup) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw new UiError(`файл учётки develop не читается: ${file} (${err.code})`, 1);
    const how = setup ? `\nкак выдать роль на стенде: ${setup}` : "";
    throw new UiError(`нет файла учётки develop: ${file} (роль ${role}); ${FORMAT}; заведи учётку на стенде и запиши файл: stand account --role ${role} --user <логин>${how}`, 1);
  }
  let creds;
  try {
    creds = JSON.parse(text);
  } catch {
    throw new UiError(`файл учётки develop не JSON: ${file}; ${FORMAT}`, 1);
  }
  const basicOk = creds?.basic === undefined || (isObject(creds.basic) && nonEmpty(creds.basic.user) && nonEmpty(creds.basic.password));
  if (!isObject(creds) || !nonEmpty(creds.user) || !nonEmpty(creds.password) || !basicOk) {
    throw new UiError(`файл учётки develop: поля должны быть строками: ${file}; ${FORMAT}`, 1);
  }
  return { user: creds.user, password: creds.password, ...(creds.basic ? { basic: { user: creds.basic.user, password: creds.basic.password } } : {}) };
}

/** Пароль: 24 символа base64url; пока в нём нет строчной, заглавной и цифры — заново. */
function generatePassword() {
  for (;;) {
    const password = randomBytes(18).toString("base64url");
    if (/[a-z]/.test(password) && /[A-Z]/.test(password) && /\d/.test(password)) return password;
  }
}

/** Файл учётки роли: {user, password[, basic]} с новым паролем, права 0600 с момента записи (временный файл и подмена), прежний файл перезаписывается. Возвращает пароль. */
export function writeDevelopAccount(file, user, basic) {
  const password = generatePassword();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ user, password, ...(basic ? { basic } : {}) }, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  return password;
}
