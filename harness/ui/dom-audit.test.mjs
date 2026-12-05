// Тесты dom-audit.mjs: чистая логика DOM-аудита и CLI с фейковым Playwright (без браузера).
import { IPV4_LOOPBACK } from "./common.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";

import { USAGE, auditDomInPage, formatAuditReport, parseArgs, runAudit, runDomAudit } from "./dom-audit.mjs";
import { UiError, loadProject } from "./project.mjs";
import { FIXTURE_PROJECTS, makeRepo } from "./testkit.mjs";

function makeFakeEl({
  tagName = "P",
  text = "",
  attrs = {},
  style = {},
  rect = { width: 200, height: 40 },
  scrollHeight = 40,
  clientHeight = 40,
  scrollWidth = 200,
  clientWidth = 200,
  children = [],
  parentElement = null,
  className = "",
} = {}) {
  const classes = className ? className.split(/\s+/) : [];
  const el = {
    tagName,
    textContent: text || children.map((c) => c.textContent).join(""),
    childNodes: text ? [{ nodeType: 3, nodeValue: text }] : [],
    children,
    parentElement,
    scrollHeight,
    clientHeight,
    scrollWidth,
    clientWidth,
    hidden: Boolean(attrs.hidden),
    _style: {
      display: "block",
      visibility: "visible",
      opacity: "1",
      overflow: "visible",
      overflowX: "visible",
      overflowY: "visible",
      textOverflow: "clip",
      whiteSpace: "normal",
      webkitLineClamp: "none",
      ...style,
    },
    getAttribute: (name) => (name === "class" && className ? className : Object.hasOwn(attrs, name) ? attrs[name] : null),
    getBoundingClientRect: () => rect,
    matches: (selector) => {
      if (selector.startsWith(".")) return classes.includes(selector.slice(1));
      return false;
    },
    closest: (selector) => {
      if (selector.includes("title") && attrs.title) return el;
      if (selector.includes("data-harness-audit-masked") && attrs["data-harness-audit-masked"] === "1") return el;
      if (selector.startsWith(".") && classes.includes(selector.slice(1))) return el;
      return el.parentElement?.closest(selector) ?? null;
    },
    querySelectorAll: () => children,
  };
  for (const child of children) child.parentElement = el;
  return el;
}

function withFakeDom({ elements = [], innerWidth = 1440, docScrollWidth = 1440, scopedRoot = undefined, scopedRoots = undefined, ariaControls = [], byId = {}, createRange, elementFromPoint }, fn) {
  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    getComputedStyle: globalThis.getComputedStyle,
  };
  const root = {
    querySelectorAll: () => elements,
    getBoundingClientRect: () => ({ width: innerWidth, height: 900 }),
  };
  const matchedScopes = scopedRoots !== undefined ? scopedRoots : scopedRoot !== undefined ? (scopedRoot ? [scopedRoot] : []) : [root];
  globalThis.document = {
    body: root,
    documentElement: { scrollWidth: docScrollWidth },
    querySelector: (sel) => (matchedScopes[0] ?? (sel ? null : root)),
    querySelectorAll: (sel) => (sel === "[aria-controls]" ? ariaControls : matchedScopes),
    getElementById: (id) => (Object.hasOwn(byId, id) ? byId[id] : null),
    createRange,
    elementFromPoint,
  };
  globalThis.window = { innerWidth, innerHeight: 900 };
  globalThis.getComputedStyle = (el) => el._style;
  try {
    return fn();
  } finally {
    globalThis.document = prev.document;
    globalThis.window = prev.window;
    globalThis.getComputedStyle = prev.getComputedStyle;
  }
}

function box([left, top, width, height]) {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

test("rowAlignment: сравнивает однотипные колонки, исключает асимметричный hero и допускает 2 px", () => {
  const column = ({ left, top, tagName, className }) => makeFakeEl({
    tagName: "DIV", className, rect: box([left, 0, 100, 100]), children: [
      makeFakeEl({ tagName: "H3", rect: box([left, 10, 100, 15]) }),
      makeFakeEl({ tagName, text: "Описание", rect: box([left, top, 100, 15]) }),
    ],
  });
  const grid = (columns, id) => makeFakeEl({ tagName: "DIV", attrs: { id }, style: { display: "grid" }, children: columns });
  const uneven = grid([column({ left: 0, top: 30, tagName: "P" }), column({ left: 120, top: 35, tagName: "P" })], "uneven");
  const byClass = grid([column({ left: 0, top: 30, tagName: "P", className: "card" }), column({ left: 120, top: 35, tagName: "SPAN", className: "card featured" })], "by-class");
  const aligned = grid([column({ left: 0, top: 30, tagName: "P" }), column({ left: 120, top: 32, tagName: "P" })], "aligned");
  const hero = grid([column({ left: 0, top: 30, tagName: "P" }), column({ left: 120, top: 60, tagName: "ASIDE" })], "hero");
  const tailwindHero = grid([
    makeFakeEl({
      tagName: "DIV", className: "flex flex-col gap-6", rect: box([0, 0, 200, 120]), children: [
        makeFakeEl({ tagName: "H1", rect: box([0, 10, 200, 30]) }),
        makeFakeEl({ tagName: "P", text: "Описание", rect: box([0, 50, 200, 20]) }),
      ],
    }),
    makeFakeEl({
      tagName: "DIV", className: "flex items-center", rect: box([240, 0, 200, 120]), children: [
        makeFakeEl({ tagName: "DIV", className: "phone", rect: box([240, 25, 200, 80]) }),
      ],
    }),
  ], "tailwind-hero");
  const tailwindTwoSlotHero = grid([
    makeFakeEl({
      tagName: "DIV", className: "flex flex-col gap-6", rect: box([0, 0, 200, 120]), children: [
        makeFakeEl({ tagName: "H1", rect: box([0, 10, 200, 30]) }),
        makeFakeEl({ tagName: "P", text: "Описание", rect: box([0, 50, 200, 20]) }),
      ],
    }),
    makeFakeEl({
      tagName: "DIV", className: "flex flex-col gap-4", rect: box([240, 0, 200, 120]), children: [
        makeFakeEl({ tagName: "DIV", className: "calc", rect: box([240, 25, 200, 60]) }),
        makeFakeEl({ tagName: "SMALL", text: "Сноска", rect: box([240, 95, 200, 15]) }),
      ],
    }),
  ], "tailwind-two-slot-hero");
  const result = withFakeDom({ elements: [uneven, byClass, aligned, hero, tailwindHero, tailwindTwoSlotHero] }, () => auditDomInPage());
  assert.deepEqual(result.rowAlignment.map(({ container, slot, topSpread }) => [container, slot, topSpread]), [
    ["div#uneven", 2, 5], ["div#by-class", 2, 5],
  ]);
  assert.equal(result.summary.rowAlignmentCount, 2);
  assert.equal(result.summary.hasIssues, true);
});

test("iconCentering: видит декоративный SVG, учитывает оба порога, число SVG и пропускает кнопки с текстом в span", () => {
  const icon = (left, top) => makeFakeEl({ tagName: "svg", attrs: { "aria-hidden": "true" }, rect: box([left, top, 16, 16]) });
  const wrap = (children, id, { rect = box([0, 0, 32, 32]), tagName = "SPAN" } = {}) => {
    const el = makeFakeEl({ tagName, attrs: { id }, rect, children });
    el.querySelectorAll = () => children.flatMap((child) => [child, ...(child.children || [])]);
    return el;
  };
  const shifted = wrap([icon(10, 5)], "shifted");
  const centered = wrap([icon(9.5, 6.5)], "centered");
  const double = wrap([icon(10, 5), icon(8, 8)], "double");
  const srOnly = makeFakeEl({ tagName: "SPAN", text: "Закрыть", style: { overflow: "hidden" }, rect: box([0, 0, 1, 1]) });
  const withSrOnly = wrap([srOnly, icon(10, 5)], "with-sr-only", { rect: box([0, 0, 32, 32]), tagName: "BUTTON" });
  const counterBtn = wrap(
    [icon(4, 8), makeFakeEl({ tagName: "SPAN", text: "12", rect: box([24, 8, 20, 16]) })],
    "counter-btn",
    { rect: box([0, 0, 52, 32]), tagName: "BUTTON" },
  );
  const chip = wrap(
    [
      makeFakeEl({ tagName: "SPAN", text: "UI", rect: box([6, 6, 16, 16]) }),
      wrap([icon(34, 6)], "chip-close", { rect: box([32, 4, 20, 20]), tagName: "BUTTON" }),
    ],
    "chip",
    { rect: box([0, 0, 58, 28]), tagName: "SPAN" },
  );
  const result = withFakeDom({ elements: [shifted, centered, double, withSrOnly, counterBtn, chip] }, () => auditDomInPage());
  assert.deepEqual(result.iconCentering, [
    { selector: "span#shifted", dx: 2, dy: -3 },
    { selector: "button#with-sr-only", dx: 2, dy: -3 },
  ]);
});

test("brokenUnits: проверяет диапазон последней цифры, включая ₽/мес, маскирует текст и допускает отсутствие Range", () => {
  const wrapped = makeFakeEl({ text: "До 1 500 ₽.", className: "private" });
  const slashUnit = makeFakeEl({ text: "От 990 ₽/мес." });
  const inline = makeFakeEl({ text: "До 30 МБ." });
  const offsets = [];
  const createRange = () => {
    let node;
    return {
      setStart(value, offset) { node = value; offsets.push(offset); },
      setEnd(value, offset) { assert.equal(value, node); offsets.push(offset); },
      getClientRects() { return [{ top: 10 }, { top: node === inline.childNodes[0] ? 14 : 20 }]; },
    };
  };
  const elements = [wrapped, slashUnit, inline];
  const result = withFakeDom({ elements, createRange }, () => auditDomInPage({ maskSelectors: [".private"] }));
  assert.deepEqual(result.brokenUnits, [
    { tag: "p", text: "[masked]" },
    { tag: "p", text: "990 ₽" },
  ]);
  assert.deepEqual(offsets, [7, 10, 5, 8, 4, 8]);
  assert.deepEqual(withFakeDom({ elements }, () => auditDomInPage()).brokenUnits, []);
});

test("lowContrast: учитывает альфа-фон, крупный текст, маски, градиенты и disabled (включая вложенный span)", () => {
  const text = (overrides = {}) => makeFakeEl({
    text: "Данные", className: "private", ...overrides, style: { color: "rgb(119, 119, 119)", ...overrides.style },
  });
  const muted = text();
  const large = text({ style: { fontSize: "18.66px", fontWeight: "700" } });
  const thin = text({ style: { fontSize: "18.66px", fontWeight: "600" } });
  const disabled = text({ tagName: "BUTTON", attrs: { disabled: "" } });
  const disabledSpan = text({ tagName: "SPAN" });
  makeFakeEl({ tagName: "BUTTON", attrs: { disabled: "" }, children: [disabledSpan] });
  const gradient = text();
  makeFakeEl({ style: { backgroundImage: "linear-gradient(black, white)" }, children: [gradient] });
  const layered = text({ style: { color: "rgba(255, 255, 255, 0.1)", backgroundColor: "rgba(255, 255, 255, 0.5)" } });
  makeFakeEl({ style: { backgroundColor: "rgb(0, 0, 0)" }, children: [layered] });
  const elements = [muted, large, thin, disabled, disabledSpan, gradient, layered];
  const result = withFakeDom({ elements }, () => auditDomInPage({ maskSelectors: [".private"] }));
  assert.equal(result.summary.lowContrastCount, 3);
  assert.deepEqual(result.lowContrast.map(({ bg, required, text: snippet }) => [bg, required, snippet]), [
    ["rgb(255, 255, 255)", 4.5, "[masked]"],
    ["rgb(255, 255, 255)", 4.5, "[masked]"],
    ["rgb(127.5, 127.5, 127.5)", 4.5, "[masked]"],
  ]);
  assert.ok(result.lowContrast.every(({ ratio }) => ratio < 4.5));
});

test("интерактив: ловит внешний слой и маленькие мобильные цели, исключает родню и выход за viewport", () => {
  const covered = makeFakeEl({ tagName: "BUTTON", attrs: { id: "covered" }, rect: box([0, 10, 40, 35]) });
  const child = makeFakeEl({ tagName: "SPAN" });
  const parent = makeFakeEl({ tagName: "BUTTON", attrs: { id: "parent" }, rect: box([60, 10, 36, 36]), children: [child] });
  const tab = makeFakeEl({ tagName: "DIV", attrs: { role: "tab", id: "tab" }, rect: box([120, 10, 34, 40]) });
  const ancestor = makeFakeEl({ tagName: "DIV", children: [tab] });
  const link = makeFakeEl({ tagName: "A", attrs: { href: "/" }, rect: box([180, 10, 20, 20]) });
  const outside = makeFakeEl({ tagName: "BUTTON", rect: box([470, 10, 20, 20]) });
  const disabled = makeFakeEl({ tagName: "BUTTON", attrs: { disabled: "" }, rect: box([250, 10, 20, 20]) });
  const overlay = makeFakeEl({ tagName: "DIV", attrs: { id: "overlay" } });
  const elements = [covered, parent, tab, link, outside, disabled];
  const elementFromPoint = (x) => new Map([[20, overlay], [78, child], [137, ancestor], [190, link]]).get(x) ?? null;
  const result = withFakeDom({ elements, innerWidth: 480, docScrollWidth: 480, elementFromPoint }, () => auditDomInPage());
  assert.deepEqual(result.occludedInteractive, [{ selector: "button#covered", coveredBy: "div#overlay" }]);
  assert.deepEqual(result.smallTouchTargets.map(({ selector }) => selector), ["button#covered", "div#tab"]);
  const desktop = withFakeDom({ elements }, () => auditDomInPage());
  assert.deepEqual(desktop.occludedInteractive, []);
  assert.deepEqual(desktop.smallTouchTargets, []);
  assert.equal(desktop.summary.hasIssues, false);
});

test("brokenUnits: ловит разрывы единиц времени/счёта (+7 дней) и числовых диапазонов по тире (3–4, 10–20%)", () => {
  const days = makeFakeEl({ tagName: "H3", text: "Бонус +7 дней" });
  const rangeEl = makeFakeEl({ tagName: "P", text: "Делает 3–4 мягких повтора и экономит 10–20% выручки" });
  const createRange = () => {
    let cur = null;
    let start = 0;
    let end = 0;
    return {
      setStart(node, offset) { cur = node; start = offset; },
      setEnd(node, offset) { assert.equal(node, cur); end = offset; },
      getClientRects() {
        const piece = cur.nodeValue.slice(start, end);
        return piece === "7 дней" || piece === "3–4" ? [{ top: 10 }, { top: 28 }] : [{ top: 10 }];
      },
    };
  };
  const result = withFakeDom({ elements: [days, rangeEl], createRange }, () => auditDomInPage());
  assert.deepEqual(result.brokenUnits, [
    { tag: "h3", text: "7 дней" },
    { tag: "p", text: "3–4" },
  ]);
  assert.equal(result.summary.brokenUnitsCount, 2);
});

test("brokenUnits: ловит разрыв на границе инлайн-тега (<strong>+7</strong> дней), не шумит на одной строке и маскирует текст", () => {
  const numBroken = makeFakeEl({ tagName: "STRONG", text: "+7" });
  const daysBroken = { nodeType: 3, nodeValue: " дней" };
  const brokenP = makeFakeEl({ tagName: "P", children: [numBroken] });
  brokenP.childNodes = [{ ...numBroken, nodeType: 1 }, daysBroken];
  const privateSpan = makeFakeEl({ tagName: "SPAN", text: "1 500", className: "private" });
  const numMasked = makeFakeEl({ tagName: "STRONG", children: [privateSpan] });
  numMasked.childNodes = [{ ...privateSpan, nodeType: 1 }];
  const rubMasked = { nodeType: 3, nodeValue: " ₽" };
  const maskedP = makeFakeEl({ tagName: "P", children: [numMasked] });
  maskedP.childNodes = [{ ...numMasked, nodeType: 1 }, rubMasked];
  const numSameLine = makeFakeEl({ tagName: "STRONG", text: "100" });
  const rubSameLine = { nodeType: 3, nodeValue: " ₽" };
  const sameLineP = makeFakeEl({ tagName: "P", children: [numSameLine] });
  sameLineP.childNodes = [{ ...numSameLine, nodeType: 1 }, rubSameLine];
  const jsxNum = { nodeType: 3, nodeValue: "7" };
  const jsxComment = { nodeType: 8, nodeValue: " " };
  const jsxUnit = { nodeType: 3, nodeValue: " дней" };
  const jsxP = makeFakeEl({ tagName: "P" });
  jsxP.childNodes = [jsxNum, jsxComment, jsxUnit];
  const rangeLeft = { nodeType: 3, nodeValue: "Скидка 10–" };
  const rangeRightStrong = makeFakeEl({ tagName: "STRONG", text: "20%" });
  const rangeCrossP = makeFakeEl({ tagName: "P", children: [rangeRightStrong] });
  rangeCrossP.childNodes = [rangeLeft, { ...rangeRightStrong, nodeType: 1 }];
  const rectByNode = new Map([
    [numBroken.childNodes[0], [{ top: 10, bottom: 46, height: 36 }]],
    [daysBroken, [{ top: 38, bottom: 74, height: 36 }]],
    [privateSpan.childNodes[0], [{ top: 50, bottom: 66, height: 16 }]],
    [rubMasked, [{ top: 70, bottom: 86, height: 16 }]],
    [numSameLine.childNodes[0], [{ top: 100, bottom: 132, height: 32 }]],
    [rubSameLine, [{ top: 114, bottom: 130, height: 16 }]],
    [jsxNum, [{ top: 140, bottom: 156, height: 16 }]],
    [jsxUnit, [{ top: 160, bottom: 176, height: 16 }]],
    [rangeLeft, [{ top: 180, bottom: 196, height: 16 }]],
    [rangeRightStrong.childNodes[0], [{ top: 200, bottom: 216, height: 16 }]],
  ]);
  const createRange = () => {
    let cur = null;
    return {
      setStart(node) { cur = node; },
      setEnd(node) { assert.equal(node, cur); },
      getClientRects() { return rectByNode.get(cur) || [{ top: 10, bottom: 26, height: 16 }]; },
    };
  };
  const result = withFakeDom({ elements: [brokenP, maskedP, sameLineP, jsxP, rangeCrossP], createRange }, () => auditDomInPage({ maskSelectors: [".private"] }));
  assert.deepEqual(result.brokenUnits, [
    { tag: "p", text: "+7 дней" },
    { tag: "p", text: "[masked]" },
    { tag: "p", text: "7 дней" },
    { tag: "p", text: "10–20%" },
  ]);
});

test("мобильные кнопки и textarea: ловит flex-кнопку со span, ссылку .btn и обрезанный дефолтный черновик, пропускает пользовательский ввод", () => {
  const labelSpan = makeFakeEl({ tagName: "SPAN", text: "Длинная кнопка", style: { display: "block" } });
  const wrappedBtn = makeFakeEl({
    tagName: "BUTTON",
    attrs: { id: "cta", disabled: "" },
    style: { display: "inline-flex" },
    rect: box([0, 0, 140, 124]),
    children: [labelSpan],
  });
  wrappedBtn.childNodes = [{ ...labelSpan, nodeType: 1 }];
  const wrappedGhostBtn = makeFakeEl({
    tagName: "A",
    className: "btn ghost",
    attrs: { id: "tg", href: "https://example.invalid/guide" },
    text: "Написать в Telegram",
    style: { display: "inline-flex", backgroundColor: "transparent", paddingLeft: "12px" },
    rect: box([0, 80, 140, 64]),
  });
  const wrappedGridCta = makeFakeEl({
    tagName: "A",
    className: "cta",
    attrs: { id: "pay", href: "#pay" },
    text: "Подключить сейчас",
    style: { display: "grid", backgroundColor: "rgb(20, 20, 20)", paddingLeft: "8px" },
    rect: box([0, 150, 140, 64]),
  });
  const plainLink = makeFakeEl({
    tagName: "A",
    attrs: { id: "inline", href: "/privacy/" },
    text: "Политикой обработки",
    style: { display: "inline", backgroundColor: "transparent", paddingLeft: "0px" },
    rect: box([0, 160, 200, 60]),
  });
  const clippedTa = makeFakeEl({ tagName: "TEXTAREA", attrs: { id: "draft" }, scrollHeight: 160, clientHeight: 120, rect: box([0, 240, 320, 120]) });
  clippedTa.defaultValue = "Предзаполненный текст";
  clippedTa.value = "Предзаполненный текст";
  const userTypedTa = makeFakeEl({
    tagName: "TEXTAREA",
    attrs: { id: "comment" },
    style: { overflowY: "auto" },
    scrollHeight: 180,
    clientHeight: 80,
    rect: box([0, 380, 320, 80]),
  });
  userTypedTa.defaultValue = "";
  userTypedTa.value = "Длинный пользовательский комментарий";
  const badgeTitle = makeFakeEl({ tagName: "SPAN", text: "Корзина" });
  const badgeCount = makeFakeEl({ tagName: "SPAN", text: "3" });
  const singleLineWithBadge = makeFakeEl({
    tagName: "BUTTON",
    attrs: { id: "cart" },
    style: { display: "inline-flex" },
    rect: box([0, 480, 180, 64]),
    children: [badgeTitle, badgeCount],
  });
  singleLineWithBadge.childNodes = [{ ...badgeTitle, nodeType: 1 }, { ...badgeCount, nodeType: 1 }];
  const createRange = () => {
    let cur = null;
    return {
      setStart(node) { cur = node; },
      setEnd() {},
      getClientRects() {
        if (cur === badgeTitle.childNodes[0]) return [{ top: 20, bottom: 44, height: 24 }];
        if (cur === badgeCount.childNodes[0]) return [{ top: 26, bottom: 38, height: 12 }];
        return [{ top: 10, bottom: 26, height: 16 }, { top: 32, bottom: 48, height: 16 }];
      },
    };
  };
  const result = withFakeDom(
    { elements: [wrappedBtn, wrappedGhostBtn, wrappedGridCta, plainLink, singleLineWithBadge, clippedTa, userTypedTa], innerWidth: 375, docScrollWidth: 375, createRange },
    () => auditDomInPage(),
  );
  assert.deepEqual(result.wrappedButtons.map(({ selector }) => selector), ["button#cta", "a#tg", "a#pay"]);
  assert.deepEqual(result.clippedTextareas, [{ selector: "textarea#draft", scrollHeight: 160, clientHeight: 120 }]);
  assert.equal(result.summary.hasIssues, true);
});

test("formatAuditReport выводит все новые категории и их находки", () => {
  const findings = {
    rowAlignment: [{ container: "div#row", slot: 2, topSpread: 9, text: "Описание" }],
    iconCentering: [{ selector: "span#icon", dx: 2, dy: -3 }],
    brokenUnits: [{ tag: "p", text: "100 ₽" }],
    lowContrast: [{ tag: "p", ratio: 2.3, required: 4.5, fg: "rgb(170, 170, 170)", bg: "rgb(255, 255, 255)", text: "Подпись" }],
    occludedInteractive: [{ selector: "button#ok", coveredBy: "div#cover" }],
    smallTouchTargets: [{ selector: "button#tap", width: 35, height: 32 }],
    wrappedButtons: [{ selector: "button#cta", height: 66, text: "Длинная кнопка" }],
    clippedTextareas: [{ selector: "textarea#draft", clientHeight: 120, scrollHeight: 160 }],
  };
  const summary = Object.fromEntries(Object.keys(findings).map((key) => [key + "Count", 1]));
  const result = { scopeFound: true, truncated: [], collapsedNewlines: [], summary: { ...summary, hasIssues: true }, ...findings };
  const report = formatAuditReport(result, "390");
  const fragments = [
    "[390] DOM-аудит", "перекос", "иконк", "единиц", "контраст", "перекрыт", "целей касания",
    "двухстрочных кнопок", "обрезанных полей", "div#row", "span#icon", "100 ₽", "Подпись", "div#cover", "35×32", "button#cta", "textarea#draft",
  ];
  assert.deepEqual(fragments.filter((fragment) => !report.includes(fragment)), []);
});

test("auditDomInPage: находит тупиковую обрезку line-clamp и склеенные переносы строк (включая \\n\\n)", () => {
  const clamped = makeFakeEl({
    tagName: "P",
    text: "Заявка №9\n\nПозиция 1",
    style: { overflow: "hidden", overflowY: "hidden", webkitLineClamp: "2", whiteSpace: "normal" },
    scrollHeight: 98,
    clientHeight: 39,
  });
  const res = withFakeDom({ elements: [clamped] }, () => auditDomInPage());
  assert.equal(res.summary.deadEndTruncatedCount, 1);
  assert.equal(res.summary.collapsedNewlinesCount, 1);
  assert.equal(res.summary.hasIssues, true);
  assert.equal(res.truncated[0].deadEnd, true);
});

test("auditDomInPage: не считает дефектом обрезку с title или кнопкой «Развернуть» и pre-line", () => {
  const withTitle = makeFakeEl({
    tagName: "SPAN",
    text: "Очень длинная тема письма",
    attrs: { title: "Очень длинная тема письма" },
    style: { overflow: "hidden", overflowX: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
    scrollWidth: 420,
    clientWidth: 180,
  });
  const expandBtn = makeFakeEl({ tagName: "BUTTON", text: "Развернуть" });
  const withExpand = makeFakeEl({
    tagName: "P",
    text: "Строка 1\nСтрока 2\nСтрока 3\nСтрока 4",
    style: { overflow: "hidden", overflowY: "hidden", webkitLineClamp: "3", whiteSpace: "pre-line" },
    scrollHeight: 140,
    clientHeight: 60,
  });
  const card = makeFakeEl({ tagName: "DIV", children: [withExpand, expandBtn] });
  card.querySelectorAll = () => [expandBtn];

  const res = withFakeDom({ elements: [withTitle, withExpand, expandBtn] }, () => auditDomInPage());
  assert.equal(res.summary.deadEndTruncatedCount, 0);
  assert.equal(res.summary.collapsedNewlinesCount, 0);
  assert.equal(res.summary.hasIssues, false);
});

test("auditDomInPage: проверяет сам элемент --scope, внешний обрезающий контейнер и не путает меню с раскрытием", () => {
  const scopedSelf = makeFakeEl({
    tagName: "DIV",
    text: "Очень длинная сводка без раскрытия",
    style: { overflow: "hidden", overflowX: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
    scrollWidth: 500,
    clientWidth: 180,
  });
  scopedSelf.querySelectorAll = () => [];
  const selfRes = withFakeDom({ scopedRoot: scopedSelf }, () => auditDomInPage({ scope: ".summary" }));
  assert.equal(selfRes.summary.deadEndTruncatedCount, 1);

  const innerP = makeFakeEl({ tagName: "P", text: "Длинный текст внутри обрезанной карточки", scrollHeight: 100, clientHeight: 100 });
  const menuBtn = makeFakeEl({ tagName: "BUTTON", text: "⋮", attrs: { "aria-expanded": "false", "aria-haspopup": "menu" } });
  const outerBox = makeFakeEl({
    tagName: "DIV",
    style: { overflow: "hidden", overflowY: "hidden" },
    scrollHeight: 100,
    clientHeight: 40,
    children: [innerP],
  });
  const card = makeFakeEl({ tagName: "DIV", children: [outerBox, menuBtn] });
  card.querySelectorAll = () => [menuBtn];
  const outerRes = withFakeDom({ elements: [card, outerBox, innerP, menuBtn] }, () => auditDomInPage());
  assert.equal(outerRes.summary.deadEndTruncatedCount, 1);
  assert.equal(outerRes.truncated[0].tag, "div");
});

test("auditDomInPage: редактирует текст элементов под maskSelectors в [masked] (включая вложенных в обрезающий div)", () => {
  const pii = makeFakeEl({
    tagName: "SPAN",
    className: "customer",
    text: "Иванов Иван Иванович",
    style: { overflow: "visible" },
  });
  const wrapper = makeFakeEl({
    tagName: "DIV",
    style: { overflow: "hidden", overflowX: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
    scrollWidth: 320,
    clientWidth: 120,
    children: [pii],
  });
  wrapper.childNodes = [{ ...pii, nodeType: 1 }];
  const res = withFakeDom({ elements: [wrapper, pii] }, () => auditDomInPage({ maskSelectors: [".customer"] }));
  assert.equal(res.summary.deadEndTruncatedCount, 1);
  assert.equal(res.truncated[0].text, "[masked]");
});

test("auditDomInPage: --scope находит кнопку раскрытия внутри карточки, чужая кнопка в соседней карточке не скрывает баг, вложенный title не скрывает обрезку карточки", () => {
  const scopedText = makeFakeEl({
    tagName: "P",
    attrs: { id: "body-1" },
    text: "Длинный текст карточки",
    style: { overflow: "hidden", overflowY: "hidden", webkitLineClamp: "3" },
    scrollHeight: 120,
    clientHeight: 60,
  });
  const scopedBtn = makeFakeEl({ tagName: "BUTTON", text: "Развернуть", attrs: { "aria-expanded": "false", "aria-controls": "body-1" } });
  const scopedCard = makeFakeEl({ tagName: "DIV", children: [scopedText, scopedBtn] });
  scopedCard.querySelectorAll = () => [scopedText, scopedBtn];
  const scopedRes = withFakeDom({ scopedRoot: scopedCard }, () => auditDomInPage({ scope: ".card" }));
  assert.equal(scopedRes.summary.deadEndTruncatedCount, 0);

  const badText = makeFakeEl({
    tagName: "P",
    text: "Обрезано без кнопки",
    style: { overflow: "hidden", overflowY: "hidden", webkitLineClamp: "2" },
    scrollHeight: 90,
    clientHeight: 40,
  });
  const card1 = makeFakeEl({ tagName: "DIV", children: [badText] });
  const otherBtn = makeFakeEl({ tagName: "BUTTON", text: "Подробнее" });
  const card2 = makeFakeEl({ tagName: "DIV", children: [otherBtn] });
  const list = makeFakeEl({ tagName: "DIV", children: [card1, card2] });
  const listRes = withFakeDom({ elements: [list, card1, badText, card2, otherBtn] }, () => auditDomInPage());
  assert.equal(listRes.summary.deadEndTruncatedCount, 1);

  const titledHeading = makeFakeEl({
    tagName: "H3",
    text: "Длинный заголовок",
    attrs: { title: "Длинный заголовок" },
    style: { overflow: "hidden", overflowX: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
    scrollWidth: 300,
    clientWidth: 150,
  });
  const longBody = makeFakeEl({ tagName: "P", text: "Длинный абзац снизу карточки", scrollHeight: 80, clientHeight: 80 });
  const fixedCard = makeFakeEl({
    tagName: "DIV",
    style: { overflow: "hidden", overflowY: "hidden" },
    scrollHeight: 120,
    clientHeight: 60,
    children: [titledHeading, longBody],
  });
  const nestedRes = withFakeDom({ elements: [fixedCard, titledHeading, longBody] }, () => auditDomInPage());
  assert.equal(nestedRes.summary.deadEndTruncatedCount, 1);
  assert.equal(nestedRes.truncated.some((item) => item.tag === "div" && item.deadEnd), true);
});

test("auditDomInPage: --scope ловит обрезку родителем, inline-перенос рядом со strong и aria-controls в подвале", () => {
  const commentP = makeFakeEl({
    tagName: "P",
    text: "Очень длинный комментарий, обрезанный родителем",
    rect: { width: 300, height: 120, top: 0, bottom: 120, left: 0, right: 300 },
    scrollHeight: 120,
    clientHeight: 120,
  });
  const clipParent = makeFakeEl({
    tagName: "DIV",
    style: { overflow: "hidden", overflowY: "hidden" },
    rect: { width: 300, height: 40, top: 0, bottom: 40, left: 0, right: 300 },
    scrollHeight: 120,
    clientHeight: 40,
    children: [commentP],
  });
  const scopeParentRes = withFakeDom({ scopedRoot: commentP }, () => auditDomInPage({ scope: "#comment" }));
  assert.equal(scopeParentRes.summary.deadEndTruncatedCount, 1);
  assert.equal(clipParent.children[0], commentP);

  const strongEl = makeFakeEl({ tagName: "STRONG", text: "Итого", style: { display: "inline" } });
  const inlineP = makeFakeEl({ tagName: "P", text: "\n100 ₽", style: { whiteSpace: "normal" }, children: [strongEl] });
  inlineP.textContent = "Итого\n100 ₽";
  inlineP.childNodes = [{ ...strongEl, nodeType: 1 }, { nodeType: 3, nodeValue: "\n100 ₽" }];
  const inlineRes = withFakeDom({ elements: [inlineP, strongEl] }, () => auditDomInPage());
  assert.equal(inlineRes.summary.collapsedNewlinesCount, 1);

  const desc = makeFakeEl({
    tagName: "P",
    attrs: { id: "desc" },
    text: "Описание с раскрытием из подвала",
    style: { overflow: "hidden", overflowY: "hidden", webkitLineClamp: "2" },
    scrollHeight: 100,
    clientHeight: 40,
  });
  const footerBtn = makeFakeEl({ tagName: "BUTTON", text: "Показать", attrs: { "aria-expanded": "false", "aria-controls": "desc" } });
  const footerRes = withFakeDom({ elements: [desc, footerBtn], ariaControls: [footerBtn] }, () => auditDomInPage());
  assert.equal(footerRes.summary.deadEndTruncatedCount, 0);
});

test("auditDomInPage: label+textarea не даёт ложный перенос, чужой aria-controls не закрывает другой абзац, --scope height:100% ловит обрезку родителя", () => {
  const ta = makeFakeEl({ tagName: "TEXTAREA", text: "Первая\nВторая", style: { whiteSpace: "pre-wrap" } });
  const lbl = makeFakeEl({ tagName: "LABEL", text: "Комментарий", style: { whiteSpace: "normal" }, children: [ta] });
  lbl.textContent = "КомментарийПервая\nВторая";
  lbl.childNodes = [{ nodeType: 3, nodeValue: "Комментарий" }, { ...ta, nodeType: 1 }];
  const formRes = withFakeDom({ elements: [lbl, ta] }, () => auditDomInPage());
  assert.equal(formRes.summary.collapsedNewlinesCount, 0);

  const p1 = makeFakeEl({ tagName: "P", attrs: { id: "p1" }, text: "Первый обрезанный", style: { overflow: "hidden", overflowY: "hidden", webkitLineClamp: "2" }, scrollHeight: 90, clientHeight: 40 });
  const p2 = makeFakeEl({ tagName: "P", attrs: { id: "p2" }, text: "Второй обрезанный", style: { overflow: "hidden", overflowY: "hidden", webkitLineClamp: "2" }, scrollHeight: 90, clientHeight: 40 });
  const btnForP2 = makeFakeEl({ tagName: "BUTTON", text: "Развернуть", attrs: { "aria-expanded": "false", "aria-controls": "p2" } });
  const card = makeFakeEl({ tagName: "DIV", children: [p1, p2, btnForP2] });
  const multiRes = withFakeDom({ elements: [card, p1, p2, btnForP2], ariaControls: [btnForP2] }, () => auditDomInPage());
  assert.equal(multiRes.summary.deadEndTruncatedCount, 1);

  const inner4Lines = makeFakeEl({ tagName: "P", text: "Четыре строки", scrollHeight: 100, clientHeight: 100 });
  const scopeSec = makeFakeEl({
    tagName: "SECTION",
    rect: { width: 300, height: 40, top: 0, bottom: 40, left: 0, right: 300 },
    scrollHeight: 100,
    clientHeight: 40,
    children: [inner4Lines],
  });
  const clipOuter = makeFakeEl({
    tagName: "DIV",
    style: { overflow: "hidden", overflowY: "hidden" },
    rect: { width: 300, height: 40, top: 0, bottom: 40, left: 0, right: 300 },
    scrollHeight: 100,
    clientHeight: 40,
    children: [scopeSec],
  });
  const h100Res = withFakeDom({ scopedRoot: scopeSec }, () => auditDomInPage({ scope: "#scope" }));
  assert.equal(h100Res.summary.deadEndTruncatedCount, 1);
  assert.equal(clipOuter.children[0], scopeSec);
});

test("auditDomInPage: <br> не даёт ложную склейку, --scope со смещением top ловит обрезку и aria-controls без aria-expanded работает", () => {
  const brNode = { nodeType: 1, tagName: "BR" };
  const brP = makeFakeEl({ tagName: "P", text: "Первая\nВторая", style: { whiteSpace: "normal" } });
  brP.childNodes = [{ nodeType: 3, nodeValue: "Первая" }, brNode, { nodeType: 3, nodeValue: "\nВторая" }];
  const brRes = withFakeDom({ elements: [brP] }, () => auditDomInPage());
  assert.equal(brRes.summary.collapsedNewlinesCount, 0);

  const offsetScope = makeFakeEl({
    tagName: "DIV",
    text: "Три строки по 20px",
    rect: { width: 300, height: 40, top: 40, bottom: 80, left: 0, right: 300 },
    scrollHeight: 60,
    clientHeight: 40,
  });
  const clip80 = makeFakeEl({
    tagName: "DIV",
    style: { overflow: "hidden", overflowY: "hidden" },
    rect: { width: 300, height: 80, top: 0, bottom: 80, left: 0, right: 300 },
    scrollHeight: 100,
    clientHeight: 80,
    children: [offsetScope],
  });
  const offsetRes = withFakeDom({ scopedRoot: offsetScope }, () => auditDomInPage({ scope: "#scope" }));
  assert.equal(offsetRes.summary.deadEndTruncatedCount, 1);
  assert.equal(clip80.children[0], offsetScope);

  const desc2 = makeFakeEl({
    tagName: "P",
    attrs: { id: "desc2" },
    text: "Обрезанный текст",
    style: { overflow: "hidden", overflowY: "hidden", webkitLineClamp: "2" },
    scrollHeight: 90,
    clientHeight: 40,
  });
  const showMoreBtn = makeFakeEl({ tagName: "BUTTON", text: "Показать полностью", attrs: { "aria-controls": "desc2" } });
  const btnRes = withFakeDom({ elements: [desc2, showMoreBtn], ariaControls: [showMoreBtn] }, () => auditDomInPage());
  assert.equal(btnRes.summary.deadEndTruncatedCount, 0);

  const disabledBtn = makeFakeEl({ tagName: "BUTTON", text: "Показать полностью", attrs: { "aria-controls": "desc2", disabled: "" } });
  const disabledRes = withFakeDom({ elements: [desc2, disabledBtn], ariaControls: [disabledBtn] }, () => auditDomInPage());
  assert.equal(disabledRes.summary.deadEndTruncatedCount, 1);

  const nestedDiv = makeFakeEl({ tagName: "DIV", text: "Комментарий", style: { display: "block" } });
  const outerDiv = makeFakeEl({ tagName: "DIV", text: "Описание\n", style: { display: "block", whiteSpace: "normal" }, children: [nestedDiv] });
  outerDiv.textContent = "Описание\nКомментарий";
  outerDiv.childNodes = [{ nodeType: 3, nodeValue: "Описание\n" }, { ...nestedDiv, nodeType: 1 }];
  const blockRes = withFakeDom({ elements: [outerDiv, nestedDiv] }, () => auditDomInPage());
  assert.equal(blockRes.summary.collapsedNewlinesCount, 0);

  const s1 = makeFakeEl({ tagName: "STRONG", text: "Первая строка", style: { display: "inline" } });
  const s2 = makeFakeEl({ tagName: "SPAN", text: "Вторая строка", style: { display: "inline" } });
  const betweenP = makeFakeEl({ tagName: "P", text: "\n", style: { whiteSpace: "normal" }, children: [s1, s2] });
  betweenP.textContent = "Первая строка\nВторая строка";
  betweenP.childNodes = [{ ...s1, nodeType: 1 }, { nodeType: 3, nodeValue: "\n" }, { ...s2, nodeType: 1 }];
  const betweenRes = withFakeDom({ elements: [betweenP, s1, s2] }, () => auditDomInPage());
  assert.equal(betweenRes.summary.collapsedNewlinesCount, 1);

  const hiddenSummary = makeFakeEl({ tagName: "DIV", text: "Скрытый", style: { display: "none" } });
  const visibleSummary = makeFakeEl({
    tagName: "DIV",
    text: "Видимый обрезанный",
    style: { overflow: "hidden", overflowX: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
    scrollWidth: 400,
    clientWidth: 150,
  });
  const multiScopeRes = withFakeDom({ scopedRoots: [hiddenSummary, visibleSummary] }, () => auditDomInPage({ scope: ".summary" }));
  assert.equal(multiScopeRes.summary.deadEndTruncatedCount, 1);

  const showMoreBtn2 = makeFakeEl({ tagName: "BUTTON", text: "Показать ещё", attrs: { "aria-expanded": "false" } });
  const textWithShowMore = makeFakeEl({
    tagName: "P",
    text: "Длинный текст",
    style: { overflow: "hidden", overflowY: "hidden", webkitLineClamp: "2" },
    scrollHeight: 90,
    clientHeight: 40,
  });
  const cardShowMore = makeFakeEl({ tagName: "DIV", children: [textWithShowMore, showMoreBtn2] });
  const showMoreRes = withFakeDom({ elements: [cardShowMore, textWithShowMore, showMoreBtn2] }, () => auditDomInPage());
  assert.equal(showMoreRes.summary.deadEndTruncatedCount, 0);

  const wrappedP = makeFakeEl({
    tagName: "P",
    text: "Абзац в обёртке с id",
    style: { overflow: "hidden", overflowY: "hidden", webkitLineClamp: "2" },
    scrollHeight: 90,
    clientHeight: 40,
  });
  const detailsWrap = makeFakeEl({ tagName: "DIV", attrs: { id: "details" }, children: [wrappedP] });
  const detailsBtn = makeFakeEl({ tagName: "BUTTON", text: "Показать ещё", attrs: { "aria-controls": "details", "aria-expanded": "false" } });
  const detailsRes = withFakeDom({ elements: [detailsWrap, wrappedP, detailsBtn], ariaControls: [detailsBtn] }, () => auditDomInPage());
  assert.equal(detailsRes.summary.deadEndTruncatedCount, 0);

  const alreadyOpenBtn = makeFakeEl({ tagName: "BUTTON", text: "Скрыть", attrs: { "aria-controls": "details", "aria-expanded": "true" } });
  const alreadyOpenRes = withFakeDom({ elements: [detailsWrap, wrappedP, alreadyOpenBtn], ariaControls: [alreadyOpenBtn] }, () => auditDomInPage());
  assert.equal(alreadyOpenRes.summary.deadEndTruncatedCount, 1);

  const emptyTitleP = makeFakeEl({
    tagName: "P",
    attrs: { title: "" },
    text: "Пустой title не считается тултипом",
    style: { overflow: "hidden", overflowY: "hidden", webkitLineClamp: "2" },
    scrollHeight: 90,
    clientHeight: 40,
  });
  const emptyTitleRes = withFakeDom({ elements: [emptyTitleP] }, () => auditDomInPage());
  assert.equal(emptyTitleRes.summary.deadEndTruncatedCount, 1);

  const dialogComment = makeFakeEl({
    tagName: "P",
    text: "Обрезанный комментарий внутри диалога",
    style: { overflow: "hidden", overflowX: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
    scrollWidth: 400,
    clientWidth: 150,
  });
  const dialogWrap = makeFakeEl({
    tagName: "DIV",
    attrs: { role: "dialog", "aria-describedby": "dlg-desc" },
    style: { overflow: "hidden", overflowY: "hidden" },
    scrollHeight: 320,
    clientHeight: 200,
    children: [dialogComment],
  });
  const dlgDesc = makeFakeEl({ tagName: "P", attrs: { id: "dlg-desc" }, text: "Проверьте данные заявки" });
  const dialogRes = withFakeDom({ scopedRoot: dialogWrap, byId: { "dlg-desc": dlgDesc } }, () => auditDomInPage({ scope: "[role=dialog]" }));
  assert.equal(dialogRes.summary.deadEndTruncatedCount, 1);

  const commentInStatusCard = makeFakeEl({
    tagName: "P",
    text: "Очень длинный комментарий, который не виден полностью",
    style: { overflow: "hidden", overflowX: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
    scrollWidth: 420,
    clientWidth: 160,
  });
  const statusCard = makeFakeEl({ tagName: "DIV", attrs: { title: "Просрочено" }, children: [commentInStatusCard] });
  const statusCardRes = withFakeDom({ elements: [statusCard, commentInStatusCard] }, () => auditDomInPage());
  assert.equal(statusCardRes.summary.deadEndTruncatedCount, 1);

  const linkWithActionTitle = makeFakeEl({
    tagName: "A",
    attrs: { title: "Открыть заявку" },
    text: "Очень длинное название заявки для согласования",
    style: { overflow: "hidden", overflowX: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
    scrollWidth: 420,
    clientWidth: 160,
  });
  const showItemsBtn = makeFakeEl({ tagName: "BUTTON", text: "Показать все позиции" });
  const cardWithItemsBtn = makeFakeEl({ tagName: "DIV", children: [linkWithActionTitle, showItemsBtn] });
  const actionRes = withFakeDom({ elements: [cardWithItemsBtn, linkWithActionTitle, showItemsBtn] }, () => auditDomInPage());
  assert.equal(actionRes.summary.deadEndTruncatedCount, 1);

  const actionTip = makeFakeEl({ tagName: "DIV", attrs: { id: "act-tip", role: "tooltip" }, text: "Открыть заявку" });
  const linkWithTip = makeFakeEl({
    tagName: "A",
    attrs: { "aria-describedby": "act-tip" },
    text: "Очень длинное название заявки для согласования",
    style: { overflow: "hidden", overflowX: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
    scrollWidth: 420,
    clientWidth: 160,
  });
  const tipRes = withFakeDom({ elements: [linkWithTip], byId: { "act-tip": actionTip } }, () => auditDomInPage());
  assert.equal(tipRes.summary.deadEndTruncatedCount, 1);

  const dupLabelBtn = makeFakeEl({ tagName: "BUTTON", text: "Развернуть", attrs: { "aria-label": "Развернуть" } });
  const textWithDupBtn = makeFakeEl({
    tagName: "P",
    text: "Длинный текст",
    style: { overflow: "hidden", overflowY: "hidden", webkitLineClamp: "2" },
    scrollHeight: 90,
    clientHeight: 40,
  });
  const cardDupBtn = makeFakeEl({ tagName: "DIV", children: [textWithDupBtn, dupLabelBtn] });
  const dupBtnRes = withFakeDom({ elements: [cardDupBtn, textWithDupBtn, dupLabelBtn] }, () => auditDomInPage());
  assert.equal(dupBtnRes.summary.deadEndTruncatedCount, 0);

  const scmCell = makeFakeEl({
    tagName: "SPAN",
    attrs: { "data-overflow-hint": "" },
    text: "Очень длинное наименование позиции в реестре",
    style: { overflow: "hidden", overflowX: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
    scrollWidth: 420,
    clientWidth: 160,
  });
  const scmRes = withFakeDom({ elements: [scmCell] }, () => auditDomInPage());
  assert.equal(scmRes.summary.deadEndTruncatedCount, 0);

  const fioCell = makeFakeEl({
    tagName: "SPAN",
    attrs: { "data-overflow-hint": "Длинная-Фамилия Иван Олегович", "data-overflow-hint-always": "" },
    text: "Длинная-Фамилия И. О.",
    style: { overflow: "hidden", overflowX: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
    scrollWidth: 260,
    clientWidth: 120,
  });
  const fioRes = withFakeDom({ elements: [fioCell] }, () => auditDomInPage());
  assert.equal(fioRes.summary.deadEndTruncatedCount, 0);

  const scrollTable = makeFakeEl({
    tagName: "DIV",
    text: "Широкая таблица",
    style: { overflowX: "auto" },
    rect: { width: 240, height: 100, top: 0, bottom: 100, left: 0, right: 240 },
    scrollWidth: 700,
    clientWidth: 240,
    scrollHeight: 100,
    clientHeight: 100,
  });
  const panelClip = makeFakeEl({
    tagName: "DIV",
    style: { overflow: "hidden", overflowY: "hidden" },
    rect: { width: 240, height: 120, top: 0, bottom: 120, left: 0, right: 240 },
    scrollHeight: 200,
    clientHeight: 120,
    children: [scrollTable],
  });
  const scrollTableRes = withFakeDom({ scopedRoot: scrollTable }, () => auditDomInPage({ scope: "#table" }));
  assert.equal(scrollTableRes.summary.deadEndTruncatedCount, 0);
  assert.equal(panelClip.children[0], scrollTable);
});

test("auditDomInPage: игнорирует overflow: auto и JSX-отступы, но ловит горизонтальный скролл", () => {
  const scrollable = makeFakeEl({
    tagName: "DIV",
    text: "\n   Просто заголовок   \n",
    style: { overflowY: "auto", whiteSpace: "normal" },
    scrollHeight: 400,
    clientHeight: 200,
  });
  const res = withFakeDom({ elements: [scrollable], innerWidth: 1440, docScrollWidth: 1520 }, () => auditDomInPage());
  assert.equal(res.summary.deadEndTruncatedCount, 0);
  assert.equal(res.summary.collapsedNewlinesCount, 0);
  assert.equal(res.horizontalOverflow.hasOverflow, true);
  assert.equal(res.summary.hasIssues, true);
});

test("parseArgs: разбирает флаги и отклоняет некорректный вызов с кодом 2", () => {
  assert.deepEqual(parseArgs([`http://${IPV4_LOOPBACK}:3000/requests`, "--task", "t-1", "--scope", "[role=dialog]", "--json"]), {
    url: `http://${IPV4_LOOPBACK}:3000/requests`,
    task: "t-1",
    wait: null,
    scope: "[role=dialog]",
    json: true,
  });
  assert.throws(
    () => parseArgs(["--task", "t-1"]),
    (err) => err instanceof UiError && err.code === 2 && err.message.includes(USAGE),
  );
});

test("runDomAudit и runAudit: передают auditDomInPage в page.evaluate и форматируют отчёт", async () => {
  const repo = makeRepo();
  try {
    const project = loadProject({ cwd: repo.root, name: "my-app", projectsDir: FIXTURE_PROJECTS });
    const fakeResult = {
      scopeFound: true,
      horizontalOverflow: { hasOverflow: false, scrollWidth: 1440, innerWidth: 1440 },
      truncated: [{ tag: "p", text: "Заявка №9...", deadEnd: true, scrollHeight: 98, clientHeight: 39, scrollWidth: 300, clientWidth: 300, hasTooltip: false, hasExpandControl: false }],
      collapsedNewlines: [],
      summary: { deadEndTruncatedCount: 1, collapsedNewlinesCount: 0, hasHorizontalOverflow: false, hasIssues: true },
    };
    const seen = [];
    const page = {
      on() {},
      goto: async () => ({ status: () => 200 }),
      waitForSelector: async () => {},
      evaluate: async (fnOrScript) => {
        if (typeof fnOrScript === "string" && fnOrScript.includes("auditDomInPage(")) {
          const match = fnOrScript.match(/return auditDomInPage\((.*)\);/);
          seen.push(match ? JSON.parse(match[1]) : null);
          return fakeResult;
        }
        return undefined;
      },
    };
    const browser = {
      newContext: async () => ({ newPage: async () => page, close: async () => {} }),
      close: async () => {},
    };
    const direct = await runDomAudit(page, { scope: ".popover" });
    assert.equal(direct.summary.deadEndTruncatedCount, 1);
    const out = await runAudit(
      { ...project, verify: { ...project.verify, mask: [".customer"] } },
      { url: `http://${IPV4_LOOPBACK}:8765/`, task: "b-1", scope: ".popover" },
      { loadPlaywright: async () => ({ chromium: { launch: async () => browser } }) },
    );
    assert.equal(out.hasIssues, true);
    assert.ok(seen.every((s) => s.scope === ".popover"));
    assert.deepEqual(seen.at(-1).maskSelectors, [".customer"]);
    assert.match(formatAuditReport(direct, "1440-light"), /тупиковых обрезок: 1/);
  } finally {
    repo.cleanup();
  }
});
