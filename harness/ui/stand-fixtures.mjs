// Общие подготовка и фейки тестов stand (harness-iqoo.3, вынесены в harness-9w7o.12): docker, процессы, vite и браузер — фейки.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { UiError, loadProject } from "./project.mjs";
import { fakePlaywright, makeProjectsDir, makeRepo } from "./testkit.mjs";

export const PASSWORD = "S3cret-demo-pass";
export const DEV_PASSWORD = "Dev-app-pass-7";
export const BASIC_PASSWORD = "B@sic:pass/1";
export const ADMIN_PW = "Adm1n-pass-Zq9";

export const CONFIG = {
  name: "ui-b1",
  services: {
    postgres: {
      image: "postgres:17-alpine",
      container_name: "my-app-postgres",
      environment: { POSTGRES_USER: "my-app", POSTGRES_PASSWORD: "fixture-password", POSTGRES_DB: "my-app" },
      ports: [{ mode: "ingress", target: 5432, published: "5433", protocol: "tcp" }],
    },
    redis: {
      image: "redis:8-alpine",
      container_name: "my-app-redis",
      ports: [{ mode: "ingress", target: 6379, published: "6379", protocol: "tcp" }],
    },
  },
  volumes: { "my-app-postgres": { name: "ui-b1_my-app-postgres" } },
};

export const PROXY = {
  "/api": { target: "http://localhost:3000", changeOrigin: true, timeout: 600000, proxyTimeout: 600000 },
};

export const ROLES = {
  initiator: { user: "demo-fixture", passwordKey: "SEED_DEMO_PASSWORD" },
  admin: { user: "admin-fixture", passwordKey: "ADMIN_PASSWORD", envFile: ".env" },
};

function projectJson({ roles = false, beforeSeedSql = null, services = null } = {}) {
  const project = {
    name: "demo",
    match: { dirs: ["fixture-repo"] },
    frontDir: "app",
    stands: {
      local: {
        compose: "docker/compose.dev.yml",
        envFile: ".env.local",
        migrate: ["pnpm", "--filter", "@my-app/api", "exec", "prisma", "migrate", "deploy"],
        seed: ["pnpm", "--filter", "@my-app/api", "exec", "tsx", "prisma/seed.ts"],
        seedEnv: { SEED_DEMO: "1" },
        api: { start: ["pnpm", "--filter", "@my-app/api", "dev"], url: "http://localhost:3000", ready: "http://localhost:3000/api/health" },
        web: { start: ["pnpm", "--filter", "@my-app/web", "dev"], url: "http://localhost:5173" },
        readyTimeoutSec: 2,
        login: { url: "http://localhost:5173/login", user: "demo-fixture", passwordKey: "SEED_DEMO_PASSWORD" },
      },
      develop: {
        url: "https://dev.example.test",
        login: { url: "https://dev.example.test/login", credentials: "develop.json" },
      },
    },
  };
  if (roles) project.stands.local.login = { url: "http://localhost:5173/login", roles: structuredClone(ROLES) };
  if (beforeSeedSql) project.stands.local.beforeSeedSql = beforeSeedSql;
  if (services) Object.assign(project.stands.local, services);
  return project;
}

/** roles: у стенда две роли, пароль admin — в `.env` (adminKey: false — файл есть, ключа в нём нет). */
export function setup(t, { envFile = true, develop = true, basic = false, roles = false, adminKey = true, beforeSeedSql = null, services = null } = {}) {
  const repo = makeRepo();
  t.after(repo.cleanup);
  if (envFile) fs.writeFileSync(path.join(repo.root, ".env.local"), `SEED_DEMO_PASSWORD=${PASSWORD}\n`);
  if (roles) fs.writeFileSync(path.join(repo.root, ".env"), adminKey ? `ADMIN_PASSWORD=${ADMIN_PW}\nSEED_DEMO=1\n` : "OTHER_KEY=1\n");
  const creds = { user: "dev", password: DEV_PASSWORD };
  if (basic) creds.basic = { user: "gate", password: BASIC_PASSWORD };
  const projects = makeProjectsDir({ demo: projectJson({ roles, beforeSeedSql, services }) }, develop ? { "demo/develop.json": JSON.stringify(creds) } : {});
  t.after(projects.cleanup);
  const project = loadProject({ cwd: repo.root, name: "demo", projectsDir: projects.dir });
  const home = path.join(repo.base, "home");
  return {
    repo,
    project,
    home,
    standFile: path.join(project.uiLocal, "b1", "stand.json"),
  };
}

export function makeDeps(env, opts = {}) {
  const calls = { docker: [], other: [], starts: [], kills: [], out: [], warns: [], browserLoads: 0 };
  const { pw, log } = fakePlaywright(opts);
  let nextPort = 50001;
  let nextPid = 101;
  const info = new Map();
  let clock = 0;
  const deps = {
    platform: "linux",
    env: { PATH: "x" },
    home: env.home,
    run: async (spec, { cwd, env: runEnv }) => {
      if (spec.file === "docker") {
        calls.docker.push(spec.args);
        if (spec.args.includes("config")) return { code: 0, stdout: JSON.stringify(CONFIG), stderr: "" };
        if (spec.args.includes("up") && opts.upFail) {
          return {
            code: 1,
            stdout: "",
            stderr: 'pulling\nError response from daemon: Conflict. The container name "/ui-b1-postgres" is already in use',
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      }
      calls.other.push({ spec, cwd, env: runEnv });
      const isSeed = JSON.stringify(spec).includes("seed.ts");
      return { code: 0, stdout: isSeed ? `seed ${runEnv.SEED_DEMO_PASSWORD} ${runEnv.DATABASE_URL}\n` : `migrated\n${opts.migrateOut ?? ""}`, stderr: "" };
    },
    start: async (spec, { cwd, env: startEnv }) => {
      const pid = nextPid++;
      calls.starts.push({ spec, cwd, env: startEnv });
      info.set(pid, { image: "/x/node", commandLine: [spec.file, ...spec.args].join(" ") });
      return { pid };
    },
    processInfo: async (pid) => (opts.noInfo?.includes(pid) ? null : info.get(pid) ?? null),
    killTree: async (pid) => void calls.kills.push(pid),
    freePort: async () => nextPort++,
    fetch: async () => ({ status: opts.fetchStatus ?? 200 }),
    sleep: async (ms) => void (clock += ms),
    now: () => clock,
    loadPlaywright: async () => (calls.browserLoads++, pw),
    write: (text) => void calls.out.push(text),
    warn: (text) => void calls.warns.push(text),
  };
  return { deps, calls, pwLog: log };
}

export function standFixture(t, projectOptions, fakeOptions) {
  const env = setup(t, projectOptions);
  return { env, ...makeDeps(env, fakeOptions) };
}

export function readLogs(project, task = "b1") {
  const dir = path.join(project.uiLocal, task, "logs");
  if (!fs.existsSync(dir)) return "";
  return fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("\n");
}

export const rejectsUi = async (fn, code, pattern) => {
  await assert.rejects(fn, (err) => {
    assert.ok(err instanceof UiError, String(err?.stack ?? err));
    assert.equal(err.code, code);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
};
