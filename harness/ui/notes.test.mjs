import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { isExempt, parseNoteLine, readNoteLines } from "./notes.mjs";

test("пометка с областью даёт id, индексы путей и причину", () => {
  const n = parseNoteLine("> Без сценария в paths[3], paths[7]: R-005, R-008 — нет ветви");
  assert.deepEqual(n, { ids: ["R-005", "R-008"], paths: [3, 7], reason: "нет ветви" });
});

test("пометка без области глобальная", () => {
  assert.deepEqual(parseNoteLine("> Без сценария: R-006 — спор"), { ids: ["R-006"], paths: null, reason: "спор" });
  assert.equal(parseNoteLine("> Без сценария в paths[]: R-006 — x"), null);
});

test("правило освобождено глобальной пометкой или когда все пути сценария в области", () => {
  const notes = readNoteLines("> Без сценария: R-001 — a\n> Без сценария в paths[3], paths[7]: R-005 — b\n");
  assert.equal(isExempt(notes, "R-001", [1, 2]), true);
  assert.equal(isExempt(notes, "R-005", [3, 7]), true);
  assert.equal(isExempt(notes, "R-005", [3, 4]), false);
  assert.equal(isExempt(notes, "R-009", [3]), false);
});

test("карта my-app: R-005 освобождён там, где нет ветви «На доработку», и не освобождён там, где она есть", () => {
  const notes = readNoteLines(fs.readFileSync(new URL("./fixtures/product-map.md", import.meta.url), "utf8"));
  assert.equal(isExempt(notes, "R-005", [0]), true);
  assert.equal(isExempt(notes, "R-005", [1]), false);
  assert.equal(isExempt(notes, "R-008", [1]), false);
  assert.equal(isExempt(notes, "R-054", [88]), false);
});
