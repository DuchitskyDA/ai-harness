// The Claude Code host supplies the render event, components and h at runtime.
// Describe the part of that boundary used by this plugin.

export type RenderNode = object;
type RenderValue = RenderNode | string | null | undefined;
type RenderProps = Record<string, unknown>;

interface AssistantMessage {
  props: { text: string; isSummary?: boolean };
}

interface RenderContext {
  fs: { read(path: string): Promise<unknown> };
  plugin: { root: string };
  ui: {
    resolve(event: AssistantMessage): {
      Box(props: RenderProps): RenderValue;
      Text: unknown;
      Markdown: unknown;
    };
  };
}

export type On = (
  event: 'ui.render',
  filter: { component: 'AssistantMessage' },
  handler: (
    context: RenderContext,
    event: AssistantMessage,
    next: (event: AssistantMessage) => unknown,
  ) => Promise<unknown>,
) => void;

export type Register = (on: On) => void;

declare global {
  function h(component: unknown, props: RenderProps, ...children: RenderValue[]): RenderNode;
}
