import { SocketAddress } from "node:net";

import { UiError } from "./project.mjs";

export const IPV4_LOOPBACK = new SocketAddress({ family: "ipv4" }).address;

export const firstLine = (err) => String(err?.message ?? err).split("\n")[0].trim();

export function isHttpUrl(url) {
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

export async function launchBrowser(pw) {
  try {
    return await pw.chromium.launch();
  } catch (err) {
    throw new UiError(
      `Браузер не запустился (браузеры не качать; проверь install.py --apply). Причина: ${firstLine(err)}`,
      1,
    );
  }
}

export const MASK_COLOR = "#FF00FF";

/** project.verify.mask -> string[]. Пустой или нет — UiError 2. */
export function maskSelectors(project) {
  const selectors = project.verify?.mask;
  if (!Array.isArray(selectors) || selectors.length === 0) {
    throw new UiError("--mask: в project.json нет verify.mask — селекторов областей с данными", 2);
  }
  return selectors;
}

/** Опции page.screenshot для маски; для [] — {} (снимок прежний). */
export function maskOptions(page, selectors) {
  if (selectors.length === 0) return {};
  return { mask: selectors.map((s) => page.locator(s)), maskColor: MASK_COLOR };
}

/** Разбирает флаги по порядку, а проверку их смысла оставляет команде. */
export function parseArgs(argv, {
  values = {}, switches = {}, onUnknown, positional = onUnknown,
  missing, equals = true, allowEmpty = false,
}) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (Object.hasOwn(switches, arg)) {
      switches[arg]();
      continue;
    }
    const split = equals ? arg.indexOf("=") : -1;
    const flag = split < 0 ? arg : arg.slice(0, split);
    if (Object.hasOwn(values, flag)) {
      const value = split < 0 ? argv[++i] : arg.slice(split + 1);
      if (value === undefined || (!allowEmpty && value === "")) throw missing(flag);
      values[flag](value);
    } else {
      (arg.startsWith("-") ? onUnknown : positional)(arg);
    }
  }
}

export const unknownFlag = (fail) => (arg) => { throw fail(`Неизвестный флаг «${arg}».`); };
export const extraArg = (fail) => (arg) => { throw fail(`Лишний аргумент «${arg}».`); };
