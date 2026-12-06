// Эти функции выполняются напрямую и после сериализации в page.evaluate.

function visibleMetricBox(el, style) {
  if (el.hidden || style.display === "none" || /^(hidden|collapse)$/.test(style.visibility) || Number(style.opacity) === 0) return null;
  if (el.checkVisibility?.({ checkOpacity: true }) === false) return null;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const clipped = style.overflow === "hidden" || style.overflow === "clip";
  return clipped && rect.width <= 1 && rect.height <= 1 ? null : rect;
}

function directMetricTextNodes(el) {
  return Array.from(el.childNodes || []).filter((node) => node.nodeType === 3 && node.nodeValue?.trim());
}

function metricSelector(el, masked) {
  const tag = el.tagName.toLowerCase();
  if (masked) return tag;
  const id = el.getAttribute("id");
  const className = el.getAttribute("class")?.trim().split(/\s+/)[0];
  const escape = (name) => globalThis.CSS?.escape(name) ?? name;
  if (id) return `${tag}#${escape(id)}`;
  return className ? `${tag}.${escape(className)}` : tag;
}

function semanticMetricClasses(el) {
  const utility = /^(?:(?:sm|md|lg|xl|2xl):)?(?:flex|inline-flex|grid|inline-grid|block|inline-block|inline|contents|relative|absolute|fixed|sticky|static|container|row|d-[a-z-]+|(?:col|flex|grid|items|justify|self|place|content|gap|space|min-w|max-w|min-h|max-h|w|h|p|px|py|pt|pr|pb|pl|m|mx|my|mt|mr|mb|ml|rounded|border|bg|text|shadow|overflow|z)(?:-[a-z0-9./-]+)?)$/;
  return (el.getAttribute("class") || "").trim().split(/\s+/).filter((token) => token && !utility.test(token));
}

function comparableColumns(first, next) {
  if (first.tag !== next.tag || first.slots.size < 2 || next.slots.size < 2) return false;
  if (first.signature === next.signature) return true;
  if (first.slots.get(0)?.child.tagName !== next.slots.get(0)?.child.tagName) return false;
  return first.classes.some((name) => next.classes.includes(name));
}

function scanRowAlignment(el, style, { identify, safeText }) {
  if (!/^(inline-)?(grid|flex)$/.test(style.display)) return [];
  const rows = [];
  for (const column of Array.from(el.children || [])) {
    const rect = visibleMetricBox(column, getComputedStyle(column));
    if (!rect) continue;
    const slots = new Map();
    let visibleIndex = 0;
    for (const child of Array.from(column.children || [])) {
      const box = visibleMetricBox(child, getComputedStyle(child));
      if (box) {
        slots.set(visibleIndex, { child, top: box.top });
        visibleIndex += 1;
      }
    }
    if (!slots.size) continue;
    const entry = {
      rect, slots, tag: column.tagName,
      signature: [...slots.values()].map(({ child }) => child.tagName).join(","),
      classes: semanticMetricClasses(column),
    };
    const row = rows.find(([first, ...others]) =>
      Math.abs(rect.top - first.rect.top) < 30 &&
      [first, ...others].every((peer) => Math.abs(rect.left - peer.rect.left) > 40 && comparableColumns(peer, entry)),
    );
    if (row) row.push(entry);
    else rows.push([entry]);
  }
  const issues = [];
  for (const row of rows.filter((group) => group.length >= 2)) {
    const indices = new Set(row.flatMap(({ slots }) => [...slots.keys()]));
    for (const index of indices) {
      const slots = row.map((column) => column.slots.get(index)).filter(Boolean);
      if (slots.length < 2) continue;
      const tops = slots.map(({ top }) => top);
      const topSpread = Math.max(...tops) - Math.min(...tops);
      if (topSpread > 2) {
        const text = [...new Set(slots.map(({ child }) => safeText(child)).filter(Boolean))].join(" / ").slice(0, 120);
        issues.push({ container: identify(el), slot: index + 1, topSpread, text });
      }
    }
  }
  return issues;
}

function isIconOnlyContainer(el, iconEl) {
  let current = el;
  for (let depth = 0; current && current !== iconEl && depth < 16; depth += 1) {
    if (directMetricTextNodes(current).length) return false;
    const visibleChildren = Array.from(current.children || [])
      .filter((child) => visibleMetricBox(child, getComputedStyle(child)));
    if (visibleChildren.length !== 1) return false;
    [current] = visibleChildren;
  }
  return current === iconEl;
}

function scanIconCentering(el, rect, { textNodes, identify }) {
  if (el.tagName.toLowerCase() === "svg" || rect.width > 64 || rect.height > 64 || textNodes.length) return null;
  const icons = Array.from(el.querySelectorAll?.("svg") || [])
    .filter((child) => child.tagName.toLowerCase() === "svg")
    .map((svg) => ({ svg, box: visibleMetricBox(svg, getComputedStyle(svg)) }))
    .filter(({ box }) => box);
  if (icons.length !== 1) return null;
  const [{ svg, box: icon }] = icons;
  if (icon.width < 8 || icon.height < 8 || !isIconOnlyContainer(el, svg)) return null;
  const dx = icon.left + icon.width / 2 - (rect.left + rect.width / 2);
  const dy = icon.top + icon.height / 2 - (rect.top + rect.height / 2);
  return Math.abs(dx) > 1.5 || Math.abs(dy) > 1.5 ? { selector: identify(el), dx, dy } : null;
}

function scanSplitRanges(el, textNodes, masked) {
  const pattern = /\d+(?:[\u2060]?[–-][\u2060]?\d+)+%?/gu;
  const range = document.createRange();
  const issues = [];
  for (const node of textNodes) {
    for (const match of node.nodeValue.matchAll(pattern)) {
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      const rects = Array.from(range.getClientRects());
      if (rects.length >= 2 && Math.abs(rects.at(-1).top - rects[0].top) > 4) {
        issues.push({ tag: el.tagName.toLowerCase(), text: masked ? "[masked]" : match[0].replace(/\u2060/g, "").slice(0, 120) });
      }
    }
  }
  return issues;
}

function edgeInlineTextNode(node, fromEnd, owner = null) {
  if (!node) return null;
  if (node.nodeType === 3) return node.nodeValue?.trim() ? { node, owner } : null;
  if (node.nodeType !== 1) return null;
  if (!/^(STRONG|B|EM|I|SPAN|SMALL|MARK|A|CODE|SUB|SUP|S|U|INS|DEL|ABBR|TIME|VAR)$/.test(node.tagName.toUpperCase())) return null;
  if (getComputedStyle(node).display === "none") return null;
  const kids = Array.from(node.childNodes || []);
  const ordered = fromEnd ? kids.reverse() : kids;
  for (const kid of ordered) {
    const found = edgeInlineTextNode(kid, fromEnd, node);
    if (found) return found;
  }
  return null;
}

function measureCrossNodeBreak(prevNode, nextNode, match) {
  const digitIdx = prevNode.nodeValue.search(/\d(?=\D*$)/u);
  if (digitIdx < 0) return false;
  const unitStart = match[0].length - match[1].length;
  const range = document.createRange();
  range.setStart(prevNode, digitIdx);
  range.setEnd(prevNode, digitIdx + 1);
  const rectA = Array.from(range.getClientRects()).at(-1);
  range.setStart(nextNode, unitStart);
  range.setEnd(nextNode, match[0].length);
  const rectB = Array.from(range.getClientRects())[0];
  if (!rectA || !rectB) return false;
  const bottomA = rectA.bottom ?? rectA.top + (rectA.height || 12);
  const bottomB = rectB.bottom ?? rectB.top + (rectB.height || 12);
  return rectB.top - rectA.top > 4 && bottomB - bottomA > 4;
}

function crossNodeMatch(prevText, nextText) {
  const numMatch = /([+-]?\d[\d\s\u00A0.,]*)\s*$/u.exec(prevText);
  const unitMatch = /^\s*(₽|%|мс|МБ|ГБ|КБ|px|дней|дня|день|минут|минуты|мин|секунд|секунды|сек|час|часа|часов|мес|год|года|лет|чел\.?|полей|клик|раз|шт\.?)(?=$|[\s.,;:!?)/])/u.exec(nextText);
  if (numMatch && unitMatch) return { rightMatch: unitMatch, snippet: `${numMatch[1].trim()} ${unitMatch[1]}` };
  const rangeTail = /(\d+)[\u2060]?([–-])?[\u2060]?$/u.exec(prevText);
  const rangeHead = /^[\u2060]?([–-])?[\u2060]?(\d+%?)/u.exec(nextText);
  if (rangeTail && rangeHead && Boolean(rangeTail[2]) !== Boolean(rangeHead[1])) {
    return { rightMatch: [rangeHead[0], rangeHead[2]], snippet: `${rangeTail[1]}${rangeTail[2] || rangeHead[1]}${rangeHead[2]}` };
  }
  return null;
}

function crossNodeBreakIssue(prev, next, { el, isMasked }) {
  const pair = crossNodeMatch(prev.node.nodeValue, next.node.nodeValue);
  if (!pair || !measureCrossNodeBreak(prev.node, next.node, pair.rightMatch)) return null;
  const hide = [el, prev.el, prev.owner, next.el, next.owner].some((item) => item && isMasked(item));
  const snippet = pair.snippet.replace(/\s+/g, " ").slice(0, 120);
  return { tag: el.tagName.toLowerCase(), text: hide ? "[masked]" : snippet };
}

function scanCrossNodeUnits(el, style, isMasked) {
  if (typeof document.createRange !== "function" || /flex|grid/.test(style.display || "")) return [];
  const issues = [];
  let prev = null;
  for (const child of Array.from(el.childNodes || [])) {
    if (child.nodeType === 8 || (child.nodeType === 3 && !child.nodeValue?.trim())) continue;
    const first = edgeInlineTextNode(child, false, el);
    const last = edgeInlineTextNode(child, true, el);
    if (!first) { prev = null; continue; }
    const childEl = child.nodeType === 1 ? child : null;
    if (prev) {
      const issue = crossNodeBreakIssue(prev, { ...first, el: childEl }, { el, isMasked });
      if (issue) issues.push(issue);
    }
    prev = { ...last, el: childEl };
  }
  return issues;
}

function scanBrokenUnits(el, textNodes, masked) {
  if (typeof document.createRange !== "function" || !textNodes.length) return [];
  const pattern = /\d[\d\s\u00A0.,]*(?:\s|\u00A0)?(?:₽|%|мс|МБ|ГБ|КБ|px|дней|дня|день|минут|минуты|мин|секунд|секунды|сек|час|часа|часов|мес|год|года|лет|чел\.?|полей|клик|раз|шт\.?)(?=$|[\s.,;:!?)/])/gu;
  const range = document.createRange();
  const issues = [];
  for (const node of textNodes) {
    for (const match of node.nodeValue.matchAll(pattern)) {
      const lastDigit = match[0].search(/\d(?=\D*$)/u);
      range.setStart(node, match.index + lastDigit);
      range.setEnd(node, match.index + match[0].length);
      const rects = Array.from(range.getClientRects());
      if (rects.length >= 2 && Math.abs(rects.at(-1).top - rects[0].top) > 4) {
        issues.push({ tag: el.tagName.toLowerCase(), text: masked ? "[masked]" : match[0].replace(/\s+/g, " ").slice(0, 120) });
      }
    }
  }
  return [...issues, ...scanSplitRanges(el, textNodes, masked)];
}

function isDisabledMetricElement(el) {
  for (let current = el; current; current = current.parentElement) {
    if (current.disabled || current.matches?.(":disabled") || current.getAttribute?.("disabled") != null || current.getAttribute?.("aria-disabled") === "true") {
      return true;
    }
  }
  return false;
}

function readMetricColor(value) {
  if (value === "transparent") return [0, 0, 0, 0];
  const match = /^(rgba?|color)\((?:srgb )?([^)]*)\)$/.exec(value || "");
  if (!match) return null;
  const values = match[2].trim().split(/[\s,/]+/);
  if (values.length < 3 || values.length > 4) return null;
  const unit = (token, scale) => token.endsWith("%") ? Number(token.slice(0, -1)) * scale / 100 : Number(token);
  const channels = values.slice(0, 3).map((token) => unit(token, match[1] === "color" ? 1 : 255));
  if (match[1] === "color") for (const index of channels.keys()) channels[index] *= 255;
  const alpha = values.length === 4 ? unit(values[3], 1) : 1;
  if (![...channels, alpha].every(Number.isFinite)) return null;
  return [...channels.map((channel) => Math.max(0, Math.min(255, channel))), Math.max(0, Math.min(1, alpha))];
}

function blendMetricColor(front, back) {
  return back.map((channel, index) => front[index] * front[3] + channel * (1 - front[3]));
}

function effectiveMetricBackground(el, style) {
  const layers = [];
  let base = [255, 255, 255];
  for (let current = el; current; current = current.parentElement) {
    const currentStyle = current === el ? style : getComputedStyle(current);
    const image = currentStyle.backgroundImage;
    if (image && image !== "none") return null;
    const color = readMetricColor(currentStyle.backgroundColor || "transparent");
    if (!color) return null;
    if (color[3] === 1) {
      base = color.slice(0, 3);
      break;
    }
    if (color[3] > 0) layers.push(color);
  }
  return layers.reduceRight((back, front) => blendMetricColor(front, back), base);
}

function metricLuminance(color) {
  const [r, g, b] = color.map((channel) => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function scanLowContrast(el, style, { textNodes, masked }) {
  if (!textNodes.length || isDisabledMetricElement(el)) return null;
  const foreground = readMetricColor(style.color);
  if (!foreground) return null;
  const background = effectiveMetricBackground(el, style);
  if (!background) return null;
  const frontLight = metricLuminance(blendMetricColor(foreground, background));
  const backLight = metricLuminance(background);
  const ratio = (Math.max(frontLight, backLight) + 0.05) / (Math.min(frontLight, backLight) + 0.05);
  const size = Number.parseFloat(style.fontSize);
  const weight = style.fontWeight === "bold" ? 700 : Number(style.fontWeight);
  const required = size >= 24 || (size >= 18.66 && weight >= 700) ? 3 : 4.5;
  if (ratio >= required) return null;
  return {
    tag: el.tagName.toLowerCase(), ratio, required, fg: style.color,
    bg: `rgb(${background.map((channel) => Number(channel.toFixed(2))).join(", ")})`,
    text: masked ? "[masked]" : textNodes.map((node) => node.nodeValue).join(" ").replace(/\s+/g, " ").trim().slice(0, 120),
  };
}

function classifyMetricControl(el) {
  const tag = el.tagName.toUpperCase();
  const role = el.getAttribute("role");
  const button = tag === "BUTTON" || role === "tab" || role === "button";
  const control = button || (tag === "A" && el.getAttribute("href") != null) ||
    (tag === "INPUT" && el.getAttribute("type")?.toLowerCase() !== "hidden") || /^(SELECT|TEXTAREA)$/.test(tag);
  return { button, control };
}

function containsMetricNode(ancestor, node) {
  if (ancestor.contains) return ancestor.contains(node);
  for (let current = node; current; current = current.parentElement) if (current === ancestor) return true;
  return false;
}

function scanInteractiveMetrics(el, rect, { findings, identify }) {
  const { button, control } = classifyMetricControl(el);
  if (!control || isDisabledMetricElement(el)) return;
  const { top, left, bottom, right, width, height } = rect;
  if (!(top >= 0 && left >= 0 && bottom <= window.innerHeight && right <= window.innerWidth)) return;
  const hit = document.elementFromPoint?.(left + width / 2, top + height / 2);
  if (hit && hit !== el && !containsMetricNode(el, hit) && !containsMetricNode(hit, el)) {
    findings.occludedInteractive.push({ selector: identify(el), coveredBy: identify(hit) });
  }
  if (window.innerWidth <= 480 && button && (width < 36 || height < 36)) {
    findings.smallTouchTargets.push({ selector: identify(el), width, height });
  }
}

function isButtonLikeControl(el, style) {
  const tag = el.tagName.toUpperCase();
  if (tag === "BUTTON" || el.getAttribute("role") === "button") return true;
  if (tag !== "A" || el.getAttribute("href") == null) return false;
  if (/(?:^|\s|[-_])(btn|button)(?:$|\s|[-_])/i.test(el.getAttribute("class") || "")) return true;
  if (!/^(inline-)?(flex|block|grid)$/.test(style.display || "")) return false;
  const bg = readMetricColor(style.backgroundColor || "transparent");
  return Boolean((bg && bg[3] > 0.1) || Number.parseFloat(style.borderTopWidth || "0") >= 1);
}

function hasMultilineButtonText(el) {
  if (typeof document.createRange !== "function") return false;
  const range = document.createRange();
  const boxes = [];
  const collect = (node) => {
    for (const child of Array.from(node.childNodes || [])) {
      if (child.nodeType === 3 && child.nodeValue?.trim()) {
        range.setStart(child, 0);
        range.setEnd(child, child.nodeValue.length);
        for (const box of Array.from(range.getClientRects())) {
          const bottom = box.bottom ?? box.top + (box.height || 12);
          boxes.push({ top: box.top, bottom });
        }
      } else if (child.nodeType === 1) {
        collect(child);
      }
    }
  };
  collect(el);
  if (boxes.length < 2) return false;
  boxes.sort((a, b) => a.top - b.top);
  return boxes.some((box, index) => index > 0 && box.top >= boxes[0].bottom - 2);
}

function scanWrappedButton(el, rect, { style, identify, safeText }) {
  if (window.innerWidth > 480 || rect.height <= 56) return null;
  if (!isButtonLikeControl(el, style)) return null;
  const hasBlockChild = Array.from(el.children || [])
    .some((child) => /^(DIV|P|H[1-6]|SECTION|ARTICLE|HEADER|FOOTER|UL|OL|LI|FIGURE)$/.test(child.tagName.toUpperCase()));
  if (hasBlockChild || !hasMultilineButtonText(el)) return null;
  return { selector: identify(el), height: Math.round(rect.height), text: safeText(el).slice(0, 60) };
}

function scanClippedTextarea(el, style, identify) {
  if (el.tagName.toUpperCase() !== "TEXTAREA" || isDisabledMetricElement(el)) return null;
  const value = String(el.value || "");
  if (!value.trim() || el.scrollHeight <= el.clientHeight + 2) return null;
  const clipped = style.overflowY === "hidden" || style.overflowY === "clip";
  const prefilled = Boolean(String(el.defaultValue || "").trim()) && value === el.defaultValue;
  if (!clipped && !prefilled) return null;
  return { selector: identify(el), scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
}

export function scanAuditMetrics(candidates, safeText, isMasked) {
  const findings = {
    rowAlignment: [], iconCentering: [], brokenUnits: [], lowContrast: [],
    occludedInteractive: [], smallTouchTargets: [], wrappedButtons: [], clippedTextareas: [],
  };
  const identify = (el) => metricSelector(el, isMasked(el));
  for (const el of candidates) {
    if (!el?.tagName) continue;
    const tag = el.tagName.toUpperCase();
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|PATH|OPTION)$/.test(tag)) continue;
    const style = getComputedStyle(el);
    const rect = visibleMetricBox(el, style);
    if (!rect) continue;
    const textNodes = directMetricTextNodes(el);
    const masked = textNodes.length > 0 && isMasked(el);
    findings.rowAlignment.push(...scanRowAlignment(el, style, { identify, safeText }));
    const icon = scanIconCentering(el, rect, { textNodes, identify });
    if (icon) findings.iconCentering.push(icon);
    findings.brokenUnits.push(...scanBrokenUnits(el, textNodes, masked), ...scanCrossNodeUnits(el, style, isMasked));
    const contrast = scanLowContrast(el, style, { textNodes, masked });
    if (contrast) findings.lowContrast.push(contrast);
    scanInteractiveMetrics(el, rect, { findings, identify });
    const wrapped = scanWrappedButton(el, rect, { style, identify, safeText });
    if (wrapped) findings.wrappedButtons.push(wrapped);
    const clippedTa = scanClippedTextarea(el, style, identify);
    if (clippedTa) findings.clippedTextareas.push(clippedTa);
  }
  return findings;
}

export const AUDIT_METRIC_BROWSER_FNS = [
  visibleMetricBox, directMetricTextNodes, metricSelector, semanticMetricClasses, comparableColumns, scanRowAlignment,
  isIconOnlyContainer, scanIconCentering, scanSplitRanges, edgeInlineTextNode, measureCrossNodeBreak,
  crossNodeMatch, crossNodeBreakIssue, scanCrossNodeUnits, scanBrokenUnits, isDisabledMetricElement, readMetricColor, blendMetricColor, effectiveMetricBackground, metricLuminance,
  scanLowContrast, classifyMetricControl, containsMetricNode, scanInteractiveMetrics, isButtonLikeControl,
  hasMultilineButtonText, scanWrappedButton, scanClippedTextarea, scanAuditMetrics,
];
