import { findDuplicates, type DuplicateMatch, type ExistingConference } from "@/lib/duplicates";
import { listingSiteOf, listingSitesFilter } from "./sources";

// Theme-based discovery (FR-06, SCRUM-39). One web search per request,
// capped at MAX_RESULTS, built from the topic, year, place, industry and
// center someone picks. It never crawls: each result is only a link until a
// person sends it to the review queue, where the normal URL check reads the
// page and a reviewer approves what's right. The search provider sits
// behind a small interface; without BRAVE_SEARCH_API_KEY the search is
// skipped and people get ready-made WikiCFP and Google links instead.

export const MAX_RESULTS = 10;

export interface DiscoveryCriteria {
  theme: string | null;
  keywords: string | null;
  year: number | null;
  location: string | null;
  industry: string | null;
  /** Center code, e.g. "CAC". Recorded with the submission, not searched for. */
  center: string | null;
  /** Search only the sponsor's recommended listing sites (see sources.ts). */
  listingsOnly: boolean;
}

const clean = (v: string | null | undefined, max = 80) => {
  const t = (v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  return t || null;
};

/** Criteria from the search form's query string; junk is dropped, not trusted. */
export function criteriaFromParams(params: Record<string, string | string[] | undefined>): DiscoveryCriteria {
  const one = (k: string) => {
    const v = params[k];
    return typeof v === "string" ? v : Array.isArray(v) ? v[0] : undefined;
  };
  const year = Number(one("year"));
  return {
    theme: clean(one("theme")),
    keywords: clean(one("q"), 120),
    year: Number.isInteger(year) && year >= 2000 && year <= 2100 ? year : null,
    location: clean(one("where")),
    industry: clean(one("industry")),
    center: clean(one("center"), 12),
    listingsOnly: one("src") === "listings",
  };
}

/** True when there's something to search for (a center alone isn't enough). */
export function hasSearchTerms(c: DiscoveryCriteria) {
  return !!(c.theme || c.keywords || c.industry);
}

export function buildDiscoveryQuery(c: DiscoveryCriteria): string {
  // Listing pages rarely say "call for papers", so that phrase would hide them.
  const tail = c.listingsOnly ? listingSitesFilter() : "call for papers";
  return [c.theme, c.keywords, c.industry, "conference", c.year, c.location, tail]
    .filter((v) => v != null && v !== "")
    .join(" ");
}

/** Searches anyone can run by hand when no search key is set. */
export function manualSearchLinks(c: DiscoveryCriteria): { label: string; href: string }[] {
  const wikicfp = [c.theme, c.keywords, c.industry].filter(Boolean).join(" ");
  return [
    {
      label: "WikiCFP",
      href: `http://www.wikicfp.com/cfp/servlet/tool.search?q=${encodeURIComponent(wikicfp)}&year=${c.year && c.year > new Date().getFullYear() ? "f" : "t"}`,
    },
    { label: "Google", href: `https://www.google.com/search?q=${encodeURIComponent(buildDiscoveryQuery(c))}` },
  ];
}

export interface SearchHit {
  title: string;
  url: string;
  snippet: string | null;
}

export type SearchResult =
  | { status: "ok"; hits: SearchHit[] }
  | { status: "skipped"; reason: string }
  | { status: "failed"; error: string };

export interface SearchProvider {
  readonly provider: string;
  readonly configured: boolean;
  search(query: string): Promise<SearchResult>;
}

const stripTags = (s: string) =>
  s
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();

export class BraveSearch implements SearchProvider {
  readonly provider = "brave";
  readonly configured = true;

  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async search(query: string): Promise<SearchResult> {
    try {
      const res = await this.fetchImpl(
        `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${MAX_RESULTS}&safesearch=strict`,
        { headers: { Accept: "application/json", "X-Subscription-Token": this.apiKey }, signal: AbortSignal.timeout(10_000) },
      );
      if (!res.ok) {
        // Brave explains refusals in the body (e.g. SUBSCRIPTION_TOKEN_INVALID); show that, never the key.
        let reason = "";
        try {
          const err = ((await res.json()) as { error?: { code?: string; detail?: string } }).error;
          reason = [err?.code, err?.detail].filter(Boolean).join(": ").slice(0, 200);
        } catch {}
        return { status: "failed", error: `The search service returned ${res.status}${reason ? ` (${reason})` : ""}.` };
      }
      const body = (await res.json()) as { web?: { results?: { title?: string; url?: string; description?: string }[] } };
      const hits: SearchHit[] = [];
      for (const r of body.web?.results ?? []) {
        if (!r.url || !/^https?:\/\//i.test(r.url)) continue;
        hits.push({ title: stripTags(r.title ?? "") || r.url, url: r.url, snippet: r.description ? stripTags(r.description) : null });
        if (hits.length >= MAX_RESULTS) break;
      }
      return { status: "ok", hits };
    } catch (err) {
      return { status: "failed", error: err instanceof Error ? err.message : String(err) };
    }
  }
}

export class DisabledSearch implements SearchProvider {
  readonly provider = "none";
  readonly configured = false;
  async search(): Promise<SearchResult> {
    return { status: "skipped", reason: "Theme search needs an API key (BRAVE_SEARCH_API_KEY)." };
  }
}

export function getSearchProvider(env: Record<string, string | undefined> = process.env): SearchProvider {
  const key = env.BRAVE_SEARCH_API_KEY?.trim();
  return key ? new BraveSearch(key) : new DisabledSearch();
}

const CACHE_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; result: SearchResult }>();

/**
 * Search, reusing a successful result for the same query for ten minutes, so
 * sending results to review (which re-renders the page) doesn't spend the
 * search quota again.
 */
export async function cachedSearch(provider: SearchProvider, query: string, now = Date.now()): Promise<SearchResult> {
  const key = `${provider.provider}:${query.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_MS) return hit.result;
  const result = await provider.search(query);
  if (result.status === "ok") {
    if (cache.size >= 100) cache.delete(cache.keys().next().value!);
    cache.set(key, { at: now, result });
  }
  return result;
}

export interface MarkedHit extends SearchHit {
  /** Catalog conferences this looks like. */
  matches: DuplicateMatch[];
  /** Already waiting in the review queue. */
  queued: boolean;
  /** A listing site's page rather than the conference's own site. */
  listingSite: string | null;
}

/** Flag hits that are already in the catalog or the review queue. */
export function markHits(hits: SearchHit[], catalog: ExistingConference[], queuedUrls: (string | null)[]): MarkedHit[] {
  const queued = new Set(queuedUrls.map((u) => normalizeUrl(u)).filter(Boolean));
  return hits.map((h) => ({
    ...h,
    // Only the website is compared: result titles are page titles, not names.
    matches: findDuplicates({ name: "", website: h.url }, catalog),
    queued: queued.has(normalizeUrl(h.url)),
    listingSite: listingSiteOf(h.url),
  }));
}

function normalizeUrl(u: string | null) {
  if (!u) return null;
  try {
    const x = new URL(u);
    return `${x.hostname.replace(/^www\./, "")}${x.pathname.replace(/\/+$/, "")}`.toLowerCase();
  } catch {
    return null;
  }
}
