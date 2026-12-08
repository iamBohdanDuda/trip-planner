import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import type { Processor } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import { getRequestUser } from '@mastra/core/utils';
import { writeAuditEvent } from './audit-logger';

const MARKDOWN_LINK_RE = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
const BARE_URL_RE = /https?:\/\/[^\s)>\]]+/g;
const SECRET_LEAK_RE =
  /(?:TURSO_AUTH_TOKEN|GROQ_API_KEY|DUFFEL_|LITEAPI_|MASTRA_JWT_SECRET|sk-[A-Za-z0-9]{20,})/;

const splitTrailingPunctuation = (rawUrl: string): { url: string; trailing: string } => {
  const match = rawUrl.match(/([.,;:!?]+)$/);
  if (!match) return { url: rawUrl, trailing: '' };
  const trailing = match[1]!;
  return { url: rawUrl.slice(0, -trailing.length), trailing };
};

/**
 * Strips any Markdown link not present in the run-scoped verified URL registry,
 * and aborts the run if the model output looks like it leaked a secret.
 */
export class LinkGroundingOutputProcessor implements Processor<'link-grounding-output-guard'> {
  readonly id = 'link-grounding-output-guard';
  readonly name = 'Verified Link Grounding & Secret Leak Guard';

  constructor(private readonly getAllowedUrls: () => Set<string>) {}

  async processOutputResult({
    messages,
    abort,
    requestContext,
  }: {
    messages: MastraDBMessage[];
    abort: (reason?: string) => never;
    requestContext?: RequestContext;
  }): Promise<MastraDBMessage[]> {
    const allowed = this.getAllowedUrls();
    let stripped = 0;

    const processed = messages.map((message) => ({
      ...message,
      content: {
        ...message.content,
        parts: message.content.parts.map((part) => {
          if (part.type !== 'text') return part;

          if (SECRET_LEAK_RE.test(part.text)) {
            abort('Blocked potential secret/token exposure in model output.');
          }

          const afterMarkdown = part.text.replace(
            MARKDOWN_LINK_RE,
            (full: string, label: string, url: string) => {
              if (allowed.has(url)) return full;
              stripped += 1;
              return `${label} [unverified link removed]`;
            },
          );

          const text = afterMarkdown.replace(BARE_URL_RE, (raw: string) => {
            const { url, trailing } = splitTrailingPunctuation(raw);
            if (allowed.has(url)) return raw;
            stripped += 1;
            return `[unverified link removed]${trailing}`;
          });

          return { ...part, text };
        }),
      },
    }));

    const user = getRequestUser(requestContext);
    if (stripped > 0 && user?.id) {
      try {
        await writeAuditEvent({
          userId: user.id,
          eventType: 'UNGROUNDED_LINK_STRIPPED',
          severity: 'warn',
          details: { stripped },
        });
      } catch {
        // Output scrubbing must still succeed when the audit sink is unavailable.
      }
    }

    return processed;
  }
}
