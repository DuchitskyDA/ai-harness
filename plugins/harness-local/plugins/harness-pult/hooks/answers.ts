import type { On, RenderNode } from './renderer.d.ts';
import { parseMarkers, splitAnswer } from './answer-blocks.ts';
import type { AnswerPart, Marker } from './answer-blocks.ts';

// Плашки «Ждёт тебя», «Риск», «Решил за тебя»: меняется только отрисовка строки в окне,
// текст, который читала модель, остаётся прежним. Правило разбора - answer_markers.json.
let cached: Marker[] | undefined;

async function loadMarkers($: { fs: { read: (p: string) => Promise<unknown> }; plugin: { root: string } }): Promise<Marker[]> {
  if (cached) return cached;
  try {
    const raw = await $.fs.read(`${$.plugin.root}/hooks/answer_markers.json`);
    cached = parseMarkers(typeof raw === 'string' ? raw : '');
  } catch {
    cached = [];
  }
  return cached;
}

export function registerAnswers(on: On): void {
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    if (e.props.isSummary) return next(e);
    const markers = await loadMarkers($);
    const parts = splitAnswer(e.props.text, markers);
    if (!parts.some((p) => p.kind === 'marker')) return next(e);
    const { Box, Text, Markdown } = $.ui.resolve(e);
    const starts = new Map(markers.map((m) => [m.key, m.start]));

    // Текст блока без метки: остаток первой строки и следующие строки.
    const body = (text: string, start: string): string => text.slice(start.length).trim();
    const label = (start: string): string => start.replace(/\*\*/g, '').replace(/:$/, '');

    // Рамка только слева в типах Box не объявлена: чёрта - символ у начала каждой строки.
    const bar = (content: RenderNode | null | undefined): RenderNode | null | undefined =>
      h(Box, { flexDirection: 'row' }, h(Text, { color: 'warning' }, '▎ '), content);

    const draw = (p: AnswerPart): RenderNode | null | undefined => {
      const start = starts.get(p.kind === 'marker' ? p.key : '') ?? '';
      if (p.kind === 'plain') return p.text.trim() === '' ? null : h(Markdown, { text: p.text });
      if (p.key === 'wait') {
        const rest = body(p.text, start);
        return h(
          Box,
          { flexDirection: 'column', borderStyle: 'round', borderColor: 'error', paddingX: 1 },
          h(Text, { bold: true, color: 'error' }, label(start)),
          rest === '' ? null : h(Markdown, { text: rest }),
        );
      }
      if (p.key === 'risk') {
        const [first = '', ...more] = p.text.split('\n');
        const head = h(Text, {}, h(Text, { bold: true, color: 'warning' }, `${label(start)}:`), first.slice(start.length));
        return h(Box, { flexDirection: 'column' }, bar(head), ...more.map((line) => bar(h(Text, {}, line))));
      }
      if (p.key === 'decided') {
        return h(Text, {}, h(Text, { bold: true, color: 'suggestion' }, `${label(start)}:`), ` ${body(p.text, start)}`);
      }
      return h(Markdown, { text: p.text });
    };

    const column = parts.map((p, i) => {
      const node = draw(p);
      return node != null && i > 0 && p.gap > 0 ? h(Box, { marginTop: 1 }, node) : node;
    });

    return Box({ flexDirection: 'column', children: column });
  });
}
