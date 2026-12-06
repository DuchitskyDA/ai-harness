// Интеграция оснастки ui для framework "astro". Исполняется в процессе `astro dev` проекта: serve-astro.mjs
// пишет .ui-local/_ui/astro.config.mjs, который импортирует этот файл по file://-адресу и экспортирует
// withHarness(<конфиг проекта>, options). Поэтому здесь только встроенные модули node и ничего из оснастки.
//
// options (пишет serve-astro.mjs): {
//   base        project.base;
//   mocks       [{ route: "<фича>/<вариант>", file }] — макеты на момент старта;
//   index, missing   абсолютные пути _ui/index.astro и _ui/missing.astro;
//   themeScript скрипт темы (themeScriptLines из serve.mjs), head-inline каждой страницы;
//   localCss    абсолютный путь _ui/local.css, импорт page-ssr каждой страницы;
//   viteCache, astroCache, allow   кэши в .ui-local и server.fs.allow vite;
// }
//
// Маршруты Astro (injectRoute, prerender: false — иначе ?state и ?route на странице пусты):
//   /_ui              _ui/index.astro — список макетов;
//   /_ui/missing      _ui/missing.astro — [data-ui-missing] `Макет не найден: <route>`;
//   /_ui/m/<маршрут>  сам макет <фича>/<вариант>.astro.
// Адреса контракта переписывает middleware vite (astro:server:setup) до обработчика Astro: так страницы
// проекта на тех же путях (/, /<фича>/<вариант>) маршрутам макетов не мешают. base к нему уже снят:
// baseMiddleware Astro стоит в начале стека (astro 7.4.7 dist/vite-plugin-astro-server/plugin.js, unshift).
// Готовность: скрипт page ставит data-ui-ready на <html> после load и гидратации островов, которых стоит
// ждать (awaitedIsland); client:visible вне экрана прокручивается в вид, прокрутка окна и предков потом
// возвращается. Порт: astro:server:start печатает `LISTENING <порт>` в stdout; конец stdin (serve закрыл
// трубу или умер) — процесс astro выходит.

export const LISTENING = "harness-ui:listening";
/** Страница макета: два сегмента, слэш в конце необязателен (как PAGE_RE в serve.mjs). */
const PAGE_RE = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*\/?$/;

/**
 * Адрес запроса без base -> адрес маршрута оснастки или null (не трогать). routes — Set маршрутов макетов.
 * / -> /_ui; /<фича>/<вариант> -> /_ui/m/<маршрут> или /_ui/missing?route=<маршрут>; query сохраняется.
 */
export function rewriteUrl(raw, routes) {
  const cut = raw.indexOf("?");
  const pathname = cut === -1 ? raw : raw.slice(0, cut);
  const query = cut === -1 ? "" : raw.slice(cut + 1);
  const withQuery = (target, sep = "?") => (query ? `${target}${sep}${query}` : target);
  if (pathname === "/") return withQuery("/_ui");
  const rest = pathname.slice(1);
  if (!pathname.startsWith("/") || !PAGE_RE.test(rest)) return null;
  const route = rest.replace(/\/$/, "");
  if (routes.has(route)) return withQuery(`/_ui/m/${route}`);
  return withQuery(`/_ui/missing?route=${encodeURIComponent(route)}`, "&");
}

/** Middleware connect: переписывает GET и HEAD по rewriteUrl, остальное — как есть. */
export function rewriteMiddleware(options) {
  const routes = new Set(options.mocks.map((mock) => mock.route));
  return (req, _res, next) => {
    if (req.method === "GET" || req.method === "HEAD") {
      const target = rewriteUrl(req.url ?? "", routes);
      if (target !== null) req.url = target;
    }
    next();
  };
}

/**
 * Ждать ли гидратации острова (исполняется в браузере, matches(query) — matchMedia(query).matches).
 * Не ждём: client:media без совпадения; client:visible без отрисованного элемента внутри (display: none,
 * пустой SSR — IntersectionObserver Astro не сработает); остров внутри острова, которого не ждём
 * (Astro гидратирует ребёнка только после родителя).
 */
export function awaitedIsland(island, matches) {
  const directive = island.getAttribute("client");
  if (directive === "media") {
    let query;
    try {
      query = JSON.parse(island.getAttribute("opts") ?? "{}").value;
    } catch {
      query = undefined;
    }
    if (typeof query === "string" && !matches(query)) return false;
  }
  if (directive === "visible" && ![...island.children].some((child) => child.getClientRects().length > 0)) return false;
  const parent = island.parentElement?.closest("astro-island[ssr]");
  return parent ? awaitedIsland(parent, matches) : true;
}

/** Запоминает прокрутку всех предков элемента (первое значение на элемент): после гидратации она вернётся. */
export function saveScroll(element, saved) {
  for (let node = element.parentElement; node; node = node.parentElement) {
    if (!saved.has(node)) saved.set(node, [node.scrollLeft, node.scrollTop]);
  }
}

/**
 * Прокручивает в вид первый отрисованный элемент острова (IntersectionObserver client:visible смотрит на детей:
 * сам astro-island — display: contents), запомнив прокрутку его предков. -> false, если показать нечего.
 */
export function revealIsland(island, saved) {
  const target = [...island.children].find((child) => child.getClientRects().length > 0);
  if (!target) return false;
  saveScroll(target, saved);
  target.scrollIntoView({ block: "center" });
  return true;
}

/** Возвращает прокрутку, запомненную saveScroll. */
export function restoreScroll(saved) {
  for (const [node, [left, top]] of saved) {
    node.scrollLeft = left;
    node.scrollTop = top;
  }
}

/** Скрипт page: data-ui-ready после load и гидратации островов (astro-island теряет ssr после hydrate). */
export const READY_SCRIPT = `
${awaitedIsland.toString()}
${saveScroll.toString()}
${revealIsland.toString()}
${restoreScroll.toString()}
const frames = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
const matches = (query) => matchMedia(query).matches;
const pending = () => [...document.querySelectorAll("astro-island[ssr]")].filter((island) => awaitedIsland(island, matches));
async function markReady() {
  if (document.readyState !== "complete") await new Promise((resolve) => addEventListener("load", resolve, { once: true }));
  const start = { x: scrollX, y: scrollY };
  const saved = new Map();
  for (let rest = pending(); rest.length > 0; rest = pending()) {
    for (const island of rest) {
      if (island.getAttribute("client") === "visible" && revealIsland(island, saved)) await frames();
    }
    await frames();
  }
  restoreScroll(saved);
  if (saved.size > 0) scrollTo(start.x, start.y);
  await frames();
  document.documentElement.setAttribute("data-ui-ready", "");
}
markReady();
`;

/** Интеграция Astro: маршруты, скрипты темы, css и готовности, переписывание адресов, метка порта. proc — для тестов. */
export function harnessIntegration(options, proc = process) {
  return {
    name: "harness-ui",
    hooks: {
      "astro:config:setup": ({ injectRoute, injectScript }) => {
        injectRoute({ pattern: "/_ui", entrypoint: options.index, prerender: false });
        injectRoute({ pattern: "/_ui/missing", entrypoint: options.missing, prerender: false });
        for (const mock of options.mocks) {
          injectRoute({ pattern: `/_ui/m/${mock.route}`, entrypoint: mock.file, prerender: false });
        }
        injectScript("head-inline", options.themeScript);
        injectScript("page-ssr", `import ${JSON.stringify(options.localCss)};`);
        injectScript("page", READY_SCRIPT);
      },
      "astro:server:setup": ({ server }) => {
        server.middlewares.use(rewriteMiddleware(options));
      },
      "astro:server:start": ({ address }) => {
        // stdin — труба от serve: закрылась (serve убит) — выходим, а не остаёмся сиротой на порту
        proc.stdin.on("end", () => proc.exit(0));
        proc.stdin.resume();
        proc.stdout.write(`${LISTENING} ${address.port}\n`);
      },
    },
  };
}

/**
 * Конфиг проекта + оснастка: base контракта, trailingSlash "ignore" (маршруты оснастки без слэша), без
 * dev toolbar (он попал бы в снимки), кэши в .ui-local, интеграция последней, server.fs.allow дополнен.
 */
export function withHarness(config, options) {
  const project = config ?? {};
  const vite = project.vite ?? {};
  const server = vite.server ?? {};
  return {
    ...project,
    base: options.base,
    trailingSlash: "ignore",
    cacheDir: options.astroCache,
    devToolbar: { ...project.devToolbar, enabled: false },
    integrations: [...(project.integrations ?? []), harnessIntegration(options)],
    vite: {
      ...vite,
      cacheDir: options.viteCache,
      server: { ...server, fs: { ...server.fs, allow: [...(server.fs?.allow ?? []), ...options.allow] } },
    },
  };
}
