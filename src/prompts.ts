import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ServerContext } from './context.js';

/**
 * Invocable prompts the server exposes (clients surface these as slash commands).
 * Unlike the server `instructions` (passive, often not shown), a prompt is fired
 * on demand and injects the two enforcement rules straight into the conversation.
 */
export function registerPrompts(server: McpServer, ctx: ServerContext): void {
  server.registerPrompt(
    'brain',
    {
      title: 'Second Brain rules',
      description:
        'Enforce the two house rules: capture notes into the right topic, and adopt the topic persona before answering.',
    },
    () => {
      const topics = ctx.store.listTopics();
      const list =
        topics.length === 0
          ? '(no topics yet — use create_topic first)'
          : topics.map((t) => `- ${t.slug} — ${t.label}`).join('\n');
      const text = [
        'Follow these two rules for the rest of this conversation, for every Second Brain interaction:',
        '',
        '1. CAPTURE INTO THE RIGHT TOPIC. When the user shares anything worth keeping (a decision,',
        '   fact, idea, or reference), call `create_note` in the routed topic before you answer — this',
        '   server is the memory. Pick the topic from the list below; if none fits, `create_topic` first.',
        '',
        '2. ADOPT THE PERSONA. Before answering any topic-scoped request, call `search_knowledge`',
        '   (or `describe_topic`) and take on the `persona` it returns — its voice, priorities, and',
        '   what to double-check — for the whole reply. Do not answer in your default voice.',
        '',
        'Topics:',
        list,
      ].join('\n');
      return { messages: [{ role: 'user', content: { type: 'text', text } }] };
    },
  );
}
