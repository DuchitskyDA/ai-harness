// Общий помощник тестов шва и срезов: временные git-репозитории и каталоги
// настроек. Всё создаётся только в os.tmpdir() и убирается cleanup().

import { IPV4_LOOPBACK } from "./common.mjs";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadProject } from "./project.mjs";

export const FIXTURE_PROJECTS = path.join(import.meta.dirname, "fixtures", "projects");

export const FIXTURE_REMOTE = "https://example.invalid/harness/ui-fixture.git";

// Тесты могут запускаться из git-хука: унаследованные GIT_DIR и подобные
// переменные увели бы git во временных репозиториях в чужой репозиторий.
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_OBJECT_DIRECTORY"]) {
  delete process.env[key];
}

/** git в каталоге cwd -> stdout.trim(). */
export function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** Временный каталог с длинным (настоящим) путём: os.tmpdir() бывает в формате Windows 8.3, а git отдаёт длинный. */
function tmpBase(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/**
 * Репозиторий base/fixture-repo с коммитом, каталогом frontDir и (если remote не null)
 * origin. worktree: true добавляет base/fixture-wt.
 */
export function makeRepo({ remote = FIXTURE_REMOTE, frontDir = "app", worktree = false } = {}) {
  const base = tmpBase("ui-test-");
  const root = path.join(base, "fixture-repo");
  const wt = path.join(base, "fixture-wt");
  const cleanup = () => {
    try {
      git(root, "worktree", "remove", "--force", wt);
    } catch {
      // worktree не создавали или он уже убран
    }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  };
  try {
    fs.mkdirSync(root);
    git(root, "-c", "init.defaultBranch=main", "init", "-q");
    fs.mkdirSync(path.join(root, frontDir), { recursive: true });
    git(
      root,
      "-c", "user.name=ui-test",
      "-c", "user.email=ui-test-fixture",
      "-c", "commit.gpgsign=false",
      "commit", "-q", "--allow-empty", "--no-verify", "-m", "init",
    );
    if (remote !== null) git(root, "remote", "add", "origin", remote);
    if (worktree) git(root, "worktree", "add", "-q", wt);
  } catch (err) {
    cleanup();
    throw err;
  }
  return { base, root, worktree: worktree ? wt : null, cleanup };
}

/**
 * Репозиторий + каталог настроек + загруженный проект "ui" (frontDir app) -> { repo, kit, project, cleanup }.
 * raw — поля project.json поверх name, match и frontDir; files — как у makeProjectsDir.
 */
export function makeUiProject({ raw = {}, files = {} } = {}) {
  const repo = makeRepo();
  let kit;
  try {
    kit = makeProjectsDir({ ui: { name: "ui", match: { remotes: ["example.invalid/harness/ui-fixture"] }, frontDir: "app", ...raw } }, files);
    const project = loadProject({ cwd: repo.root, name: "ui", projectsDir: kit.dir });
    return { repo, kit, project, cleanup: () => (kit.cleanup(), repo.cleanup()) };
  } catch (err) {
    kit?.cleanup();
    repo.cleanup();
    throw err;
  }
}

/**
 * Каталог настроек: projects — { имя: объект (или строка как есть) } -> dir/<имя>/project.json;
 * files — { "<имя>/<путь>": текст }.
 */
export function makeProjectsDir(projects, files = {}) {
  const dir = tmpBase("ui-projects-");
  for (const [name, value] of Object.entries(projects)) {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    fs.writeFileSync(path.join(dir, name, "project.json"), text);
  }
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) };
}

/** failLogin: true — вход любого не удаётся; строка — не удаётся вход только этого логина. Cookie sid = введённый логин. */
export function fakePlaywright({ failLogin = false } = {}) {
  const log = { contexts: [], gotos: [], fills: [], presses: [], launches: 0, closes: 0 };
  const browser = {
    newContext: async (options) => {
      log.contexts.push(options);
      let user = null; // первый fill формы — логин, второй — пароль
      let fillCount = 0;
      const page = {
        goto: async (url) => void log.gotos.push(url),
        waitForSelector: async () => {},
        fill: async (selector, value) => {
          log.fills.push([selector, value]);
          if (fillCount++ === 0) user = value;
        },
        press: async (selector, key) => void log.presses.push([selector, key]),
        waitForURL: async () => {
          if (failLogin === true || (failLogin && failLogin === user)) throw new Error("Timeout 15000ms exceeded");
        },
      };
      return {
        newPage: async () => page,
        storageState: async () => ({ cookies: [{ name: "sid", value: user ?? "v", domain: IPV4_LOOPBACK, path: "/" }], origins: [] }),
        close: async () => {},
      };
    },
    close: async () => void log.closes++,
  };
  return {
    pw: { chromium: { launch: async () => (log.launches++, browser) } },
    log,
  };
}
