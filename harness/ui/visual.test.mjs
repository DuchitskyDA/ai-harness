// Тесты visual.mjs (harness-9w7o.3): PNG строятся в памяти, fs — только os.tmpdir в сценариях run.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

import { UiError } from "./project.mjs";
import { crc32, decodePng, diffImages, encodePng, parseArgs, run } from "./visual.mjs";

const image = (width, height, rgba = [255, 255, 255, 255]) => {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set(rgba, i * 4);
  return { width, height, data };
};

const fillRect = (img, { x: x0, y: y0, w, h }, rgba) => {
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) img.data.set(rgba, (y * img.width + x) * 4);
};

const pixel = (img, x, y) => [...img.data.slice((y * img.width + x) * 4, (y * img.width + x) * 4 + 4)];

const BLACK = [0, 0, 0, 255];
const blockAt = (x) => {
  const img = image(40, 30);
  fillRect(img, { x, y: 5, w: 10, h: 10 }, BLACK);
  return img;
};

// Независимый кодировщик PNG для теста: фильтры по спецификации, CRC нулевой (decodePng его не проверяет).
const chunk = (type, body) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, "ascii");
  return Buffer.concat([head, body, Buffer.alloc(4)]);
};
const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const ihdr = ({ w, h, depth, type, interlace = 0 }) => {
  const b = Buffer.alloc(13);
  b.writeUInt32BE(w, 0);
  b.writeUInt32BE(h, 4);
  b[8] = depth;
  b[9] = type;
  b[12] = interlace;
  return b;
};
const png = (header, raw) =>
  Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);

const paeth = (a, b, c) => {
  const p = a + b - c;
  const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};
/** rows: массивы байт (RGB) исходных строк; filters[y] — тип фильтра строки y. */
const filteredRaw = (rows, filters) => {
  const bpp = 3;
  const out = [];
  rows.forEach((row, y) => {
    const prev = y ? rows[y - 1] : new Array(row.length).fill(0);
    const line = row.map((v, i) => {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      const pred = [0, a, b, (a + b) >> 1, paeth(a, b, c)][filters[y]];
      return (v - pred) & 255;
    });
    out.push(filters[y], ...line);
  });
  return Buffer.from(out);
};

const stubProject = (uiLocal, presets) => ({
  name: "demo",
  uiLocal,
  shots: { presets: presets.map((name) => ({ name, width: 40, height: 30, theme: "light" })), states: [] },
});
const finalPath = (project, preset) => path.join(project.uiLocal, "shots", "f-final", `${preset}.png`);
const livePath = (project, preset) => path.join(project.uiLocal, "b-1", "live", `screen-${preset}.png`);
const writeShot = (file, img) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, encodePng(img));
};
const withTmp = (fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "visual-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

test("одинаковые PNG — ноль отличий", () => {
  const result = diffImages(blockAt(5), blockAt(5));
  assert.equal(result.changed, 0);
  assert.equal(result.ratio, 0);
  assert.equal(result.total, 1200);
});

test("сдвинутый блок — доля отличий и подсветка", () => {
  const result = diffImages(blockAt(5), blockAt(9));
  assert.equal(result.changed, 80);
  assert.equal(result.ratio, 80 / 1200);
  assert.deepEqual(pixel(result.image, 5, 5), [255, 0, 0, 255]);
  assert.deepEqual(pixel(result.image, 12, 8), [179, 179, 179, 255]);
  assert.deepEqual(pixel(result.image, 0, 0), [255, 255, 255, 255]);
});

test("порог: сдвиг совпал при 0.1, не совпал при 0.05 и по умолчанию", () =>
  withTmp((dir) => {
    const project = stubProject(dir, ["p"]);
    writeShot(finalPath(project, "p"), blockAt(5));
    writeShot(livePath(project, "p"), blockAt(9));
    const matched = (extra) => run(project, { feature: "f", task: "b-1", ...extra }).pairs[0].matched;
    assert.equal(matched({ threshold: 0.1 }), true);
    assert.equal(matched({ threshold: 0.05 }), false);
    assert.equal(matched({}), false);
  }));

test("разный размер: холст по максимуму, лишнее — отличие", () => {
  const result = diffImages(image(2, 2), image(3, 2));
  assert.equal(result.width, 3);
  assert.equal(result.height, 2);
  assert.equal(result.changed, 2);
});

test("допуск канала: сдвиг на 16 не отличие, на 17 — отличие", () => {
  assert.equal(diffImages(image(1, 1, [100, 100, 100, 255]), image(1, 1, [116, 100, 100, 255])).changed, 0);
  assert.equal(diffImages(image(1, 1, [100, 100, 100, 255]), image(1, 1, [100, 100, 117, 255])).changed, 1);
});

test("фильтры 1-4 раскрываются верно, encode/decode круговой, crc32 по эталону", () => {
  const rows = [
    [10, 20, 30, 200, 100, 50, 7, 8, 9, 250, 251, 252],
    [11, 22, 33, 190, 110, 60, 70, 80, 90, 1, 2, 3],
    [90, 80, 70, 60, 50, 40, 30, 20, 10, 0, 255, 128],
    [5, 5, 5, 6, 6, 6, 200, 7, 7, 8, 8, 8],
  ];
  const decoded = decodePng(png(ihdr({ w: 4, h: 4, depth: 8, type: 2 }), filteredRaw(rows, [1, 2, 3, 4])));
  const expected = rows.flatMap((row) => row.flatMap((v, i) => (i % 3 === 2 ? [row[i - 2], row[i - 1], v, 255] : [])));
  assert.deepEqual([...decoded.data], expected);

  const src = image(3, 2);
  fillRect(src, { x: 1, y: 0, w: 1, h: 2 }, [1, 2, 3, 128]);
  const back = decodePng(encodePng(src));
  assert.deepEqual([back.width, back.height, [...back.data]], [3, 2, [...src.data]]);
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
});

test("неподдерживаемый PNG и мусор — UiError 2", () => {
  const sixteen = png(ihdr({ w: 1, h: 1, depth: 16, type: 2 }), Buffer.alloc(7));
  assert.throws(() => decodePng(sixteen), (e) => e instanceof UiError && e.code === 2 && /не поддерживается/.test(e.message));
  assert.throws(() => decodePng(Buffer.from("мусор")), (e) => e instanceof UiError && e.code === 2 && /не PNG-файл/.test(e.message));
});

test("run: пары, diff-файл, страница, missing", () =>
  withTmp((dir) => {
    const project = stubProject(dir, ["p1", "p2", "p3"]);
    writeShot(finalPath(project, "p1"), blockAt(5));
    writeShot(finalPath(project, "p2"), blockAt(5));
    writeShot(finalPath(project, "p3"), blockAt(5));
    writeShot(livePath(project, "p1"), blockAt(5));
    writeShot(livePath(project, "p2"), blockAt(9));
    const result = run(project, { feature: "f", task: "b-1" });
    assert.deepEqual(result.pairs.map((p) => [p.preset, p.matched]), [["p1", true], ["p2", false]]);
    assert.equal(result.pairs[0].diff, null);
    assert.equal(decodePng(fs.readFileSync(result.pairs[1].diff)).width, 40);
    assert.deepEqual(result.missing, [livePath(project, "p3")]);
    const html = fs.readFileSync(result.page, "utf8");
    assert.match(html, /Совпало: 1/);
    assert.match(html, /Отличия: f · screen/);
    assert.equal(html.match(/data:image\/png;base64,/g).length, 3);
    assert.match(html, /нет снимка/);
    assert.doesNotMatch(html, /style="/);

    const loose = run(project, { feature: "f", task: "b-1", threshold: 0.1 });
    assert.equal(loose.pairs[1].diff, null);
    assert.equal(fs.existsSync(path.join(dir, "b-1", "visual", "screen-p2.png")), false);
  }));

test("parseArgs: ошибки вызова — UiError 2", () => {
  const bad = (argv) => assert.throws(() => parseArgs(argv), (e) => e instanceof UiError && e.code === 2);
  bad(["f"]);
  bad(["f", "--task", "b-1", "--threshold", "1"]);
  bad(["f", "--task", "b-1", "--threshold", "abc"]);
  bad(["f", "--task", "b-1", "--name", "A"]);
  assert.deepEqual(parseArgs(["f", "--task", "b-1"]), { feature: "f", task: "b-1", name: "screen", threshold: 0.001 });
});
