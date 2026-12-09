import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import type { MastraModelConfig } from '@mastra/core/llm';
import {
  ModerationProcessor,
  PromptInjectionDetector,
  UnicodeNormalizer,
  type Processor,
} from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import { getRequestUser } from '@mastra/core/utils';
import { modelChainFor } from '../llm/free-model-router';
import { ensureMigrations } from '../storage/migrations';
import { writeAuditEvent } from './audit-logger';
import { consumeChatBurst } from './rate-limiter';

const digitsOf = (text: string): string => text.replace(/\D/g, '');

/** Luhn checksum: real card numbers pass, date pairs and order numbers almost never do. */
const luhnValid = (digits: string): boolean => {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
};

const PII_PATTERNS: Array<{ label: string; regex: RegExp; accept?: (match: string) => boolean }> = [
  { label: '[REDACTED_EMAIL]', regex: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi },
  {
    label: '[REDACTED_CARD]',
    regex: /\b(?:\d[ -]?){12,18}\d\b/g,
    // Cards are written contiguous or in 4+ digit groups (4-4-4-4, Amex 4-6-5); date pairs
    // like "2026-05-12 2026-05-16" have 2-digit groups and can pass Luhn by chance.
    accept: (match) =>
      match.split(/[ -]/).every((group) => group.length >= 4) && luhnValid(digitsOf(match)),
  },
  {
    label: '[REDACTED_PASSPORT_OR_ID]',
    regex: /\b(?:passport|ssn|national\s+id|id)[\s:#-]*[A-Z0-9-]{6,15}\b/gi,
  },
  {
    label: '[REDACTED_PHONE]',
    regex: /(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{2,4}\)?[\s.-]?)?\d{3,4}[\s.-]?\d{4}\b/g,
    // Budgets ("1000-1500") and flight numbers ("1234 5678") share the shape; real
    // numbers carry a country code or at least 10 digits.
    accept: (match) => match.trimStart().startsWith('+') || digitsOf(match).length >= 10,
  },
];

export const scrubPii = (text: string): string => {
  let scrubbed = text;
  for (const { label, regex, accept } of PII_PATTERNS) {
    scrubbed = scrubbed.replace(regex, (match) => (!accept || accept(match) ? label : match));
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

/**
 * Per-user token bucket on chat turns. Runs first on the public entry agent so a
 * flood is rejected before any LLM guard spends shared free-tier quota.
 */
export class ChatBurstLimiter implements Processor<'chat-burst-limiter'> {
  readonly id = 'chat-burst-limiter';
  readonly name = 'Per-user Chat Burst Rate Limiter';

  async processInput({
    messages,
    abort,
    requestContext,
  }: {
    messages: MastraDBMessage[];
    abort: (reason?: string) => never;
    requestContext?: RequestContext;
  }): Promise<MastraDBMessage[]> {
    const user = getRequestUser(requestContext);
    // Server auth guarantees a user on every API call; local scripts without one are not limited.
    if (!user?.id) return messages;

    await ensureMigrations();
    const result = await consumeChatBurst(user.id);
    if (!result.allowed) {
      await writeAuditEvent({
        userId: user.id,
        eventType: 'RATE_LIMITED',
        severity: 'warn',
        details: { kind: 'chat_burst', retryAfterMs: result.retryAfterMs },
      }).catch(() => undefined);
      abort(`Rate limit exceeded. Please retry in ${Math.ceil(result.retryAfterMs / 1000)} s.`);
    }
    return messages;
  }
}

// ponytail: the guards take one MastraModelConfig, but they hand it straight to an internal
// Agent, which accepts a dynamic fallback chain. The cast buys provider failover for free.
const guardModel = modelChainFor('security_guard') as unknown as MastraModelConfig;

/** Deterministic, LLM-free processors: safe and cheap to run on every agent. */
export const deterministicInputProcessors = [
  new UnicodeNormalizer({ stripControlChars: true }),
  new DeterministicPiiScrubber(),
];

/**
 * Full input chain. PII is scrubbed before the LLM guards so third-party guard models
 * never see it. Guards fail closed ('strict') once every model in the chain has failed.
 */
export const tripInputProcessors = [
  ...deterministicInputProcessors,
  new PromptInjectionDetector({
    model: guardModel,
    threshold: 0.78,
    strategy: 'block',
    detectionTypes: ['injection', 'jailbreak', 'system-override'],
    errorStrategy: 'strict',
    lastMessageOnly: true,
  }),
  new ModerationProcessor({
    model: guardModel,
    categories: ['hate', 'harassment', 'violence'],
    threshold: 0.75,
    strategy: 'block',
    errorStrategy: 'strict',
    lastMessageOnly: true,
  }),
];
