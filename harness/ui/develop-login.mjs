// develop-login — разбор stands.develop из project.json и путь файла учётки (harness-lj61).
// Шов схемы: project.mjs зовёт parseDevelopStand со своими проверками (check), сам он project.mjs не импортирует.
//
//  stands.develop.url                       http(s)-адрес общего стенда
//  stands.develop.writes                    boolean, по умолчанию false
//  stands.develop.login.url                 страница входа, одна для всех ролей
//  stands.develop.login — одна из двух форм:
//    {url, credentials}                     прежняя; грузится как roles {default: {credentials}}
//    {url, roles: {<роль>: {credentials, setup?}}}
//                                           roles — непустой объект; <роль> — ROLE_RE; первая по порядку — роль по умолчанию;
//                                           credentials — файл учётки .json (относительный от projects/<имя>/ оснастки,
//                                           `~/…` или абсолютный; `..` — ошибка); setup — непустая строка: как выдать роль
//                                           на стенде (её печатает отказ «нет файла учётки», читает validator)
// Загруженный вид: { url, login: { url, roles: {<роль>: {credentials, setup?}}, defaultRole }, writes }.

import os from "node:os";
import path from "node:path";

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * stands.develop (непустой объект) -> { url, login, writes }.
 * check — замыкания validateProject: fail, section, requiredOf, httpUrl, nonEmptyString, relPath, roleRe, isAbsLike.
 */
export function parseDevelopStand(raw, check) {
  const { fail, section, requiredOf, httpUrl, nonEmptyString, relPath, roleRe, isAbsLike } = check;
  const credentialsPath = (value, field) => {
    nonEmptyString(value, field);
    const s = value.trim().replaceAll("\\", "/");
    if (s.split("/").includes("..")) fail(field, `путь «${value}» не должен содержать ..`);
    if (!s.toLowerCase().endsWith(".json")) fail(field, `«${value}» — нужен файл .json`);
    if (isAbsLike(s) || s.startsWith("~/")) return s;
    return relPath(s, field);
  };

  const f = "stands.develop";
  const d = section(raw, f, ["url", "login", "writes"]);
  const url = httpUrl(requiredOf(d, "url", f), `${f}.url`);
  const writes = d.writes ?? false;
  if (typeof writes !== "boolean") fail(`${f}.writes`, "ожидается true или false");
  const at = `${f}.login`;
  const l = section(requiredOf(d, "login", f), at, ["url", "credentials", "roles"]);
  const loginUrl = httpUrl(requiredOf(l, "url", at), `${at}.url`);

  let roles;
  if (l.roles === undefined) {
    roles = { default: { credentials: credentialsPath(requiredOf(l, "credentials", at), `${at}.credentials`) } };
  } else {
    if (l.credentials !== undefined) fail(at, "либо credentials, либо roles");
    if (!isObject(l.roles) || Object.keys(l.roles).length === 0) fail(`${at}.roles`, "ожидается непустой объект {роль: {credentials}}");
    roles = {};
    for (const [name, value] of Object.entries(l.roles)) {
      const roleAt = `${at}.roles.${name}`;
      if (!roleRe.test(name)) fail(roleAt, `имя роли не подходит под ${roleRe}`);
      const r = section(value, roleAt, ["credentials", "setup"]);
      roles[name] = { credentials: credentialsPath(requiredOf(r, "credentials", roleAt), `${roleAt}.credentials`) };
      if (r.setup !== undefined) roles[name].setup = nonEmptyString(r.setup, `${roleAt}.setup`);
    }
  }
  return { url, login: { url: loginUrl, roles, defaultRole: Object.keys(roles)[0] }, writes };
}

/** Файл учётки develop: относительный — от projectDir, `~/…` — от домашнего каталога, иначе абсолютный. */
export function resolveDevelopCredentials(credentials, projectDir) {
  if (credentials.startsWith("~/") || credentials.startsWith("~\\")) {
    return path.join(os.homedir(), credentials.slice(2));
  }
  if (path.isAbsolute(credentials)) return path.resolve(credentials);
  return path.join(projectDir, credentials);
}
