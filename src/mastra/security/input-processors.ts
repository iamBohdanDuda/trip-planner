import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import {
  ModerationProcessor,
  PromptInjectionDetector,
  UnicodeNormalizer,
  type Processor,
} from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import { getRequestUser } from '@mastra/core/utils';
import { writeAuditEvent } from './audit-logger';

const PII_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: '[REDACTED_EMAIL]', regex: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi },
  { label: '[REDACTED_CARD]', regex: /\b(?:\d[ -]?){12,18}\d\b/g },
  {
    label: '[REDACTED_PASSPORT_OR_ID]',
    regex: /\b(?:passport|ssn|national\s+id|id)[\s:#-]*[A-Z0-9-]{6,15}\b/gi,
  },
  {
    label: '[REDACTED_PHONE]',
    regex: /(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{2,4}\)?[\s.-]?)?\d{3,4}[\s.-]?\d{4}\b/g,
  },
];

const scrubPii = (text: string): string => {
  let scrubbed = text;
  for (const { label, regex } of PII_PATTERNS) {
    scrubbed = scrubbed.replace(regex, label);
  }
  return scrubbed;
};

export class DeterministicPiiScrubber implements Processor<'deterministic-pii-scrubber'> {
  readonly id = 'deterministic-pii-scrubber';
  readonly name = 'Pre-LLM Deterministic PII Scrubber';

  async processInput({
    messages,
    requestContext,
  }: {
    messages: MastraDBMessage[];
    requestContext?: RequestContext;
  }): Promise<MastraDBMessage[]> {
    let redactions = 0;

    const scrubbedMessages = messages.map((message) => ({
      ...message,
      content: {
        ...message.content,
        parts: message.content.parts.map((part) => {
          if (part.type !== 'text') return part;
          const scrubbed = scrubPii(part.text);
          if (scrubbed !== part.text) redactions += 1;
          return { ...part, text: scrubbed };
        }),
      },
    }));

    const user = getRequestUser(requestContext);
    if (redactions > 0 && user?.id) {
      try {
        await writeAuditEvent({
          userId: user.id,
          eventType: 'PII_SCRUBBED',
          details: { redactions },
        });
      } catch {
        // Never block or leak PII because the audit sink is unavailable.
      }
    }

    return scrubbedMessages;
  }
}

export const tripInputProcessors = [
  new UnicodeNormalizer({ stripControlChars: true }),
  new PromptInjectionDetector({
    model: 'groq/meta-llama/llama-prompt-guard-2-22m',
    threshold: 0.78,
    strategy: 'block',
    detectionTypes: ['injection', 'jailbreak', 'system-override'],
  }),
  new ModerationProcessor({
    model: 'groq/openai/gpt-oss-safeguard-20b',
    categories: ['hate', 'harassment', 'violence'],
    threshold: 0.75,
    strategy: 'block',
  }),
  new DeterministicPiiScrubber(),
];
