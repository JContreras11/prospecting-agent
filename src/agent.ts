/**
 * The orchestrator: a ReAct loop (reason → act → observe) that ends only when
 * the model calls the terminal `submit_dossier` tool with a payload that
 * passes zod validation. The agent knows nothing about LLM providers or tool
 * implementations — it only speaks LLMClient and ToolRegistry.
 */
import { z } from "zod";
import { DossierSchema, type Dossier, type Logger } from "./schemas.js";
import type { HistoryEntry, LLMClient, ToolCall, ToolSpec } from "./llm.js";
import type { ToolRegistry } from "./tools.js";

export class AgentError extends Error {
  constructor(message: string, public readonly history: HistoryEntry[]) {
    super(message);
    this.name = "AgentError";
  }
}

const SUBMIT_TOOL = "submit_dossier";

const SYSTEM_PROMPT = `You are a B2B sales prospecting analyst. Given a company
name, you research it with the available tools and deliver a prospecting
dossier so a sales rep can prepare a first contact.

## Process — an escalation ladder. Climb only as far as you need.
1. get_company_data → firmographics (description, sector, size, location).
2. get_recent_news → buying signals (funding, expansion, hiring, leadership changes).
3. If either came back empty or errored, call search_web as a general fallback.
4. Still missing critical data? Call search_alternative_source on a reputable
   NAMED source (crunchbase, forbes, techcrunch, bloomberg, linkedin,
   "cámara de comercio" / business registries, x...). For LatAm companies the
   local chamber of commerce is often the best firmographic source.
   - A source that returns useful data is reliable — reuse it, prefer it next time.
   - A source that gets blocked (repeated empties) must NOT be retried — pick another.
5. Out of ideas? Call ask_user to ask the human operator which reliable sources
   to try (news portals, magazines, investment databases, social media), then
   search exactly those. Do this at most once or twice — do not loop on it.
6. Deliver via ${SUBMIT_TOOL}. That is the ONLY way to answer — never write the
   dossier as plain text.

## When to STOP searching (sufficiency — this is a judgment call, make it)
Every tool call costs time and money. Do NOT keep calling tools that return
empty. Stop researching and deliver as soon as ONE of these holds:
- You have basic data AND at least one buying signal → that is already a strong dossier.
- You have partial data and have already exhausted the fallbacks (search_web,
  alternative sources, ask_user) → deliver what you have, list the rest in
  dataGaps, and lower the score. A partial honest dossier beats an endless search.

## Rules against hallucination
- Every claim must trace back to a tool result from THIS conversation.
- "empty" or "error" means you do NOT have that information: record it in
  dataGaps, never invent a substitute.
- Each buying signal must cite its source (tool/source + headline or url).

## Scoring rubric (1-10)
- 8-10: multiple recent strong signals (funding + hiring/expansion) and complete firmographics.
- 5-7: solid firmographics with weak or few signals.
- 2-4: partial data, no clear signals, or significant dataGaps.
- 1: could not verify the company exists.
Missing data lowers the score — reflect uncertainty honestly in the justification.

## Delivery
If ${SUBMIT_TOOL} rejects your payload with a validation error, read the error,
fix exactly those fields and submit again.`;

export interface AgentOptions {
  maxIterations?: number;
  log?: Logger;
}

export class ProspectingAgent {
  private readonly maxIterations: number;
  private readonly log: Logger;
  private readonly submitSpec: ToolSpec = {
    name: SUBMIT_TOOL,
    description:
      "Deliver the final prospecting dossier. Terminal: call it exactly once, when research is complete.",
    parameters: z.toJSONSchema(DossierSchema) as Record<string, unknown>,
  };

  constructor(
    private readonly llm: LLMClient,
    private readonly registry: ToolRegistry,
    opts: AgentOptions = {},
  ) {
    this.maxIterations = opts.maxIterations ?? 10;
    this.log = opts.log ?? (() => {});
  }

  async run(companyName: string): Promise<Dossier> {
    const history: HistoryEntry[] = [
      { kind: "userText", text: `Build a prospecting dossier for: ${companyName}` },
    ];
    const tools = [...this.registry.specs(), this.submitSpec];

    for (let i = 1; i <= this.maxIterations; i++) {
      this.log("agent.iteration", { iteration: i });
      const response = await this.llm.chat(SYSTEM_PROMPT, history, tools);

      if (response.type === "text") {
        // Thinking out loud instead of acting — acknowledge and redirect.
        this.log("agent.text", { text: response.text });
        history.push({ kind: "assistantText", text: response.text });
        history.push({
          kind: "userText",
          text: `Continue: call a research tool, or deliver via ${SUBMIT_TOOL}.`,
        });
        continue;
      }

      history.push({ kind: "assistantToolCalls", calls: response.calls });
      const results: Extract<HistoryEntry, { kind: "toolResults" }>["results"] = [];

      for (const call of response.calls) {
        if (call.name === SUBMIT_TOOL) {
          const dossier = this.trySubmit(call, results);
          if (dossier) return dossier;
          continue;
        }
        const result = await this.registry.execute(call.name, call.args);
        results.push({
          toolCallId: call.id,
          content: JSON.stringify(result),
          isError: result.status === "error",
        });
      }
      history.push({ kind: "toolResults", results });
    }

    throw new AgentError(
      `Agent did not deliver a dossier within ${this.maxIterations} iterations`,
      history,
    );
  }

  /** Valid payload → Dossier. Invalid → error feedback so the model self-corrects. */
  private trySubmit(
    call: ToolCall,
    results: Extract<HistoryEntry, { kind: "toolResults" }>["results"],
  ): Dossier | undefined {
    const parsed = DossierSchema.safeParse(call.args);
    if (parsed.success) {
      this.log("agent.submit_ok", { company: parsed.data.companyName });
      return parsed.data;
    }
    const error = z.prettifyError(parsed.error);
    this.log("agent.submit_invalid", { error });
    results.push({
      toolCallId: call.id,
      content: `Dossier rejected, fix these fields and call ${SUBMIT_TOOL} again:\n${error}`,
      isError: true,
    });
    return undefined;
  }
}
