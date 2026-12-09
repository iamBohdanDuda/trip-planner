import type { z } from 'zod';
import { VerifiedLinkSchema } from '../schemas/trip';
import { assertSafeOutboundUrl } from '../security/ssrf-guard';

export type VerifiedLink = z.infer<typeof VerifiedLinkSchema>;

const MAX_REDIRECTS = 2;
const MAX_HTML_BYTES = 500_000;
const SOFT_404_RE = /page not found|404|not found|no longer available|does not exist/i;
const TRACKING_PARAM_RE =
  /^(utm_|aff_|mc_|_ga$|_gl$)|^(gclid|fbclid|msclkid|dclid|ref|referrer|partner_id|campaign_id|affiliate_id)$/i;

/** Domains that may only be emitted by the deterministic builders in `deep-link-builders.ts`. */
const DETERMINISTIC_HOSTS = [
  'google.com',
  'booking.com',
  'airbnb.com',
  'kayak.com',
  'discovercars.com',
];

/** WAF-protected OTAs: never probe them with a raw server GET. */
const WAF_PORTAL_HOSTS = [
  'booking.com',
  'airbnb.com',
  'kayak.com',
  'skyscanner.net',
  'expedia.com',
  'getyourguide.com',
  'viator.com',
  'rentalcars.com',
  'google.com',
];

const isHostAllowed = (hostname: string, domains: string[]): boolean => {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
};

export const stripTrackingParams = (rawUrl: string): string => {
  const url = new URL(rawUrl);
  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_PARAM_RE.test(key)) url.searchParams.delete(key);
  }
  return url.toString();
};

/** Reads at most `maxBytes` of the body (the <title> is near the top), then cancels the stream. */
const readPrefix = async (response: Response, maxBytes: number): Promise<string> => {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  await reader.cancel().catch(() => undefined);
  return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, maxBytes));
};

export type LinkSource = 'builder' | 'search' | 'poi';

export type LinkCandidate = {
  label: string;
  url: string;
  category: VerifiedLink['category'];
  provider: string;
  source: LinkSource;
};

export class LinkVerifier {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async verify(candidate: LinkCandidate): Promise<VerifiedLink | null> {
    let url: URL;
    try {
      url = new URL(stripTrackingParams(candidate.url));
    } catch {
      return null;
    }

    if (candidate.source === 'builder') {
      if (url.protocol !== 'https:') return null;
      if (!isHostAllowed(url.hostname, DETERMINISTIC_HOSTS)) return null;
      return {
        label: candidate.label,
        url: url.toString(),
        category: candidate.category,
        verificationTier: 'deterministic-search-link',
        provider: candidate.provider,
      };
    }

    try {
      url = await assertSafeOutboundUrl(url.toString());
    } catch {
      return null;
    }

    if (isHostAllowed(url.hostname, WAF_PORTAL_HOSTS)) {
      if (candidate.source !== 'search') return null;
      return {
        label: candidate.label,
        url: url.toString(),
        category: candidate.category,
        verificationTier: 'search-grounded-portal',
        provider: candidate.provider,
      };
    }

    if (!(await this.probe(url))) return null;
    return {
      label: candidate.label,
      url: url.toString(),
      category: candidate.category,
      verificationTier: 'verified-live-200',
      provider: candidate.provider,
    };
  }

  private async probe(startUrl: URL): Promise<boolean> {
    let current = startUrl;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      let response: Response;
      try {
        response = await this.fetchImpl(current, {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(6500),
          headers: { 'user-agent': 'trip-planner-link-verifier/0.1' },
        });
      } catch {
        return false;
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location || hop === MAX_REDIRECTS) return false;
        try {
          current = await assertSafeOutboundUrl(new URL(location, current).toString());
        } catch {
          return false;
        }
        continue;
      }

      if (response.status < 200 || response.status >= 300) return false;

      const contentType = response.headers.get('content-type') ?? '';
      if (!contentType.includes('text/html')) return true;

      try {
        const html = await readPrefix(response, MAX_HTML_BYTES);
        const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '';
        return !SOFT_404_RE.test(title);
      } catch {
        return false;
      }
    }

    return false;
  }
}

export class VerifiedUrlRegistry {
  private readonly urls = new Set<string>();

  add(link: VerifiedLink): this {
    this.urls.add(link.url);
    return this;
  }

  addAll(links: VerifiedLink[]): this {
    for (const link of links) this.urls.add(link.url);
    return this;
  }

  has(url: string): boolean {
    return this.urls.has(url);
  }

  toSet(): Set<string> {
    return new Set(this.urls);
  }

  get size(): number {
    return this.urls.size;
  }
}

/** Wraps a URL produced by `deep-link-builders.ts` without any network probe. */
export const deterministicLink = (p: {
  label: string;
  url: string;
  category: VerifiedLink['category'];
  provider: string;
}): VerifiedLink => {
  let url: URL;
  try {
    url = new URL(p.url);
  } catch {
    throw new Error(`Invalid deterministic URL: ${p.url}`);
  }
  if (url.protocol !== 'https:') {
    throw new Error(`Deterministic URL must use https: ${p.url}`);
  }
  if (!isHostAllowed(url.hostname, DETERMINISTIC_HOSTS)) {
    throw new Error(`Host ${url.hostname} is not an approved deterministic builder host`);
  }

  return {
    label: p.label,
    url: url.toString(),
    category: p.category,
    verificationTier: 'deterministic-search-link',
    provider: p.provider,
  };
};
