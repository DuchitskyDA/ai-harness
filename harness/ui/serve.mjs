// serve — dev-сервер макетов поверх vite-конфига проекта (harness-ly5f.2).
//
// Раскладка <frontRoot>/.ui-local/ (полностью — в layout.mjs):
//   <фича>/<вариант>.tsx   макет: export default компонента без пропсов; прочие файлы фичи макетами не считаются
//   index.html, _ui/       ЭТО пишет serve, перезаписывая при каждом старте: entry.tsx, state.ts, wrapper.tsx,
//                          local.css, vite-cache/ (uiLocalPaths). Корень vite — .ui-local.
//   Перед первой записью — ensureUiLocal(project).
//
// Контракт serve <-> shots <-> макет:
//   - Адрес макета: <url><фича>/<вариант>?theme=light|dark[&state=<из shots.states>].
//     url = http://<host>:<порт><base>. Неизвестный маршрут — элемент [data-ui-missing]
//     с текстом `Макет не найден: <фича>/<вариант>`.
//   - index.html до загрузки entry: при theme = light|dark выполняет
//     <html>.classList.toggle(theme.className, theme === "dark"); если задан theme.storageKey —
//     пишет localStorage[storageKey] = storageValues[theme] (в try). Без theme ничего не делает.
//   - После монтирования макета entry ставит атрибут data-ui-ready на <html>.
//   - _ui/state.ts экспортирует MOCK_STATES (= shots.states) и useMockState(): "ready" или
//     состояние из ?state; неизвестное значение — "ready". Макет: import ... from "../_ui/state".
//     Там же routeOf(pathname, base) -> { route, key } и mockName(key) -> "фича/вариант" | null:
//     маршрут страницы и ключ glob-а `../<фича>/<вариант>.tsx` (их использует entry).
//   - wrapper копируется в _ui/wrapper.tsx (импорты резолвятся из node_modules проекта);
//     экспорт по умолчанию — ({ children }); при wrapper = null обёртки нет.
//   - _ui/local.css: `@import "<css.entry относительно _ui>";`, затем по строке
//     `@source "<каталог относительно _ui>";` на каждый css.sources, затем текст css.extra. Пути — через `/`.
//   - dropVitePlugins: список плагинов сплющить и выкинуть те, чей name начинается с любой строки списка.
//   - Страница макета: GET <base><фича>/<вариант> отдаёт index.html (свой pre-middleware `harness-ui:pages`):
//     без него vite на запрос без навигационных заголовков (fetch, curl) отдаёт JS модуля макета.
//     GET <base> — 200 text/html: на этом стоит готовность shots.
//
// API среза:
//   startServer(project, { port = 0, host = "IPv4 loopback" } = {}) -> { url, stop }; stop() возвращает
//   Promise, повторный вызов безвреден.
//   cli(argv, ctx = {}) — ctx = { cwd?, projectsDir?, signal? }; --project через takeProjectFlag; проект —
//   loadProject({ cwd: ctx.cwd ?? process.cwd(), name, projectsDir: ctx.projectsDir }). Первой строкой
//   stdout — url, затем работает до SIGINT/SIGTERM (или ctx.signal — только для теста), потом stop и код 0.
//   cli возвращает код и не вызывает process.exit; UiError печатает диспетчер.
//
// Импорт модуля без побочных эффектов: vite подключается только внутри функций, из node_modules проекта
// (оснастка vite не ставит и не держит). Шаблоны служебных файлов — строки этого модуля.
//
// framework проекта (project.mjs): "react" — этот модуль; "svelte" — тот же vite, служебные файлы и плагины —
// serve-svelte.mjs; "astro" — dev-сервер Astro проекта, serve-astro.mjs. Контракт адреса и готовности общий.

import fs from "node:fs";
import path from "node:path";

import { IPV4_LOOPBACK, parseArgs } from "./common.mjs";
import { ensureUiLocal, uiLocalPaths } from "./layout.mjs";
import { UiError, loadProject, takeProjectFlag } from "./project.mjs";
import { buildViteConfig, checkPort, probePort, renderIndexHtml, renderLocalCss, renderState, resolveVite } from "./serve-shared.mjs";

export {
  buildViteConfig, checkPort, dropPlugins, findPackage, importProjectPackage, linkedNodeModules, pageRewrite,
  pagesPlugin, probePort, renderIndexHtml, renderLocalCss, renderState, resolveVite, themeScriptLines,
} from "./serve-shared.mjs";

const VITE_ENV = { command: "serve", mode: "development", isSsrBuild: false, isPreview: false };

export function renderEntry(project) {
  const wrapped = project.wrapper != null;
  return String.raw`// @ts-nocheck
// Служебный файл оснастки ui: serve перезаписывает его при каждом старте. Руками не правь.
import { StrictMode, Suspense, lazy, useEffect } from "react";
import { createRoot } from "react-dom/client";
import "./local.css";
${wrapped ? 'import Wrapper from "./wrapper";\n' : ""}import { mockName, routeOf } from "./state";

const modules = import.meta.glob([
  "../*/*.tsx",
  "!../_ui/**",
  "!../*/_*.tsx",
  "!../*/*.test.tsx",
]);
const base = import.meta.env.BASE_URL;

// lazy() создаётся один раз на модуль: новый lazy на каждый рендер — новый тип компонента, и Suspense не выходит из ожидания.
const mocks = new Map(
  Object.entries(modules).flatMap(([key, load]) => (mockName(key) === null ? [] : [[key, lazy(load)]])),
);
const names = [...mocks.keys()].map(mockName).sort();

const page = { fontFamily: "system-ui, sans-serif", padding: 24 };

function Index() {
  return (
    <main style={page}>
      <h1 style={{ fontSize: 18, margin: "0 0 12px" }}>Макеты</h1>
      {names.length === 0 ? (
        <p>Макетов нет: положи файл в .ui-local/фича/вариант.tsx</p>
      ) : (
        <ul>
          {names.map((name) => (
            <li key={name}>
              <a href={base + name}>{name}</a>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}

function Missing({ route }) {
  return (
    <main style={page}>
      <p data-ui-missing>{"Макет не найден: " + route}</p>
      <p>{"Доступные: " + (names.length ? names.join(", ") : "ни одного")}</p>
    </main>
  );
}

// Внутри Suspense: эффект сработает, когда макет загружен и показан.
function Ready() {
  useEffect(() => {
    document.documentElement.setAttribute("data-ui-ready", "");
  }, []);
  return null;
}

const { route, key } = routeOf(location.pathname, base);
const Mock = key === null ? undefined : mocks.get(key);
let app;
if (route === "") {
  app = <Index />;
} else if (Mock) {
  const shown = (
    <Suspense fallback={null}>
      <Mock />
      <Ready />
    </Suspense>
  );
  app = ${wrapped ? "<Wrapper>{shown}</Wrapper>" : "shown"};
} else {
  app = <Missing route={route} />;
}

createRoot(document.getElementById("root")).render(<StrictMode>{app}</StrictMode>);
`;
}

/**
 * Перезаписывает служебные файлы .ui-local: index.html, _ui/{entry.tsx,state.ts,local.css} и при
 * wrapper — _ui/wrapper.tsx (побайтовая копия); без wrapper старый файл удаляется. Макеты, shots/ и
 * compare/ не трогает. -> список записанных путей.
 */
export function writeServiceFiles(project) {
  ensureUiLocal(project);
  const paths = uiLocalPaths(project);
  fs.mkdirSync(paths.service, { recursive: true });

  const inside = (file) => {
    const rel = path.relative(paths.root, file);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  };
  const written = [];
  const put = (file, data) => {
    if (!inside(file)) throw new UiError(`serve: запись вне ${paths.root}: ${file}`, 1);
    fs.writeFileSync(file, data);
    written.push(file);
  };

  put(paths.indexHtml, renderIndexHtml(project));
  put(path.join(paths.service, "entry.tsx"), renderEntry(project));
  put(path.join(paths.service, "state.ts"), renderState(project));
  put(path.join(paths.service, "local.css"), renderLocalCss(project));
  const wrapperFile = path.join(paths.service, "wrapper.tsx");
  if (project.wrapper != null) {
    put(wrapperFile, fs.readFileSync(path.join(project.projectDir, project.wrapper)));
  } else {
    fs.rmSync(wrapperFile, { force: true });
  }
  return written;
}

// --- порт и запуск ---

const isPortInUse = (err) => err?.code === "EADDRINUSE" || /already in use/i.test(err?.message ?? "");

/** Служебные файлы и конфиг vite по framework: react — этот модуль, svelte — serve-svelte.mjs. */
async function viteFlavor(project) {
  return project.framework === "svelte" ? import("./serve-svelte.mjs") : { writeServiceFiles, buildViteConfig };
}

/** startServer с уже найденным vite: тестам и тем, кто сам выбирает vite. */
export async function startServerWith(vite, project, { port = 0, host = IPV4_LOOPBACK } = {}) {
  checkPort(port);
  const chosen = await probePort(port, host);
  const flavor = await viteFlavor(project);
  flavor.writeServiceFiles(project);
  const loaded = await vite.loadConfigFromFile(VITE_ENV, undefined, project.frontRoot, "warn");
  const config = await flavor.buildViteConfig(vite, project, { loaded, port: chosen, host });

  const server = await vite.createServer(config);
  try {
    await server.listen();
  } catch (err) {
    await server.close().catch(() => {});
    throw isPortInUse(err) ? new UiError(`Порт ${chosen} занят (${host})`, 1) : err;
  }

  let closing = null;
  const stop = () => (closing ??= server.close());
  const shownHost = host.includes(":") ? `[${host}]` : host;
  return { url: `http://${shownHost}:${chosen}${project.base}`, stop };
}

/** Поднимает dev-сервер макетов -> { url, stop }: vite проекта, у framework "astro" — dev-сервер Astro проекта. */
export async function startServer(project, opts = {}) {
  if (project.framework === "astro") return (await import("./serve-astro.mjs")).startAstroServer(project, opts);
  const { vite } = await resolveVite(project.frontRoot);
  return startServerWith(vite, project, opts);
}

// --- cli ---

const USAGE = "Использование: serve [--port <n>] [--project <имя>]";

function takePort(rest) {
  let port = 0;
  const fail = (message) => new UiError(`${message}\n${USAGE}`, 2);
  parseArgs(rest, {
    values: {
      "--port": (value) => {
        if (!/^\d+$/.test(value) || Number(value) > 65535) {
          throw fail(`Порт «${value}»: нужно целое число от 0 до 65535 (0 — свободный).`);
        }
        port = Number(value);
      },
    },
    allowEmpty: true,
    missing: () => fail("После --port нужен номер порта."),
    onUnknown: (arg) => { throw fail(`Неизвестный аргумент «${arg}».`); },
  });
  return port;
}

export async function cli(argv, ctx = {}) {
  const { name, rest } = takeProjectFlag(argv);
  const port = takePort(rest);
  const project = loadProject({ cwd: ctx.cwd ?? process.cwd(), name, projectsDir: ctx.projectsDir });
  const server = await startServer(project, { port });

  let onSignal = null;
  const release = () => {
    if (onSignal === null) return;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    ctx.signal?.removeEventListener("abort", onSignal);
    onSignal = null;
  };
  try {
    process.stdout.write(`${server.url}\n`);
    process.stderr.write(`Макеты: ${server.url}<фича>/<вариант>; Ctrl+C — остановить\n`);
    await new Promise((resolve) => {
      onSignal = () => {
        release(); // второй Ctrl+C во время остановки завершит процесс как обычно
        resolve();
      };
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
      if (ctx.signal?.aborted) onSignal();
      else ctx.signal?.addEventListener("abort", onSignal, { once: true });
    });
  } finally {
    release();
    await server.stop();
  }
  return 0;
}
