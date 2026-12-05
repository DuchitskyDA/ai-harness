// dom-audit — автоматический аудит текста, геометрии и интерактивности DOM.
//
// Экспортирует:
// - auditDomInPage(options?) — функция аудита DOM (в браузере вызывается через runDomAudit);
// - runDomAudit(page, { scope?, maskSelectors? }) — вызов DOM-аудита на открытой Playwright-странице валидатора;
// - formatAuditReport(result, label?) — краткая сводка дефектов для CLI и отчёта;
// - parseArgs, runAudit, run, cli — подкоманда `node ~/.harness/ui/cli.mjs audit ...`.

import { firstLine, isHttpUrl, maskSelectors, parseArgs as parseFlags, unknownFlag } from "./common.mjs";
import { RESERVED, shotPlan } from "./layout.mjs";
import { roleSession } from "./stand.mjs";
import { ROLE_RE, UiError, loadProject, takeProjectFlag } from "./project.mjs";
import { READY_TIMEOUT_MS, loadPlaywright } from "./shots.mjs";
import { AUDIT_METRIC_BROWSER_FNS, scanAuditMetrics } from "./dom-audit-metrics.mjs";

export const USAGE =
  "Использование: node ~/.harness/ui/cli.mjs audit <адрес> --task <id> [--wait <css>] [--role <роль>] [--scope <css>] [--json] [--project <имя>]";

const TASK_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MASK_ATTR = "data-harness-audit-masked";

// ─── браузерные функции DOM-аудита (сериализуются вместе в page.evaluate) ───

function isSkippedTag(tagName) {
  return /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|PATH|OPTION|INPUT|TEXTAREA|SELECT)$/.test(tagName || "");
}

function isVisibleEl(el, style) {
  if (!el || el.hidden || el.getAttribute("aria-hidden") === "true") return false;
  if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const hiddenClip = style.overflow === "hidden" || style.overflow === "clip";
  return !(rect.width <= 1 && rect.height <= 1 && hiddenClip);
}

function isMaskedEl(el, maskList) {
  if (el.getAttribute?.("data-harness-audit-masked") === "1" || el.closest?.("[data-harness-audit-masked='1']")) return true;
  for (const sel of maskList) {
    try {
      if (el.matches?.(sel) || el.closest?.(sel)) return true;
    } catch {
      // Playwright-селекторы вроде :has-text() обрабатываются через data-атрибут в runDomAudit
    }
  }
  return false;
}

function safeElText(el, maskList) {
  if (!el || isSkippedTag(el.tagName)) return "";
  if (isMaskedEl(el, maskList)) return "[masked]";
  const nodes = Array.from(el.childNodes || []);
  const elemChildren = Array.from(el.children || []);
  if (nodes.length === 0 && elemChildren.length === 0) return (el.textContent || "").trim();
  const parts = [];
  for (const node of nodes) {
    if (node?.nodeType === 3 && node.nodeValue) parts.push(node.nodeValue);
    else if (node?.nodeType === 1) parts.push(safeElText(node, maskList));
  }
  if (parts.length === 0) {
    for (const child of elemChildren) parts.push(safeElText(child, maskList));
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function isClippedBox(el, style) {
  const clipStyle =
    [style.overflow, style.overflowY, style.overflowX].some((v) => v === "hidden" || v === "clip") ||
    style.textOverflow === "ellipsis" ||
    Boolean(style.webkitLineClamp && style.webkitLineClamp !== "none");
  if (!clipStyle) return false;
  const clippedY = el.scrollHeight > el.clientHeight + 1 && style.overflowY !== "auto" && style.overflowY !== "scroll";
  const clippedX = el.scrollWidth > el.clientWidth + 1 && style.overflowX !== "auto" && style.overflowX !== "scroll";
  return clippedY || clippedX;
}

function isInteractiveControl(ctrl) {
  if (!ctrl || isSkippedTag(ctrl.tagName)) return false;
  const isBtn = ctrl.tagName === "BUTTON" || ctrl.getAttribute("role") === "button" || ctrl.getAttribute("aria-expanded") !== null;
  if (!isBtn) return false;
  return !(ctrl.disabled || ctrl.getAttribute("disabled") !== null || ctrl.getAttribute("aria-disabled") === "true");
}

function isExpandBtn(ctrl, targetIds) {
  const EXPAND_RE = /^(развернуть|показать полностью|показать ещ[её]|читать далее|подробнее|show more|read more|see more|expand)(\s*[▾▼▸»….]*)?$/i;
  if (!isInteractiveControl(ctrl) || !isVisibleEl(ctrl, getComputedStyle(ctrl))) return false;
  const expanded = ctrl.getAttribute("aria-expanded");
  if (expanded === "true") return false;
  const hasPopup = Boolean((ctrl.getAttribute("aria-haspopup") || "").trim());
  const matchesLabel = EXPAND_RE.test((ctrl.textContent || "").trim()) || EXPAND_RE.test((ctrl.getAttribute("aria-label") || "").trim());
  const ariaControls = (ctrl.getAttribute("aria-controls") || "").trim();
  if (ariaControls) {
    const controlsTarget = targetIds.size > 0 && ariaControls.split(/\s+/).some((id) => targetIds.has(id));
    return controlsTarget && (expanded === "false" || (!hasPopup && matchesLabel));
  }
  return !hasPopup && matchesLabel;
}

function collectTargetIds(el) {
  const ids = new Set();
  let cur = el;
  for (let depth = 0; depth < 3 && cur && cur !== document.body && cur !== document.documentElement; depth++) {
    const cid = (cur.getAttribute?.("id") || "").trim();
    if (cid) ids.add(cid);
    cur = cur.parentElement;
  }
  return ids;
}

function hasDirectExpandSibling(box, el, targetIds) {
  if (!box || box === document.body || box === document.documentElement) return false;
  return Array.from(box.children || []).some((sibling) => sibling !== el && isExpandBtn(sibling, targetIds));
}

function hasExpandNearby(el) {
  const targetIds = collectTargetIds(el);
  if (targetIds.size > 0 && document.querySelectorAll) {
    const linked = Array.from(document.querySelectorAll("[aria-controls]"));
    if (linked.some((ctrl) => ctrl !== el && isExpandBtn(ctrl, targetIds))) return true;
  }
  const parent = el.parentElement;
  if (hasDirectExpandSibling(parent, el, targetIds)) return true;
  if (parent && parent !== document.body && Array.from(parent.children || []).length === 1) {
    return hasDirectExpandSibling(parent.parentElement, el, targetIds);
  }
  return false;
}

function hasDescribedByTooltip(el, normEl) {
  const describedBy = (el.getAttribute?.("aria-describedby") || "").trim();
  if (!describedBy || !normEl || !document.getElementById) return false;
  return describedBy.split(/\s+/).some((id) => {
    const tip = document.getElementById(id);
    const tipText = (tip?.textContent || "").replace(/\s+/g, " ").trim();
    return Boolean(tip && tip.getAttribute?.("role") === "tooltip" && tipText.includes(normEl));
  });
}

function hasNodeTooltip(cur, normEl) {
  const tip = ((cur.getAttribute?.("title") || "").trim() || (cur.getAttribute?.("data-tooltip") || "").trim()).replace(/\s+/g, " ");
  if (tip && tip.includes(normEl)) return true;
  const hintAttr = cur.getAttribute?.("data-overflow-hint");
  if (hintAttr === null || hintAttr === undefined) return false;
  return Boolean(hintAttr.trim() || (cur.textContent || "").replace(/\s+/g, " ").includes(normEl));
}

function hasTooltip(el) {
  const normEl = (el.textContent || "").replace(/\s+/g, " ").trim();
  if (!normEl) return false;
  if (hasDescribedByTooltip(el, normEl)) return true;
  let cur = el;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    if (hasNodeTooltip(cur, normEl)) return true;
    cur = cur.parentElement;
  }
  return false;
}

function hasUncoveredText(el, clippedSet) {
  if (Array.from(el.childNodes || []).some((n) => n?.nodeType === 3 && n.nodeValue?.trim())) return true;
  const children = Array.from(el.children || []);
  if (children.length === 0) return Boolean((el.textContent || "").trim());
  return children.some(
    (child) => !isSkippedTag(child.tagName) && !clippedSet.has(child) && (child.textContent || "").trim() && hasUncoveredText(child, clippedSet),
  );
}

function walkCollapsedChild(child, segments, walk) {
  const INLINE_DISPLAYS = new Set(["inline", "inline-block", "inline-flex", "inline-grid", "contents"]);
  if (child.tagName === "BR") return segments.push("");
  if (isSkippedTag(child.tagName)) return;
  const cStyle = getComputedStyle(child);
  if (!isVisibleEl(child, cStyle)) return;
  if (!INLINE_DISPLAYS.has(cStyle.display)) return segments.push("");
  if (cStyle.whiteSpace === "normal" || cStyle.whiteSpace === "nowrap") walk(child);
}

function getCollapsedSegments(el) {
  const segments = [""];
  const walk = (node) => {
    for (const child of Array.from(node.childNodes || [])) {
      if (child?.nodeType === 3 && child.nodeValue) segments[segments.length - 1] += child.nodeValue;
      else if (child?.nodeType === 1) walkCollapsedChild(child, segments, walk);
    }
  };
  walk(el);
  return segments;
}

function isCutByAncestor({ root, rStyle, anc, aStyle }) {
  const rRect = root.getBoundingClientRect();
  const aRect = anc.getBoundingClientRect();
  const effH = rStyle.overflowY === "auto" || rStyle.overflowY === "scroll" ? rRect.height : Math.max(rRect.height, root.scrollHeight);
  const effW = rStyle.overflowX === "auto" || rStyle.overflowX === "scroll" ? rRect.width : Math.max(rRect.width, root.scrollWidth);
  const cBottom = rRect.top !== undefined ? rRect.top + effH : rRect.bottom;
  const cRight = rRect.left !== undefined ? rRect.left + effW : rRect.right;
  const cutY =
    aStyle.overflowY !== "auto" &&
    aStyle.overflowY !== "scroll" &&
    ((cBottom !== undefined && aRect.bottom !== undefined && cBottom > aRect.bottom + 1) || effH > aRect.height + 1);
  const cutX =
    aStyle.overflowX !== "auto" &&
    aStyle.overflowX !== "scroll" &&
    ((cRight !== undefined && aRect.right !== undefined && cRight > aRect.right + 1) || effW > aRect.width + 1);
  return cutY || cutX;
}

function markScopeAncestorClipping(roots, clippedSet) {
  for (const root of roots) {
    if (root === document.body) continue;
    const rStyle = getComputedStyle(root);
    if (!isVisibleEl(root, rStyle) || !(root.textContent || "").trim()) continue;
    let anc = root.parentElement;
    while (anc && anc !== document.body && anc !== document.documentElement) {
      const aStyle = getComputedStyle(anc);
      if (isClippedBox(anc, aStyle) && isCutByAncestor({ root, rStyle, anc, aStyle })) {
        clippedSet.add(root);
        break;
      }
      anc = anc.parentElement;
    }
  }
}

function resolveScopeRoots(scopeSelector) {
  if (!scopeSelector) return document.body ? [document.body] : [];
  if (document.querySelectorAll) return Array.from(document.querySelectorAll(scopeSelector));
  const one = document.querySelector?.(scopeSelector);
  return one ? [one] : [];
}

function collectCandidates(roots, includeSelf) {
  const set = new Set();
  for (const root of roots) {
    if (includeSelf) set.add(root);
    for (const d of root.querySelectorAll ? Array.from(root.querySelectorAll("*")) : []) set.add(d);
  }
  return Array.from(set);
}

function hasCollapsedNewline(el, style) {
  if (style.whiteSpace !== "normal" && style.whiteSpace !== "nowrap") return false;
  const hasDirect = Array.from(el.childNodes || []).some(
    (n) => n?.nodeType === 3 && n.nodeValue && (n.nodeValue.trim() || n.nodeValue.includes("\n")),
  );
  return hasDirect && getCollapsedSegments(el).some((seg) => /\S[\s\S]*\n[\s\S]*\S/.test(seg.trim()));
}

function buildTruncatedItem(el, maskList) {
  const tip = hasTooltip(el);
  const expand = hasExpandNearby(el);
  return {
    tag: el.tagName.toLowerCase(),
    text: safeElText(el, maskList).slice(0, 120),
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
    hasTooltip: tip,
    hasExpandControl: expand,
    deadEnd: !tip && !expand,
  };
}

function scanCandidates(roots, candidates, { scopeSelector, maskList }) {
  const clippedSet = new Set();
  const collapsedNewlines = [];
  if (scopeSelector) markScopeAncestorClipping(roots, clippedSet);
  for (const el of candidates) {
    if (!el || isSkippedTag(el.tagName)) continue;
    const style = getComputedStyle(el);
    if (!isVisibleEl(el, style) || !(el.textContent || "").trim()) continue;
    if (isClippedBox(el, style)) clippedSet.add(el);
    if (hasCollapsedNewline(el, style)) {
      collapsedNewlines.push({ tag: el.tagName.toLowerCase(), whiteSpace: style.whiteSpace, text: safeElText(el, maskList).slice(0, 120) });
    }
  }
  const truncated = [];
  for (const el of clippedSet) {
    const hasClippedChild = Array.from(el.querySelectorAll ? el.querySelectorAll("*") : []).some((c) => clippedSet.has(c));
    if (hasClippedChild && !hasUncoveredText(el, clippedSet)) continue;
    truncated.push(buildTruncatedItem(el, maskList));
  }
  return { truncated, collapsedNewlines };
}

/** DOM-аудит видимой области (в браузере вызывается через `runDomAudit`). */
export function auditDomInPage(options = null) {
  const opts = typeof options === "string" ? { scope: options, maskSelectors: [] } : options || {};
  const scopeSelector = opts.scope ?? null;
  const maskList = Array.isArray(opts.maskSelectors) ? opts.maskSelectors : [];
  const innerWidth = window.innerWidth || 0;
  const docScrollWidth = document.documentElement ? document.documentElement.scrollWidth : 0;
  const horizontalOverflow = { hasOverflow: docScrollWidth > innerWidth, scrollWidth: docScrollWidth, innerWidth };

  const roots = resolveScopeRoots(scopeSelector);
  const scopeFound = roots.length > 0;
  const candidates = collectCandidates(roots, Boolean(scopeSelector));
  const { truncated, collapsedNewlines } = scanCandidates(roots, candidates, { scopeSelector, maskList });
  const metrics = scanAuditMetrics(candidates, (el) => safeElText(el, maskList), (el) => isMaskedEl(el, maskList));
  const counts = Object.fromEntries(Object.entries(metrics).map(([name, items]) => [`${name}Count`, items.length]));
  const deadEndTruncatedCount = truncated.filter((item) => item.deadEnd).length;
  const collapsedNewlinesCount = collapsedNewlines.length;
  const hasIssues = !scopeFound || deadEndTruncatedCount > 0 || collapsedNewlinesCount > 0 ||
    horizontalOverflow.hasOverflow || Object.values(counts).some((count) => count > 0);
  return {
    scopeFound,
    horizontalOverflow,
    truncated,
    collapsedNewlines,
    ...metrics,
    summary: { deadEndTruncatedCount, collapsedNewlinesCount, hasHorizontalOverflow: horizontalOverflow.hasOverflow, ...counts, hasIssues },
  };
}

const BROWSER_FNS = [
  isSkippedTag,
  isVisibleEl,
  isMaskedEl,
  safeElText,
  isClippedBox,
  isInteractiveControl,
  isExpandBtn,
  collectTargetIds,
  hasDirectExpandSibling,
  hasExpandNearby,
  hasDescribedByTooltip,
  hasNodeTooltip,
  hasTooltip,
  hasUncoveredText,
  walkCollapsedChild,
  getCollapsedSegments,
  isCutByAncestor,
  markScopeAncestorClipping,
  resolveScopeRoots,
  collectCandidates,
  hasCollapsedNewline,
  buildTruncatedItem,
  scanCandidates,
  ...AUDIT_METRIC_BROWSER_FNS,
  auditDomInPage,
];

function buildBrowserScript(opts) {
  const body = BROWSER_FNS.map((fn) => fn.toString()).join("\n");
  return `(() => {\n${body}\nreturn auditDomInPage(${JSON.stringify(opts)});\n})()`;
}

/** Запускает DOM-аудит на открытой Playwright-странице; при maskSelectors редактирует текст масок. */
export async function runDomAudit(page, { scope = null, maskSelectors = [] } = {}) {
  const marked = maskSelectors.length > 0 && typeof page.locator === "function";
  if (marked) {
    for (const sel of maskSelectors) {
      try {
        await page.locator(sel).evaluateAll((els, attr) => {
          for (const el of els) el.setAttribute(attr, "1");
        }, MASK_ATTR);
      } catch {
        // селектор невалиден или не поддерживается — сработает CSS-fallback внутри auditDomInPage
      }
    }
  }
  try {
    return await page.evaluate(buildBrowserScript({ scope, maskSelectors }));
  } finally {
    if (marked) {
      try {
        await page.evaluate((attr) => {
          for (const el of document.querySelectorAll(`[${attr}]`)) el.removeAttribute(attr);
        }, MASK_ATTR);
      } catch {
        // страница уже закрыта
      }
    }
  }
}

const metricPixels = (n) => Number(n.toFixed(2));
const METRIC_REPORT = [
  ["rowAlignment", "перекосов колонок", ({ container, slot, topSpread, text }) =>
    `перекос ${container}, слот ${slot} (Δ ${metricPixels(topSpread)} px)${text ? `: ${text}` : ""}`],
  ["iconCentering", "смещений иконок", ({ selector, dx, dy }) =>
    `иконка ${selector} (dx ${metricPixels(dx)}, dy ${metricPixels(dy)} px)`],
  ["brokenUnits", "разрывов числа и единицы", ({ tag, text }) => `разрыв единицы <${tag}>: ${text}`],
  ["lowContrast", "нарушений контраста", ({ tag, ratio, required, fg, bg, text }) =>
    `контраст <${tag}> (${ratio.toFixed(2)} < ${required}, ${fg} на ${bg}): ${text}`],
  ["occludedInteractive", "перекрытых элементов", ({ selector, coveredBy }) => `перекрыт ${selector} слоем ${coveredBy}`],
  ["smallTouchTargets", "мелких целей касания", ({ selector, width, height }) =>
    `цель ${selector} (${metricPixels(width)}×${metricPixels(height)} px)`],
  ["wrappedButtons", "двухстрочных кнопок", ({ selector, height, text }) =>
    `кнопка ${selector} (${height} px, перенос текста)${text ? `: ${text}` : ""}`],
  ["clippedTextareas", "обрезанных полей ввода", ({ selector, clientHeight, scrollHeight }) =>
    `поле ${selector} (${clientHeight} < ${scrollHeight} px)`],
];

/** Краткий текстовый отчёт по результату одного DOM-аудита. */
export function formatAuditReport(result, label = "") {
  const prefix = label ? `[${label}] ` : "";
  if (!result.scopeFound) return `${prefix}DOM-аудит: область не найдена\n`;
  const { deadEndTruncatedCount, collapsedNewlinesCount, hasHorizontalOverflow, hasIssues } = result.summary;
  if (!hasIssues) return `${prefix}DOM-аудит: замечаний нет\n`;
  const parts = [];
  if (deadEndTruncatedCount > 0) parts.push(`тупиковых обрезок: ${deadEndTruncatedCount}`);
  if (collapsedNewlinesCount > 0) parts.push(`склеенных переносов: ${collapsedNewlinesCount}`);
  if (hasHorizontalOverflow) {
    parts.push(`горизонтальный скролл: ${result.horizontalOverflow.scrollWidth} > ${result.horizontalOverflow.innerWidth}`);
  }
  for (const [key, title] of METRIC_REPORT) {
    const count = result.summary[`${key}Count`] ?? result[key]?.length;
    if (count > 0) parts.push(`${title}: ${count}`);
  }
  const lines = [`${prefix}DOM-аудит: ${parts.join(", ")}`];
  for (const item of result.truncated.filter((t) => t.deadEnd).slice(0, 5)) {
    lines.push(`  - обрезка <${item.tag}> (${item.clientWidth}×${item.clientHeight} < ${item.scrollWidth}×${item.scrollHeight}): ${item.text}`);
  }
  for (const item of result.collapsedNewlines.slice(0, 5)) {
    lines.push(`  - склеенные переносы <${item.tag}> (${item.whiteSpace}): ${item.text}`);
  }
  for (const [key, , format] of METRIC_REPORT) {
    for (const item of (result[key] ?? []).slice(0, 5)) lines.push(`  - ${format(item)}`);
  }
  return `${lines.join("\n")}\n`;
}

function collectAuditArgs(argv, fail) {
  const out = { url: null, task: null, wait: null, role: null, scope: null, json: false };
  parseFlags(argv, {
    values: {
      "--task": (value) => { out.task = value; },
      "--wait": (value) => { out.wait = value; },
      "--role": (value) => { out.role = value; },
      "--scope": (value) => { out.scope = value; },
    },
    switches: { "--json": () => { out.json = true; } },
    missing: (flag) => fail(`После ${flag} нужно значение.`),
    onUnknown: unknownFlag(fail),
    positional(arg) {
      if (out.url !== null) throw fail(`Лишний аргумент «${arg}»: адрес один.`);
      out.url = arg;
    },
  });
  return out;
}

export function parseArgs(argv) {
  const fail = (message) => new UiError(`${message}\n${USAGE}`, 2);
  const out = collectAuditArgs(argv, fail);
  if (out.url === null) throw fail("Нет адреса.");
  if (!isHttpUrl(out.url)) throw fail(`Адрес «${out.url}» должен быть http:// или https://.`);
  if (out.task === null) throw fail("Нет --task.");
  if (!TASK_RE.test(out.task) || out.task.includes("..") || RESERVED.includes(out.task)) {
    throw fail(`--task «${out.task}»: недопустимый id.`);
  }
  if (out.role !== null && !ROLE_RE.test(out.role)) throw fail(`--role «${out.role}»: нужно ^[a-z][a-z0-9-]*$.`);
  return {
    url: out.url,
    task: out.task,
    wait: out.wait,
    ...(out.role !== null && { role: out.role }),
    ...(out.scope !== null && { scope: out.scope }),
    ...(out.json && { json: true }),
  };
}

async function auditPreset(browser, item, { url, wait, storageState, scope, maskSelectors }) {
  const context = await browser.newContext({
    viewport: { width: item.width, height: item.height },
    colorScheme: item.theme,
    deviceScaleFactor: 1,
    ...(storageState && { storageState }),
  });
  try {
    const page = await context.newPage();
    let response;
    try {
      response = await page.goto(url, { waitUntil: "load" });
    } catch (err) {
      throw new UiError(`Страница не открылась: ${url}\nПричина: ${firstLine(err)}`, 1);
    }
    const status = response?.status?.();
    if (typeof status === "number" && status >= 400) throw new UiError(`Страница ответила ${status}: ${url}`, 1);
    if (wait !== null) await page.waitForSelector(wait, { state: "visible", timeout: READY_TIMEOUT_MS });
    await page.evaluate(() => document.fonts.ready);
    return await runDomAudit(page, { scope, maskSelectors });
  } finally {
    try {
      await context.close();
    } catch {
      // закрытие контекста не перекрывает исходную ошибку
    }
  }
}

export async function runAudit(project, { url, task, wait = null, role = null, scope = null } = {}, deps = {}) {
  const storageState = role === null ? null : roleSession(project, task, role);
  const maskSelectors = Array.isArray(project.verify?.mask) ? project.verify.mask : [];
  const pw = await (deps.loadPlaywright ?? loadPlaywright)();
  const plan = shotPlan(project, { states: false });
  let browser = null;
  try {
    browser = await pw.chromium.launch();
    const presets = [];
    for (const item of plan) {
      const audit = await auditPreset(browser, item, { url, wait, storageState, scope, maskSelectors });
      presets.push({ preset: item.preset, width: item.width, height: item.height, theme: item.theme, audit });
    }
    return { url, presets, hasIssues: presets.some((p) => p.audit.summary.hasIssues) };
  } finally {
    if (browser !== null) {
      try {
        await browser.close();
      } catch {
        // браузер уже закрыт
      }
    }
  }
}

export async function run(project, opts, deps) {
  return runAudit(project, opts, deps);
}

export async function cli(argv, ctx = {}) {
  const { name: projectName, rest } = takeProjectFlag(argv);
  const args = parseArgs(rest);
  const project = loadProject({ cwd: ctx.cwd ?? process.cwd(), name: projectName, projectsDir: ctx.projectsDir });
  const deps = ctx.deps ?? {};
  const result = await runAudit(project, args, deps);
  const write = deps.write ?? ((text) => process.stdout.write(text));
  if (args.json) {
    write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    for (const item of result.presets) write(formatAuditReport(item.audit, item.preset));
  }
  return 0;
}
