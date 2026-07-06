/**
 * Demo. Runs the full agent loop and prints every decision.
 *
 *   pnpm demo        → FakeLLM, scripted, zero network / API key
 *   pnpm demo:live   → OpenRouter (needs OPENROUTER_API_KEY + LLM_MODEL);
 *                         ask_user reads real answers from the terminal.
 *   pnpm demo:live -- --company="ThirdWish"
 *                       → live, single scenario researching the company YOU pass.
 *                         Only works with --live: in mock mode the FakeLLM replays
 *                         a fixed script, so the company is baked into the script.
 *
 * Two scenarios run back to back (mock, or live without --company):
 *   1. Acme Robotics  — happy path: standard tools have everything.
 *   2. ThirdWish      — escalation: standard tools empty → search_web empty →
 *                       ask_user → alternative sources → partial dossier + dataGaps.
 */
import { createInterface } from "node:readline/promises";
import {
  FakeLLM,
  OpenRouterClient,
  makeOpenRouterWebSearch,
  type LLMClient,
  type LLMResponse,
} from "./llm.js";
import {
  cannedResponder,
  defaultRegistry,
  type UserResponder,
} from "./tools.js";
import { ProspectingAgent } from "./agent.js";
import type { Logger } from "./schemas.js";

// Human-readable, aligned log. Each line: <marker> <tool> [detail]. Grep-friendly
// (markers are plain words: call/ok/empty/error/cached/retry/done).
const log: Logger = (event, ctx = {}) => {
  const c = ctx as Record<string, unknown>;
  const row = (marker: string, label: string, detail = ""): void =>
    console.log(`    ${marker.padEnd(6)} ${String(label).padEnd(28)}${detail}`.trimEnd());

  switch (event) {
    case "agent.iteration":
      console.log(`\n  ── iteration ${c.iteration} ──`);
      return;
    case "tool.call": {
      const retry = typeof c.attempt === "number" && c.attempt > 1 ? `  (retry ${c.attempt})` : "";
      row("call", c.tool as string, `${JSON.stringify(c.args)}${retry}`);
      return;
    }
    case "tool.result":
      row(c.status as string, c.tool as string); // ok | empty
      return;
    case "tool.cache_hit":
      row("cached", c.tool as string);
      return;
    case "tool.error":
      row("error", (c.tool as string) ?? "", c.error ? `— ${c.error}` : "");
      return;
    case "agent.text":
      console.log(`    model  ${c.text}`);
      return;
    case "agent.submit_invalid":
      console.log(`    reject dossier — ${c.error}`);
      return;
    case "agent.submit_ok":
      console.log(`\n  done   dossier ready for ${c.company}`);
      return;
    default:
      console.log(`  [${event}]`, JSON.stringify(ctx));
  }
};

const stdinResponder: UserResponder = async (question) => {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`\n  [agent asks the operator] ${question}\n  > `);
  rl.close();
  return answer;
};

// --- Scenario 1: happy path ------------------------------------------------

const acmeScript: LLMResponse[] = [
  {
    type: "toolCalls",
    calls: [
      { id: "a1", name: "get_company_data", args: { companyName: "Acme Robotics" } },
      { id: "a2", name: "get_recent_news", args: { companyName: "Acme Robotics", monthsBack: 6 } },
    ],
  },
  {
    type: "toolCalls",
    calls: [
      {
        id: "a3",
        name: "submit_dossier",
        args: {
          companyName: "Acme Robotics",
          basicData: {
            description: "Manufacturer of collaborative robotic arms for light industry.",
            sector: "Industrial robotics",
            estimatedSize: "200-500 employees",
            location: "Barcelona, Spain",
          },
          buyingSignals: [
            { signal: "€30M Series B to expand into Germany and France (2026-05-14)", source: "get_recent_news — TechCrunch" },
            { signal: "12 open roles in sales and customer success (2026-06-02)", source: "get_recent_news — LinkedIn Jobs" },
            { signal: "New VP of Operations hired from Siemens (2026-06-20)", source: "get_recent_news — PR Newswire" },
          ],
          scoring: {
            score: 9,
            justification: "Complete firmographics plus three strong recent signals: fresh Series B funding, aggressive go-to-market hiring and new operations leadership.",
          },
          recommendation: "Contact the new VP of Operations referencing the Germany/France expansion; position the product as scaling infrastructure for their growing sales team.",
          dataGaps: [],
        },
      },
    ],
  },
];

// --- Scenario 2: escalation + fallback -------------------------------------

const thirdwishScript: LLMResponse[] = [
  {
    type: "toolCalls",
    calls: [
      { id: "q1", name: "get_company_data", args: { companyName: "ThirdWish" } },
      { id: "q2", name: "get_recent_news", args: { companyName: "ThirdWish" } },
    ],
  },
  { type: "toolCalls", calls: [{ id: "q3", name: "search_web", args: { query: "ThirdWish company" } }] },
  {
    type: "toolCalls",
    calls: [{ id: "q4", name: "ask_user", args: { question: "Standard sources have nothing on ThirdWish. Which reliable sources should I try?" } }],
  },
  {
    type: "toolCalls",
    calls: [
      { id: "q5", name: "search_alternative_source", args: { source: "crunchbase", query: "ThirdWish" } },
      { id: "q6", name: "search_alternative_source", args: { source: "techcrunch", query: "ThirdWish" } },
    ],
  },
  {
    type: "toolCalls",
    calls: [
      {
        id: "q7",
        name: "submit_dossier",
        args: {
          companyName: "ThirdWish",
          basicData: {
            description: "Deep-tech startup building a platform to develop and ship production AI agents.",
            sector: "AI infrastructure (deep tech)",
            estimatedSize: "15 employees",
            location: "unknown",
          },
          buyingSignals: [
            { signal: "Seed $3M raised in 2025", source: "search_alternative_source — crunchbase" },
            { signal: "Launched AI-agents platform (2026-06-18)", source: "search_alternative_source — techcrunch" },
          ],
          scoring: {
            score: 4,
            justification: "Very small, early-stage company. Some traction (seed round + product launch) but no firmographic depth and location unknown; standard registries had no record.",
          },
          recommendation: "Approach the founding team about the platform launch; keep it lightweight — a 15-person seed startup, so lead with product fit, not enterprise scale.",
          dataGaps: [
            "Location not confirmed (absent from registries and news)",
            "No data from get_company_data or get_recent_news — standard registries have no record",
          ],
        },
      },
    ],
  },
];

async function runScenario(
  title: string,
  script: LLMResponse[],
  respondToUser: UserResponder,
  live: boolean,
): Promise<void> {
  console.log(`\n=== ${title} (${live ? "OpenRouter" : "FakeLLM"}) ===\n`);
  const llm: LLMClient = live ? new OpenRouterClient() : new FakeLLM(script);
  // Live: every tool does a REAL web search (OpenRouter `:online`). Mock: no
  // searcher → deterministic offline data. Web calls are slow, so widen the timeout.
  const registry = defaultRegistry({
    log,
    respondToUser,
    webSearch: live ? makeOpenRouterWebSearch() : undefined,
    timeoutMs: live ? 60_000 : undefined,
    retries: live ? 1 : undefined,
  });
  const agent = new ProspectingAgent(llm, registry, { log });
  const dossier = await agent.run(title.split(" — ")[0] ?? title);
  console.log("\n  --- dossier ---");
  console.log(JSON.stringify(dossier, null, 2));
}

const live = process.argv.includes("--live");
// Optional: choose the company to research. Only meaningful with --live, because
// the real model drives the loop and the FakeLLM script is ignored — so any name
// works. In mock mode the script is fixed, so --company is ignored.
const companyArg = process.argv.find((a) => a.startsWith("--company="))?.slice("--company=".length).trim();

if (live && companyArg) {
  // One-shot "research company X" run: non-interactive on purpose. ask_user gets a
  // canned suggestion so it answers instantly and NEVER blocks waiting on stdin.
  const respond = cannedResponder(
    "Try crunchbase, forbes, techcrunch, or the local chamber of commerce (cámara de comercio).",
  );
  await runScenario(`${companyArg} — live research`, thirdwishScript, respond, live);
} else {
  // Live: ask the real operator. Scripted: canned suggestion so it stays deterministic.
  const respond = live ? stdinResponder : cannedResponder("Try crunchbase and techcrunch — they cover deep-tech startups.");
  await runScenario("Acme Robotics — happy path", acmeScript, respond, live);
  await runScenario("ThirdWish — escalation + fallback", thirdwishScript, respond, live);
}
