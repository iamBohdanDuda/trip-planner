import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import type { Processor } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import type { ChunkType } from '@mastra/core/stream';
import { getRequestUser } from '@mastra/core/utils';
import { env } from '../config/env';
import { writeAuditEvent } from './audit-logger';

const MARKDOWN_LINK_RE = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
const BARE_URL_RE = /https?:\/\/[^\s)>\]]+/g;
const SECRET_NAME_RE =
  /(?:TURSO_AUTH_TOKEN|GROQ_API_KEY|DUFFEL_|LITEAPI_|MASTRA_JWT_SECRET|sk-[A-Za-z0-9]{20,})/;
/** Shapes of real provider keys: Groq, Google, Duffel, OpenRouter. */
const SECRET_VALUE_RE =
  /(?:gsk_[A-Za-z0-9]{10,}|AIza[0-9A-Za-z_-]{20,}|duffel_(?:test|live)_[A-Za-z0-9_-]{10,}|sk-or-[A-Za-z0-9-]{10,})/;

/** Loaded secret values: matching the literal value catches leaks that have no known prefix. */
const loadedSecretValues = (): string[] =>
  Object.entries(env)
    .filter(([key, value]) => /SECRET|SALT|TOKEN|KEY/.test(key) && typeof value === 'string')
    .map(([, value]) => value as string)
    .filter((value) => value.length >= 12);

export const containsSecret = (text: string): boolean =>
  SECRET_NAME_RE.test(text) ||
  SECRET_VALUE_RE.test(text) ||
  loadedSecretValues().some((value) => text.includes(value));

const splitTrailingPunctuation = (rawUrl: string): { url: string; trailing: string } => {
  const match = rawUrl.match(/([.,;:!?]+)$/);
  if (!match) return { url: rawUrl, trailing: '' };
  const trailing = match[1]!;
  return { url: rawUrl.slice(0, -trailing.length), trailing };
};

/** Replaces every Markdown link and bare URL not in `allowed`. Pure; shared by both hooks. */
export const groundText = (
  text: string,
  allowed: Set<string>,
): { text: string; stripped: number } => {
  let stripped = 0;
  const afterMarkdown = text.replace(MARKDOWN_LINK_RE, (full: string, label: string, url: string) => {
    if (allowed.has(url)) return full;
    stripped += 1;
    return `${label} [unverified link removed]`;
  });
  const grounded = afterMarkdown.replace(BARE_URL_RE, (raw: string) => {
    const { url, trailing } = splitTrailingPunctuation(raw);
    if (allowed.has(url)) return raw;
    stripped += 1;
    return `[unverified link removed]${trailing}`;
  });
  return { text: grounded, stripped };
};

type TextDeltaChunk = Extract<ChunkType, { type: 'text-delta' }>;

// ponytail: @mastra/core's documented state keys for stream processors that hold parts back
// (BatchPartsProcessor, the LLM stream buffer). They are not exported, so they are restated here.
const REPROCESS_PART_KEY = '__mastraReprocessPart';
const FLUSH_HELD_PARTS_KEY = '__mastraFlushHeldParts';
const BUFFER_KEY = 'linkGroundingBuffer';
const ALLOWED_KEY = 'linkGroundingAllowed';

type StreamBuffer = { text: string; template?: TextDeltaChunk };

/**
 * Strips any Markdown link not present in the run-scoped verified URL registry,
 * and aborts the run if the model output looks like it leaked a secret.
 * Applies to streamed chunks (`processOutputStream`) and the final result.
 */
export class LinkGroundingOutputProcessor implements Processor<'link-grounding-output-guard'> {
  readonly id = 'link-grounding-output-guard';
  readonly name = 'Verified Link Grounding & Secret Leak Guard';

  constructor(private readonly getAllowedUrls: () => Set<string> | Promise<Set<string>>) {}

  private groundOrAbort(text: string, allowed: Set<string>, abort: (reason?: string) => never) {
    if (containsSecret(text)) {
      abort('Blocked potential secret/token exposure in model output.');
    }
    return groundText(text, allowed);
  }

  async processOutputStream({
    part,
    state,
    abort,
    writer,
  }: {
    part: ChunkType;
    state: Record<string, unknown>;
    abort: (reason?: string) => never;
    writer?: unknown;
  }): Promise<ChunkType | null> {
    if (part.type === 'text-delta' && !part.payload.text) return part;

    const allowed = (state[ALLOWED_KEY] ??= await this.getAllowedUrls()) as Set<string>;
    const emit = (template: TextDeltaChunk, text: string): TextDeltaChunk => ({
      ...template,
      payload: { ...template.payload, text: this.groundOrAbort(text, allowed, abort).text },
    });

    // Without a writer Mastra cannot re-drive a held part, so each chunk is grounded alone
    // (same fallback as Mastra's own buffered processors). A URL split across chunks can then
    // slip through; the final-result hook below still cleans what is stored.
    if (!writer) return part.type === 'text-delta' ? emit(part, part.payload.text) : part;

    const buffer = (state[BUFFER_KEY] ??= { text: '' }) as StreamBuffer;
    const flushAll = (): TextDeltaChunk | null => {
      if (!buffer.text || !buffer.template) return null;
      const flushed = emit(buffer.template, buffer.text);
      buffer.text = '';
      buffer.template = undefined; // the next text block carries its own id
      return flushed;
    };
    state[FLUSH_HELD_PARTS_KEY] = async (options?: { discard?: boolean }) => {
      if (options?.discard) {
        buffer.text = '';
        return [];
      }
      const flushed = flushAll();
      return flushed ? [flushed] : [];
    };

    if (part.type !== 'text-delta') {
      const flushed = flushAll();
      if (!flushed) return part;
      state[REPROCESS_PART_KEY] = part;
      return flushed;
    }

    buffer.template ??= part;
    buffer.text += part.payload.text;
    // URLs and secrets never contain whitespace: emit up to the last whitespace and hold
    // the trailing token, which may still be growing into a URL.
    const cut = Math.max(buffer.text.lastIndexOf(' '), buffer.text.lastIndexOf('\n')) + 1;
    if (cut === 0) return null;
    const head = buffer.text.slice(0, cut);
    buffer.text = buffer.text.slice(cut);
    return emit(part, head);
  }

  async processOutputResult({
    messages,
    abort,
    requestContext,
  }: {
    messages: MastraDBMessage[];
    abort: (reason?: string) => never;
    requestContext?: RequestContext;
  }): Promise<MastraDBMessage[]> {
    const allowed = await this.getAllowedUrls();
    let stripped = 0;

    const processed = messages.map((message) => ({
      ...message,
      content: {
        ...message.content,
        parts: message.content.parts.map((part) => {
          if (part.type !== 'text') return part;
          const result = this.groundOrAbort(part.text, allowed, abort);
          stripped += result.stripped;
          return { ...part, text: result.text };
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
