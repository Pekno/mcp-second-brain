import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ServerContext } from './context.js';
import { collectAgenda, formatDigest, localYMD, DIGEST_HORIZON_DAYS } from './agenda.js';
import { scanForSecrets } from './security.js';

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

  // The daily-briefing business logic is versioned HERE, server-side, so any runtime (a Claude
  // cloud routine, a local CLI cron, ChatGPT) fires this prompt and produces the same digest.
  server.registerPrompt(
    'daily_briefing',
    {
      title: 'Daily briefing',
      description:
        'Generate the enriched daily digest: agenda items across all sources, cross-referenced ' +
        'with the content of their source notes.',
    },
    async () => {
      const today = localYMD(ctx.now());
      // High-sensitivity items stay IN: this prompt is consumed by the local agent, not an
      // external sink — same trust level as get_agenda.
      const { items, warnings } = await collectAgenda(ctx, today, DIGEST_HORIZON_DAYS);
      const digest = scanForSecrets(formatDigest(items)).clean;
      const text = [
        `Daily briefing for ${today}. Raw agenda extracted from the sources (each item cites its origin):`,
        '',
        digest || `(no deadlines or reminders in the next ${DIGEST_HORIZON_DAYS} days)`,
        ...(warnings.length > 0 ? ['', `Degraded sources: ${warnings.join('; ')}`] : []),
        '',
        'Produce the briefing:',
        '1. For each item, read its source note (`get_note`) and pull related context (`get_related`)',
        '   where useful — say where things stand and the concrete next step, from the note content.',
        '2. Lead with overdue and today, then the week ahead.',
        '3. Keep it short and factual, in French.',
      ].join('\n');
      return { messages: [{ role: 'user', content: { type: 'text', text } }] };
    },
  );
}
