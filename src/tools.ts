/**
 * Tools layer. A Tool declares its contract (zod schema) and its behavior;
 * the ToolRegistry wraps every execution with validation, timeout, retry and
 * cache, and guarantees the agent NEVER sees an exception — only ToolResult.
 * Adding a tool = writing one object + registering it. The agent loop does
 * not change.
 */
import { z } from "zod";
import type { Logger, ToolResult } from "./schemas.js";
import type { ToolSpec } from "./llm.js";

/**
 * What a tool execution can produce:
 * - ok/empty: it worked ("empty" = worked but found nothing).
 * - error: a DOMAIN error the tool decided (e.g. blocked source) — final,
 *   the registry will not retry it.
 * Transient failures (network, upstream 500) are thrown and retried.
 */
export type ToolOutcome =
  | { status: "ok" | "empty"; data?: unknown }
  | { status: "error"; error: string };

export interface Tool<A = unknown> {
  name: string;
  description: string;
  schema: z.ZodType<A>;
  execute(args: A): Promise<ToolOutcome>;
}

export interface RegistryOptions {
  timeoutMs?: number;
  retries?: number;
  backoffMs?: number;
  cacheTtlMs?: number;
  log?: Logger;
}

export class ToolRegistry {
  // `any` is deliberate: the map holds tools of heterogeneous arg types; each
  // tool's zod schema re-establishes type safety at the execute boundary.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly tools = new Map<string, Tool<any>>();
  private readonly cache = new Map<string, { result: ToolResult; expiresAt: number }>();
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly backoffMs: number;
  private readonly cacheTtlMs: number;
  private readonly log: Logger;

  constructor(opts: RegistryOptions = {}) {
    this.timeoutMs = opts.timeoutMs ?? 5_000;
    this.retries = opts.retries ?? 2;
    this.backoffMs = opts.backoffMs ?? 250;
    this.cacheTtlMs = opts.cacheTtlMs ?? 5 * 60_000;
    this.log = opts.log ?? (() => {});
  }

  register<A>(tool: Tool<A>): this {
    this.tools.set(tool.name, tool);
    return this;
  }

  /** Tool contracts as JSON Schema, ready to hand to any LLM. */
  specs(): ToolSpec[] {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      parameters: z.toJSONSchema(t.schema) as Record<string, unknown>,
    }));
  }

  /** Never throws. Every failure mode collapses into a ToolResult. */
  async execute(name: string, args: unknown): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return this.fail(name, `Unknown tool "${name}". Available: ${[...this.tools.keys()].join(", ")}`);
    }

    const parsed = tool.schema.safeParse(args);
    if (!parsed.success) {
      return this.fail(name, `Invalid arguments for "${name}": ${z.prettifyError(parsed.error)}`);
    }

    const cacheKey = `${name}:${JSON.stringify(parsed.data)}`;
    const hit = this.cache.get(cacheKey);
    if (hit && hit.expiresAt > Date.now()) {
      this.log("tool.cache_hit", { tool: name, args: parsed.data });
      return { ...hit.result, cached: true };
    }

    for (let attempt = 1; attempt <= this.retries + 1; attempt++) {
      try {
        this.log("tool.call", { tool: name, args: parsed.data, attempt });
        const outcome = await withTimeout(tool.execute(parsed.data), this.timeoutMs);
        if (outcome.status === "error") {
          return this.fail(name, outcome.error); // domain error: deterministic, no retry
        }
        const result: ToolResult = { status: outcome.status, data: outcome.data };
        this.log("tool.result", { tool: name, status: result.status });
        if (result.status === "ok") {
          this.cache.set(cacheKey, { result, expiresAt: Date.now() + this.cacheTtlMs });
        }
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.log("tool.error", { tool: name, attempt, error: message });
        if (attempt > this.retries) {
          return this.fail(name, `"${name}" failed after ${attempt} attempts: ${message}`);
        }
        await sleep(this.backoffMs * attempt); // linear backoff
      }
    }
    /* unreachable — the loop always returns */
    return this.fail(name, "unreachable");
  }

  private fail(tool: string, error: string): ToolResult {
    this.log("tool.error", { tool, error });
    return { status: "error", error };
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Mock tools. The DATA is fake; the CONTRACTS (schemas, statuses, failure
// modes) are exactly what a production integration would expose, so swapping
// a mock for a real Crunchbase/NewsAPI/SerpAPI call touches only `execute`.
// ---------------------------------------------------------------------------

const FIRMOGRAPHICS: Record<string, object> = {
  "acme robotics": {
    description: "Manufacturer of collaborative robotic arms for light industry.",
    sector: "Industrial robotics",
    estimatedSize: "200-500 employees",
    location: "Barcelona, Spain",
    founded: 2015,
    website: "https://acmerobotics.example",
  },
  "nimbus health": {
    description: "SaaS platform for private clinics: scheduling, EHR and billing.",
    sector: "Health tech (SaaS)",
    estimatedSize: "50-100 employees",
    location: "Madrid, Spain",
    founded: 2019,
    website: "https://nimbushealth.example",
  },
};

const NEWS: Record<string, object[]> = {
  "acme robotics": [
    {
      headline: "Acme Robotics raises €30M Series B to expand into Germany and France",
      date: "2026-05-14",
      source: "TechCrunch",
    },
    {
      headline: "Acme Robotics posts 12 open roles in sales and customer success",
      date: "2026-06-02",
      source: "LinkedIn Jobs",
    },
    {
      headline: "Acme Robotics appoints new VP of Operations from Siemens",
      date: "2026-06-20",
      source: "PR Newswire",
    },
  ],
  "nimbus health": [
    {
      headline: "Nimbus Health signs partnership with insurance group Sanitas",
      date: "2026-04-30",
      source: "Expansión",
    },
  ],
};

/**
 * get_company_data. LLM-first: with a real `search` injected it runs an actual
 * web search for firmographics; without one it falls back to the offline mock
 * (deterministic, for tests / `pnpm demo`).
 */
export function makeGetCompanyData(search?: WebSearchFn): Tool<{ companyName: string }> {
  return {
    name: "get_company_data",
    description:
      "Firmographic data for a company: what it does, sector, size, location, " +
      "founding year. STRUCTURAL data only — for news or recent events use " +
      "get_recent_news.",
    schema: z.object({ companyName: z.string().min(1) }),
    async execute({ companyName }) {
      if (search) {
        const text = (
          await search(
            `Firmographic profile of the company "${companyName}". Report, if available: ` +
              `what it does (1-2 sentences), sector/industry, headquarters location, ` +
              `employee size range, and founding year — each fact with a source URL. ` +
              `Reply NONE if you cannot confirm the company exists.`,
          )
        ).trim();
        return text ? { status: "ok", data: { companyName, profile: text } } : { status: "empty" };
      }
      const data = FIRMOGRAPHICS[companyName.toLowerCase().trim()];
      return data ? { status: "ok", data } : { status: "empty" };
    },
  };
}
export const getCompanyData = makeGetCompanyData();

/** get_recent_news. Real web search when injected; offline mock otherwise. */
export function makeGetRecentNews(search?: WebSearchFn): Tool<{ companyName: string; monthsBack?: number }> {
  return {
    name: "get_recent_news",
    description:
      "Recent news and buying signals for a company: funding, expansion, hiring, " +
      "leadership changes, product launches. Returns headlines with date and source.",
    schema: z.object({
      companyName: z.string().min(1),
      monthsBack: z.number().int().min(1).max(24).optional(),
    }),
    async execute({ companyName, monthsBack = 12 }) {
      if (search) {
        const text = (
          await search(
            `Recent news about the company "${companyName}" in roughly the last ${monthsBack} months: ` +
              `funding rounds, expansion/new markets, hiring sprees, leadership changes, product ` +
              `launches. List each as a headline with its date and a source URL. Reply NONE if nothing found.`,
          )
        ).trim();
        return text ? { status: "ok", data: { companyName, news: text } } : { status: "empty" };
      }
      const items = NEWS[companyName.toLowerCase().trim()];
      return items?.length ? { status: "ok", data: items } : { status: "empty" };
    },
  };
}
export const getRecentNews = makeGetRecentNews();

/** Real web search: query → text summary ("" means nothing found). */
export type WebSearchFn = (query: string) => Promise<string>;

/**
 * search_web. If a real `search` fn is injected (see makeOpenRouterWebSearch in
 * llm.ts) it hits the actual internet; otherwise it falls back to the mock
 * (deterministic, for tests/offline demo). This is the ONLY tool that can reach
 * the open web — the specialized tools model private/paid data sources.
 */
export function makeSearchWeb(realSearch?: WebSearchFn): Tool<{ query: string; maxResults?: number }> {
  return {
    name: "search_web",
    description:
      "General web search over the open internet. FALLBACK when the specialized " +
      "tools return nothing — results are noisier and unverified, so cite the URL.",
    schema: z.object({
      query: z.string().min(1),
      maxResults: z.number().int().min(1).max(10).optional(),
    }),
    async execute({ query, maxResults = 3 }) {
      if (realSearch) {
        const text = (await realSearch(query)).trim();
        return text ? { status: "ok", data: { query, results: text } } : { status: "empty" };
      }
      // Mock fallback: only knows the demo companies, no network.
      const known = Object.keys(FIRMOGRAPHICS).find((name) =>
        query.toLowerCase().includes(name),
      );
      if (!known) return { status: "empty" };
      return {
        status: "ok",
        data: [
          { title: `${known} — official site`, snippet: "Products, team and contact information." },
          { title: `${known} — reviews on G2`, snippet: "4.4/5 average from 87 reviews." },
        ].slice(0, maxResults),
      };
    },
  };
}

/** Backwards-compatible mock instance (no network). */
export const searchWeb = makeSearchWeb();

// ---------------------------------------------------------------------------
// Fallback layer: named alternative sources + a tiny reliability "memory".
//
// When the standard tools come up empty, the agent escalates to reputable
// named sources (Crunchbase, Forbes, TechCrunch, X...). SourceMemory is a
// small internal learning shared across a single run: a source that yields
// useful data becomes "trusted"; one that keeps returning nothing gets
// "blocked" so the agent stops wasting calls on it.
// ---------------------------------------------------------------------------

export class SourceMemory {
  private readonly state = new Map<string, { failures: number; trusted: boolean }>();

  constructor(private readonly maxFailures = 2) {}

  private entry(source: string) {
    const key = source.toLowerCase().trim();
    let e = this.state.get(key);
    if (!e) {
      e = { failures: 0, trusted: false };
      this.state.set(key, e);
    }
    return e;
  }

  isBlocked(source: string): boolean {
    return this.entry(source).failures >= this.maxFailures;
  }

  recordSuccess(source: string): void {
    const e = this.entry(source);
    e.trusted = true;
    e.failures = 0; // a source that delivered is proven again
  }

  recordFailure(source: string): void {
    this.entry(source).failures += 1;
  }

  trusted(): string[] {
    return [...this.state.entries()].filter(([, e]) => e.trusted).map(([k]) => k);
  }

  blocked(): string[] {
    return [...this.state.entries()].filter(([, e]) => e.failures >= this.maxFailures).map(([k]) => k);
  }
}

/**
 * Which named sources actually hold data, and for whom. "thirdwish" and "rappi"
 * are deliberately absent from the standard tools above but present here — they
 * exercise the full escalation path (standard tools empty → web empty →
 * ask_user → alternative sources). "rappi" also lives in a "cámara de comercio"
 * (business registry) source, useful for LatAm companies. Sources NOT listed
 * here (x, instagram, facebook, random blogs...) always return empty and get blocked.
 */
const ALT_SOURCE_DATA: Record<string, Record<string, object[]>> = {
  crunchbase: {
    "acme robotics": [{ fact: "Total funding €42M across 3 rounds; latest Series B €30M (2026)", kind: "funding" }],
    "thirdwish": [{ fact: "Seed round $3M (2025), 15 employees, founded 2024, AI-agents platform", kind: "firmographic" }],
    "rappi": [{ fact: "Raised $500M+ across multiple rounds; SoftBank-backed; last valuation ~$5.25B (2021)", kind: "funding" }],
  },
  techcrunch: {
    "thirdwish": [{ headline: "ThirdWish launches a platform to build and ship production AI agents", date: "2026-06-18" }],
    "rappi": [{ headline: "Rappi expands its financial services (RappiPay) across Latin America", date: "2026-04-22" }],
  },
  forbes: {
    "acme robotics": [{ fact: "Featured in Forbes 30 Under 30 Europe — Manufacturing 2025", kind: "recognition" }],
    "rappi": [{ fact: "Listed among Forbes' most valuable Latin American startups (super-app unicorn)", kind: "recognition" }],
  },
  // Business registry — great for LatAm firmographics (address, founding, size).
  "camara de comercio": {
    "rappi": [{ fact: "Registered in Bogotá, Colombia; founded 2015; on-demand delivery / super-app; several thousand employees", kind: "firmographic" }],
  },
};

/** Robust source matching: lowercase, strip accents, collapse spaces/underscores. */
const normalizeSource = (s: string): string =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "") // strip combining diacritics (á → a)
    .replace(/[\s_]+/g, " ")
    .trim();

/** Named source → domain, so a real search can be scoped with `site:` (Google-style). */
const SOURCE_DOMAIN: Record<string, string> = {
  crunchbase: "crunchbase.com",
  forbes: "forbes.com",
  techcrunch: "techcrunch.com",
  bloomberg: "bloomberg.com",
  reuters: "reuters.com",
  "camara de comercio": "rues.org.co OR camara.gov.co", // business registry (Colombia)
};

/** Auth-walled networks we can't hit without a paid/official API — refuse cleanly. */
const NEEDS_API = /linkedin|instagram|facebook|tiktok/;

/**
 * search_alternative_source. LLM-first: with a real `search` injected it runs an
 * actual web search scoped to the named source's domain (Google `site:`), so the
 * "source" really is a query against that page. Without a searcher it falls back
 * to the offline mock. SourceMemory still tracks reliability either way.
 */
export function makeSearchAlternativeSource(
  memory: SourceMemory,
  search?: WebSearchFn,
): Tool<{ source: string; query: string }> {
  return {
    name: "search_alternative_source",
    description:
      "Query a NAMED external source with a real, source-scoped web search when the " +
      "standard tools came up empty. Reputable sources: crunchbase, forbes, techcrunch, " +
      "bloomberg, reuters, 'cámara de comercio' / business registries. Do NOT use linkedin/" +
      "instagram/facebook (they need an authenticated API and will error). A source that " +
      "returns useful data is reliable — prefer it; one that gets blocked (repeated " +
      "empties) must NOT be retried — pick another.",
    schema: z.object({ source: z.string().min(1), query: z.string().min(1) }),
    async execute({ source, query }) {
      const norm = normalizeSource(source);
      if (NEEDS_API.test(norm)) {
        return {
          status: "error",
          error:
            `"${source}" requires an authenticated API — not available here. Use crunchbase, ` +
            `forbes, techcrunch, bloomberg, reuters, or a chamber-of-commerce registry instead.`,
        };
      }
      if (memory.isBlocked(norm)) {
        return {
          status: "error",
          error:
            `Source "${source}" is blocked after repeated empty results — do not use it again. ` +
            `Trusted so far: ${memory.trusted().join(", ") || "none"}.`,
        };
      }

      // Real, source-scoped web search.
      if (search) {
        const domainKey = Object.keys(SOURCE_DOMAIN).find((k) => norm.includes(k));
        const scope = domainKey ? ` Restrict to site:${SOURCE_DOMAIN[domainKey]}.` : "";
        const text = (
          await search(
            `Using the source "${source}", find information about: ${query}.${scope} ` +
              `Return concise factual bullet points, each with a source URL. Reply NONE if this source has nothing.`,
          )
        ).trim();
        if (text) {
          memory.recordSuccess(norm);
          return { status: "ok", data: { source, results: text } };
        }
        memory.recordFailure(norm);
        return {
          status: "empty",
          data: memory.isBlocked(norm)
            ? { note: `"${source}" is now blocked after repeated failures — try another source.` }
            : undefined,
        };
      }

      // Offline mock fallback (tests / `pnpm demo`).
      const key = Object.keys(ALT_SOURCE_DATA).find((k) => norm === k || norm.includes(k)) ?? norm;
      const perCompany = ALT_SOURCE_DATA[key];
      const company = perCompany && Object.keys(perCompany).find((c) => query.toLowerCase().includes(c));
      if (perCompany && company) {
        memory.recordSuccess(key);
        return { status: "ok", data: { source, items: perCompany[company] } };
      }
      memory.recordFailure(key);
      return {
        status: "empty",
        data: memory.isBlocked(key)
          ? { note: `"${source}" is now blocked after repeated failures — try another source.` }
          : undefined,
      };
    },
  };
}

/** Human-in-the-loop. The responder is injected so tests/demo stay deterministic. */
export type UserResponder = (question: string) => Promise<string>;

export function makeAskUser(respond: UserResponder): Tool<{ question: string }> {
  return {
    name: "ask_user",
    description:
      "Ask the human operator for help — typically to suggest additional reliable " +
      "sources (news portals, magazines like Forbes, X/Twitter, investment databases) " +
      "when automated research is exhausted. Use sparingly, only when genuinely stuck.",
    schema: z.object({ question: z.string().min(1) }),
    async execute({ question }) {
      const answer = (await respond(question)).trim();
      return answer ? { status: "ok", data: { answer } } : { status: "empty" };
    },
  };
}

/** Responders for ask_user. */
export const silentResponder: UserResponder = async () => "";
export const cannedResponder = (answer: string): UserResponder => async () => answer;

export interface RegistryWiring extends RegistryOptions {
  /** How ask_user reaches the human. Defaults to silentResponder (no help). */
  respondToUser?: UserResponder;
  /** Shared source-reliability memory. Defaults to a fresh one per registry. */
  sourceMemory?: SourceMemory;
  /** Real web search for search_web. Omit → mock (deterministic, no network). */
  webSearch?: WebSearchFn;
}

/** Production wiring: standard research tools + the fallback escalation tools. */
export function defaultRegistry(opts: RegistryWiring = {}): ToolRegistry {
  const memory = opts.sourceMemory ?? new SourceMemory();
  const respond = opts.respondToUser ?? silentResponder;
  const search = opts.webSearch; // real web search in live; undefined → offline mock
  return new ToolRegistry(opts)
    .register(makeGetCompanyData(search))
    .register(makeGetRecentNews(search))
    .register(makeSearchWeb(search))
    .register(makeSearchAlternativeSource(memory, search))
    .register(makeAskUser(respond));
}
