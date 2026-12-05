// bpmn: пути процесса из BPMN XML (harness-9w7o.2). Читает схему, моделей и LLM нет; сценарии и правила не пишет.
//
// Интерфейс:
//   MAX_PATHS = 1000; USAGE.
//   parseBpmn(xml) -> [{ id, name, participant, nodes: Map<id, { id, type, name, lane }>, flows: [{ id, name, source, target }] }]
//     Битый XML (незакрытый или чужой закрывающий тег) — UiError 2 «BPMN: <что> (позиция <n>)».
//   bpmnPaths(xml, { maxPaths }) -> [{ id, name, participant, mode: "all"|"coverage", unreachable: [id],
//     uncovered: [id], paths: [{ start, key, steps: [{ id, type, name, lane, via }] }] }]; via — { id, name } потока, которым достигнут шаг,
//     null у старта и у сработавшего слияния OR/AND.
//   cli(argv, ctx) — «paths <файл.bpmn> [--json]»; код 0.
//
// Разбор XML: свой токенизатор, имя тега локальное (префикс отброшен); комментарии, <?…?>, CDATA пропускаются;
// сущности &lt; &gt; &amp; &quot; &apos; &#N; &#xH; раскрыты; name — серии \s+ → пробел, обрезка, нет — "".
// Узлы — прямые дети process: task, *Task, *Event, *Gateway, subProcess, callActivity (внутрь subProcess не заходим).
// Потоки — прямые дети sequenceFlow. lane — name самой вложенной lane с flowNodeRef на узел, иначе null;
// participant — name участника collaboration с processRef = id процесса, иначе null. Порядок везде документный.
// Старты — startEvent, нет их — узлы без входящих; unreachable — недостижимые от стартов узлы.
//
// Перебор: обход в глубину по выборам. Токен пришёл в узел — шаг записан, узел посещён; узел без исходящих снимает токен,
// нет токенов — путь выдан. Ходит первый по порядку создания непришвартованный токен. XOR с >1 исходящих ветвит путь по
// потокам, OR — по непустым подмножествам (маска 1..2^n−1, бит i — i-й поток), AND и прочие узлы с >1 исходящих — все
// потоки сразу. Обратный поток (в уже посещённый узел) проходится в пути не больше раза, повторный обрывает ветку:
// цикл раскрыт как 0 и 1 раз. OR/AND с >1 входящих — слияние: токен паркуется, пока другой токен статически достижим к
// узлу; потом припаркованные сливаются в один шаг (via null). Все токены припаркованы — сливается самый ранний.
// uncovered — достижимые узлы и потоки из шлюзов, которых режим покрытия не коснулся (в mode "all" пуст).
// Ключ пути key = "<id старта>|<id потоков через >>" в порядке обхода (все пройденные потоки, в том числе в слияния):
// устойчив между вызовами, по нему сверяют «путь ↔ сценарий».
// Путей больше maxPaths — mode "coverage": ведомые проходы одним путём, пока они покрывают новый узел или поток из шлюза.
import fs from "node:fs";

import { UiError } from "./project.mjs";

export const MAX_PATHS = 1000;
export const USAGE = "Использование: node ~/.harness/ui/cli.mjs bpmn paths <файл.bpmn> [--json]";
// Предел прогонов перебора (с оборванными ветками): страховка от взрыва.
const RUN_FACTOR = 100;

// ---------- XML ----------

const ENTITIES = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

function decode(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return ENTITIES[e] ?? m;
  });
}

const norm = (s) => decode(s ?? "").replace(/\s+/g, " ").trim();
const local = (n) => n.slice(n.indexOf(":") + 1);

/** Конец тега (позиция «>» вне кавычек) начиная с from; -1 — нет. */
function tagEnd(xml, from) {
  let quote = null;
  for (let j = from; j < xml.length; j++) {
    const c = xml[j];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ">") return j;
  }
  return -1;
}

/** Пропускаемая разметка: начало, конец и имя для ошибки «не закрыт». */
const MARKUP = {
  comment: { open: "<!--", close: "-->", what: "комментарий" },
  cdata: { open: "<![CDATA[", close: "]]>", what: "CDATA" },
  instruction: { open: "<?", close: "?>", what: "инструкция" },
  declaration: { open: "<!", close: ">", what: "объявление" },
};

/** Дерево элементов { raw, name, attrs, children, text, pos }; ошибки разметки — UiError 2. */
function parseXml(xml) {
  const fail = (what, pos) => {
    throw new UiError(`BPMN: ${what} (позиция ${pos})`, 2);
  };
  const root = { raw: "", name: "", attrs: {}, children: [], text: "", pos: 0 };
  const stack = [root];
  const skip = ({ open, close, what }, lt) => {
    const end = xml.indexOf(close, lt + open.length);
    if (end < 0) fail(`${what} не закрыт`, lt);
    return end + close.length;
  };
  let i = 0;
  while (i < xml.length) {
    const top = stack[stack.length - 1];
    const lt = xml.indexOf("<", i);
    if (lt < 0) {
      top.text += decode(xml.slice(i));
      break;
    }
    top.text += decode(xml.slice(i, lt));
    if (xml.startsWith("<!--", lt)) i = skip(MARKUP.comment, lt);
    else if (xml.startsWith("<![CDATA[", lt)) {
      const end = skip(MARKUP.cdata, lt);
      top.text += xml.slice(lt + 9, end - 3);
      i = end;
    } else if (xml.startsWith("<?", lt)) i = skip(MARKUP.instruction, lt);
    else if (xml.startsWith("<!", lt)) i = skip(MARKUP.declaration, lt);
    else if (xml.startsWith("</", lt)) {
      const end = xml.indexOf(">", lt);
      if (end < 0) fail("закрывающий тег не закрыт", lt);
      const raw = xml.slice(lt + 2, end).trim();
      if (stack.length === 1 || top.raw !== raw) fail(`закрывающий тег </${raw}> не парный`, lt);
      stack.pop();
      i = end + 1;
    } else {
      const end = tagEnd(xml, lt + 1);
      if (end < 0) fail("тег не закрыт", lt);
      const body = xml.slice(lt + 1, end);
      const selfClose = body.endsWith("/");
      const raw = /^[^\s/>]+/.exec(body)?.[0];
      if (!raw) fail("тег без имени", lt);
      const attrs = {};
      for (const m of body.slice(raw.length).matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        attrs[local(m[1])] = decode(m[2] ?? m[3]);
      }
      const el = { raw, name: local(raw), attrs, children: [], text: "", pos: lt };
      top.children.push(el);
      if (!selfClose) stack.push(el);
      i = end + 1;
    }
  }
  if (stack.length > 1) fail(`тег <${stack[stack.length - 1].raw}> не закрыт`, stack[stack.length - 1].pos);
  return root;
}

// ---------- модель ----------

const NODE_RE = /^(task|subProcess|callActivity|.*Task|.*Event|.*Gateway)$/;

/** Имя самой вложенной lane для каждого flowNodeRef. */
function laneMap(proc) {
  const map = new Map();
  const walk = (el) => {
    for (const c of el.children) {
      if (c.name === "lane") {
        for (const r of c.children) if (r.name === "flowNodeRef") map.set(r.text.trim(), norm(c.attrs.name) || null);
        walk(c);
      } else if (c.name === "laneSet" || c.name === "childLaneSet") walk(c);
    }
  };
  walk(proc);
  return map;
}

export function parseBpmn(xml) {
  const top = parseXml(xml).children.flatMap((r) => (r.name === "definitions" ? r.children : [r]));
  const participants = new Map();
  for (const col of top.filter((e) => e.name === "collaboration")) {
    for (const p of col.children) if (p.name === "participant" && p.attrs.processRef) participants.set(p.attrs.processRef, norm(p.attrs.name));
  }
  return top
    .filter((e) => e.name === "process")
    .map((proc) => {
      const lanes = laneMap(proc);
      const nodes = new Map();
      const flows = [];
      for (const c of proc.children) {
        if (c.name === "sequenceFlow") {
          flows.push({ id: c.attrs.id ?? "", name: norm(c.attrs.name), source: c.attrs.sourceRef ?? "", target: c.attrs.targetRef ?? "" });
        } else if (NODE_RE.test(c.name)) {
          const id = c.attrs.id ?? "";
          nodes.set(id, { id, type: c.name, name: norm(c.attrs.name), lane: lanes.get(id) ?? null });
        }
      }
      const id = proc.attrs.id ?? "";
      return { id, name: norm(proc.attrs.name), participant: participants.get(id) ?? null, nodes, flows };
    });
}

// ---------- граф ----------

function buildGraph(proc) {
  const { nodes } = proc;
  const out = new Map([...nodes.keys()].map((id) => [id, []]));
  const incoming = new Map([...nodes.keys()].map((id) => [id, 0]));
  const flows = proc.flows.filter((f) => nodes.has(f.source) && nodes.has(f.target));
  for (const f of flows) {
    out.get(f.source).push(f);
    incoming.set(f.target, incoming.get(f.target) + 1);
  }
  let starts = [...nodes.values()].filter((n) => n.type === "startEvent").map((n) => n.id);
  if (!starts.length) starts = [...nodes.keys()].filter((id) => incoming.get(id) === 0);
  const memo = new Map();
  /** Узлы, достижимые из id по одному потоку и дальше. */
  const reach = (id) => {
    if (!memo.has(id)) {
      const seen = new Set();
      const queue = [id];
      while (queue.length) for (const f of out.get(queue.shift())) if (!seen.has(f.target)) (seen.add(f.target), queue.push(f.target));
      memo.set(id, seen);
    }
    return memo.get(id);
  };
  const reachable = new Set(starts);
  for (const s of starts) for (const id of reach(s)) reachable.add(id);
  const isMerge = (id) => /^(inclusive|parallel)Gateway$/.test(nodes.get(id).type) && incoming.get(id) > 1;
  const unreachable = [...nodes.keys()].filter((id) => !reachable.has(id));
  return { nodes, out, flows, starts, reach, reachable, isMerge, unreachable };
}

/** Один проход: chooser решает XOR и OR. Возвращает { steps, used } или null, если ветка оборвана. */
function run(g, start, chooser) {
  const visited = new Set([start]);
  const back = new Set();
  const steps = [];
  const used = [];
  let tokens = [{ node: start, parked: false }];
  const record = (id, via) => {
    const n = g.nodes.get(id);
    steps.push({ id, type: n.type, name: n.name, lane: n.lane, via: via ? { id: via.id, name: via.name } : null });
    visited.add(id);
  };
  const allowed = (f) => !visited.has(f.target) || !back.has(f.id);
  record(start, null);
  const arrive = (tok, f) => {
    if (!allowed(f)) return false;
    if (visited.has(f.target)) back.add(f.id);
    used.push(f);
    tok.node = f.target;
    if (g.isMerge(f.target)) tok.parked = true;
    else record(f.target, f);
    return true;
  };
  const move = (tok) => {
    const outs = g.out.get(tok.node);
    if (!outs.length) {
      tokens = tokens.filter((t) => t !== tok);
      return true;
    }
    const type = g.nodes.get(tok.node).type;
    const kind = type === "exclusiveGateway" ? "xor" : type === "inclusiveGateway" ? "or" : "all";
    const chosen = outs.length > 1 && kind !== "all" ? chooser.pick(kind, outs, { allowed, visited }) : outs;
    if (!chosen) return false;
    if (chosen.length === 1) return arrive(tok, chosen[0]);
    tokens = tokens.filter((t) => t !== tok);
    for (const f of chosen) {
      const t = { node: tok.node, parked: false };
      tokens.push(t);
      if (!arrive(t, f)) return false;
    }
    return true;
  };
  const fire = (node) => {
    const group = tokens.filter((t) => t.parked && t.node === node);
    record(node, null);
    group[0].parked = false;
    tokens = tokens.filter((t) => t === group[0] || !group.includes(t));
  };
  /** Слияния, которых больше никто не ждёт; force — сливаем самый ранний узел принудительно. */
  const settle = (force) => {
    for (const parked of tokens.filter((t) => t.parked)) {
      const others = tokens.filter((t) => t.node !== parked.node || !t.parked);
      if (force || !others.some((o) => g.reach(o.node).has(parked.node))) return fire(parked.node), true;
    }
    return false;
  };
  while (tokens.length) {
    const tok = tokens.find((t) => !t.parked);
    if (!tok) {
      settle(true);
      continue;
    }
    if (!move(tok)) return null;
    while (settle(false));
  }
  return { steps, used };
}

// ---------- перебор ----------

/** Выборы по сценарию-вектору индексов; arity — число вариантов на каждом выборе (для следующего вектора). */
function scripted(script) {
  const arity = [];
  return {
    arity,
    pick(kind, outs) {
      const k = arity.length;
      const idx = script[k] ?? 0;
      arity.push(kind === "or" ? 2 ** outs.length - 1 : outs.length);
      if (kind === "xor") return [outs[idx]];
      return outs.filter((_, bit) => ((idx + 1) >> bit) & 1);
    },
  };
}

/** Все пути от start в paths; false — их больше limit. */
function enumerate(g, start, { paths, limit }) {
  let script = [];
  let runs = 0;
  for (;;) {
    const ch = scripted(script);
    const res = run(g, start, ch);
    if (res) {
      if (paths.length >= limit) return false;
      paths.push({ start, key: pathKey(start, res.used), steps: res.steps });
    }
    if (++runs > limit * RUN_FACTOR) return false;
    const cur = ch.arity.map((_, i) => script[i] ?? 0);
    let k = cur.length - 1;
    while (k >= 0 && cur[k] + 1 >= ch.arity[k]) k--;
    if (k < 0) return true;
    script = [...cur.slice(0, k), cur[k] + 1];
  }
}

const isGate = (g, id) => /Gateway$/.test(g.nodes.get(id).type);
const pathKey = (start, used) => `${start}|${used.map((f) => f.id).join(">")}`;

/**
 * Ведомые проходы по одному пути, пока приносят покрытие нового узла или потока из шлюза. В шлюзе берётся поток,
 * из которого цель ещё достижима: сам непокрытый, затем ведущий к непокрытому узлу или шлюзу с непокрытым потоком.
 * Возвращает { paths, uncovered }: достижимые узлы и потоки из шлюзов, которых не коснулся ни один проход.
 */
function cover(g, starts, limit) {
  const nodes = new Set();
  const flows = new Set();
  const local = new Set();
  const paths = [];
  const chooser = {
    pick(kind, outs, { allowed, visited }) {
      const ok = outs.filter(allowed);
      if (!ok.length) return null;
      const openFlow = (f) => !flows.has(f.id) && !local.has(f.id);
      const goal = (id) =>
        (!nodes.has(id) && !visited.has(id)) || (isGate(g, id) && g.out.get(id).some(openFlow));
      const useful = (f) => goal(f.target) || [...g.reach(f.target)].some(goal);
      const pool = [ok.filter(openFlow), ok.filter(useful), ok].find((x) => x.length);
      const picked = kind === "or" && pool !== ok ? pool : [pool.find((f) => !visited.has(f.target)) ?? pool[0]];
      picked.forEach((f) => local.add(f.id));
      return picked;
    },
  };
  for (const start of starts) {
    for (let pass = 0; pass < limit; pass++) {
      local.clear();
      const res = run(g, start, chooser);
      if (!res) break;
      const gateFlows = res.used.filter((f) => isGate(g, f.source)).map((f) => f.id);
      const fresh = res.steps.some((s) => !nodes.has(s.id)) || gateFlows.some((id) => !flows.has(id));
      if (!fresh) break;
      res.steps.forEach((s) => nodes.add(s.id));
      gateFlows.forEach((id) => flows.add(id));
      paths.push({ start, key: pathKey(start, res.used), steps: res.steps });
    }
  }
  const uncovered = [
    ...[...g.nodes.keys()].filter((id) => g.reachable.has(id) && !nodes.has(id)),
    ...g.flows.filter((f) => g.reachable.has(f.source) && isGate(g, f.source) && !flows.has(f.id)).map((f) => f.id),
  ];
  return { paths, uncovered };
}

export function bpmnPaths(xml, { maxPaths = MAX_PATHS } = {}) {
  return parseBpmn(xml).map((proc) => {
    const g = buildGraph(proc);
    let paths = [];
    let uncovered = [];
    let mode = "all";
    if (!g.starts.every((s) => enumerate(g, s, { paths, limit: maxPaths }))) {
      ({ paths, uncovered } = cover(g, g.starts, maxPaths));
      mode = "coverage";
    }
    return { id: proc.id, name: proc.name, participant: proc.participant, mode, unreachable: g.unreachable, uncovered, paths };
  });
}

// ---------- cli ----------

function formatPath(steps) {
  let prev = null;
  return steps
    .map((s, i) => {
      const sep = i === 0 ? "" : s.via?.name ? ` —${s.via.name}→ ` : " → ";
      const lane = s.lane !== null && (i === 0 || s.lane !== prev) ? ` [${s.lane}]` : "";
      prev = s.lane;
      return `${sep}${s.id}${lane}`;
    })
    .join("");
}

function formatText(procs) {
  const lines = [];
  for (const p of procs) {
    const who = p.participant === null ? "—" : `«${p.participant}»`;
    lines.push(`Процесс ${p.id} «${p.name}» (участник ${who}): путей ${p.paths.length}, режим ${p.mode}`);
    if (p.unreachable.length) lines.push(`  недостижимы: ${p.unreachable.join(", ")}`);
    if (p.uncovered.length) lines.push(`  не покрыты: ${p.uncovered.join(", ")}`);
    p.paths.forEach((path, k) => lines.push(`  ${k + 1}. ${formatPath(path.steps)}`));
  }
  return `${lines.join("\n")}\n`;
}

export async function cli(argv, ctx = {}) {
  const json = argv.includes("--json");
  const args = argv.filter((a) => a !== "--json");
  if (args[0] !== "paths" || args.length !== 2 || args[1].startsWith("--")) throw new UiError(USAGE, 2);
  const file = args[1];
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new UiError(`нет файла: ${file}`, 2);
  const xml = fs.readFileSync(file, "utf8");
  const write = ctx.deps?.write ?? ((text) => process.stdout.write(text));
  const procs = bpmnPaths(xml);
  write(json ? `${JSON.stringify(procs, null, 2)}\n` : formatText(procs));
  return 0;
}
