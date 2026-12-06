// Фикстура tests-run: красный тест проекта (harness-9w7o.6). Пишет снимок и trace так же, как verify-kit, и падает.
// verify-kit не импортирует: файл копируется во временный каталог проекта.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

const NAME = "Карточка позиции › Открытие карточки из каталога [R-002]";

test(NAME, () => {
  const slug = `t${createHash("sha1").update(NAME).digest("hex").slice(0, 12)}`;
  const dir = path.join(process.env.HARNESS_VERIFY_DIR, "verify");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${slug}.png`), "x");
  fs.writeFileSync(path.join(dir, `${slug}.zip`), "x");
  throw new Error("ожидалась цена");
});
