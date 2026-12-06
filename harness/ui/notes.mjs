// notes — разбор пометок карты «> Без сценария[ в paths[i], paths[j]]: R-…, R-… — <причина>» (harness-9w7o.15).
// Пометка без «в paths[…]» глобальная: правило не утверждается ни в одном пути. С областью — только в перечисленных путях.

export const NOTE_HEAD = "> Без сценария";
export const NOTE_RE = /^> Без сценария(?: в (paths\[\d+\](?:, paths\[\d+\])*))?: (R-\d{3,}(?:, R-\d{3,})*) — (\S.*)$/;
export const NOTE_FORMAT = "«> Без сценария[ в paths[<i>], …]:» — R-id через «, », затем « — <причина>»";

/** Строка пометки -> { ids, paths: number[] | null, reason }; не по формату -> null. */
export function parseNoteLine(line) {
  const m = NOTE_RE.exec(line.trim());
  if (!m) return null;
  return { ids: m[2].split(", "), paths: m[1] ? [...m[1].matchAll(/\d+/g)].map((x) => Number(x[0])) : null, reason: m[3] };
}

/** Пометки текста карты, не по формату пропущены: [{ line, ids, paths, reason }]. */
export function readNoteLines(mapText) {
  return mapText.split(/\r?\n/).flatMap((raw, i) => {
    const n = parseNoteLine(raw);
    return n ? [{ line: i + 1, ...n }] : [];
  });
}

/** Правило освобождено от утверждения в сценарии с путями indices: пометка глобальная или все пути в её области. */
export function isExempt(notes, ruleId, indices) {
  return notes.some((n) => n.ids.includes(ruleId) && (n.paths === null || indices.every((i) => n.paths.includes(i))));
}
