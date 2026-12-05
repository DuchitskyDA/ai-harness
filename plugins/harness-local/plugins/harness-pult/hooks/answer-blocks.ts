// Разбор ответа модели на обычные части и блоки-маркеры (правило - hooks/answer_markers.json): метка с первой
// колонки, вне `; block=list забирает следующие строки-пункты. Размечаются все блоки ключа.
export type Marker = { key: string; start: string; block: 'line' | 'list' };
export type AnswerPart =
  | { kind: 'plain'; gap: number; text: string }
  | { kind: 'marker'; gap: number; key: string; text: string };

const BULLET = /^(?:[-*]|\d+\.)\s+/;

function isMarker(m: unknown): m is Marker {
  if (typeof m !== 'object' || m === null) return false;
  const r = m as Record<string, unknown>;
  return typeof r.key === 'string' && typeof r.start === 'string' && (r.block === 'line' || r.block === 'list');
}

/** Маркеры из текста answer_markers.json; любая ошибка формата - []. */
export function parseMarkers(text: string): Marker[] {
  try {
    const items: unknown = (JSON.parse(text.replace(/^﻿/, '')) as { markers?: unknown }).markers;
    return Array.isArray(items) && items.every(isMarker) ? items : [];
  } catch {
    return [];
  }
}

/**
 * Части ответа подряд. gap - пустых строк между предыдущей частью и этой (у первой - перед ней);
 * краевые пустые строки частей уходят в gap. Склейка: '\n' * gap (+1 у не первой) + text по всем частям
 * равна исходному тексту; хвост из пустых строк - пустая plain-часть в конце.
 */
export function splitAnswer(text: string, markers: readonly Marker[]): AnswerPart[] {
  const lines = text.split('\n');
  const parts: AnswerPart[] = [];
  let plain: string[] = [];
  let pending = 0;
  let inCode = false;
  const flush = (): void => {
    const lead = plain.findIndex((l) => l.trim() !== '');
    if (lead < 0) pending += plain.length;
    else {
      let end = plain.length;
      while (plain[end - 1]?.trim() === '') end--;
      parts.push({ kind: 'plain', gap: pending + lead, text: plain.slice(lead, end).join('\n') });
      pending = plain.length - end;
    }
    plain = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? '';
    if (raw.trim().startsWith('```')) {
      inCode = !inCode;
      plain.push(raw);
      continue;
    }
    const marker = inCode ? undefined : markers.find((m) => raw.startsWith(m.start));
    if (!marker) {
      plain.push(raw);
      continue;
    }
    flush();
    const body = [raw];
    if (marker.block === 'list') {
      while (BULLET.test((lines[i + 1] ?? '').trim())) body.push(lines[++i] ?? '');
    }
    parts.push({ kind: 'marker', gap: pending, key: marker.key, text: body.join('\n') });
    pending = 0;
  }
  flush();
  if (pending > 0 || parts.length === 0) parts.push({ kind: 'plain', gap: Math.max(pending - 1, 0), text: '' });
  return parts;
}
