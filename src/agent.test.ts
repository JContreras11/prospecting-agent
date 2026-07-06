import { describe, expect, it } from "vitest";
import { z } from "zod";
import { FakeLLM, type LLMResponse } from "./llm.js";
import {
  SourceMemory,
  ToolRegistry,
  cannedResponder,
  defaultRegistry,
  makeAskUser,
  makeSearchAlternativeSource,
  type Tool,
} from "./tools.js";
import { AgentError, ProspectingAgent } from "./agent.js";

/** Minimal valid submit_dossier payload, overridable per test. */
const validDossier = (overrides: object = {}) => ({
  companyName: "Acme Robotics",
  basicData: {
    description: "Collaborative robotic arms.",
    sector: "Industrial robotics",
    estimatedSize: "200-500 employees",
    location: "Barcelona, Spain",
  },
  buyingSignals: [{ signal: "€30M Series B", source: "get_recent_news — TechCrunch" }],
  scoring: { score: 8, justification: "Fresh funding and hiring." },
  recommendation: "Reference the Series B in the opener.",
  dataGaps: [],
  ...overrides,
});

const submit = (id: string, args: object): LLMResponse => ({
  type: "toolCalls",
  calls: [{ id, name: "submit_dossier", args }],
});

describe("ProspectingAgent", () => {
  it("runs the full flow: research with 2 tools, then a valid delivery", async () => {
    const llm = new FakeLLM([
      {
        type: "toolCalls",
        calls: [
          { id: "c1", name: "get_company_data", args: { companyName: "Acme Robotics" } },
          { id: "c2", name: "get_recent_news", args: { companyName: "Acme Robotics" } },
        ],
      },
      submit("c3", validDossier()),
    ]);
    const dossier = await new ProspectingAgent(llm, defaultRegistry()).run("Acme Robotics");

    expect(dossier.companyName).toBe("Acme Robotics");
    expect(dossier.scoring.score).toBe(8);
  });

  it("rejects an invalid submit and accepts the corrected retry", async () => {
    const events: string[] = [];
    const llm = new FakeLLM([
      submit("c1", validDossier({ scoring: { score: 99, justification: "out of range" } })),
      submit("c2", validDossier()),
    ]);
    const agent = new ProspectingAgent(llm, defaultRegistry(), {
      log: (event) => events.push(event),
    });

    const dossier = await agent.run("Acme Robotics");

    expect(events).toContain("agent.submit_invalid");
    expect(dossier.scoring.score).toBe(8);
  });

  it("escalates to an alternative source when standard tools are empty", async () => {
    // ThirdWish is absent from the standard tools but present in crunchbase.
    const llm = new FakeLLM([
      {
        type: "toolCalls",
        calls: [
          { id: "q1", name: "get_company_data", args: { companyName: "ThirdWish" } },
          { id: "q2", name: "get_recent_news", args: { companyName: "ThirdWish" } },
        ],
      },
      { type: "toolCalls", calls: [{ id: "q3", name: "ask_user", args: { question: "where else?" } }] },
      {
        type: "toolCalls",
        calls: [{ id: "q4", name: "search_alternative_source", args: { source: "crunchbase", query: "ThirdWish" } }],
      },
      submit(
        "q5",
        validDossier({
          companyName: "ThirdWish",
          buyingSignals: [{ signal: "Seed $3M", source: "search_alternative_source — crunchbase" }],
          scoring: { score: 4, justification: "Early-stage, thin data." },
          dataGaps: ["No record in standard registries"],
        }),
      ),
    ]);
    const asked: string[] = [];
    const registry = defaultRegistry({
      respondToUser: async (q) => {
        asked.push(q);
        return "try crunchbase";
      },
    });
    const dossier = await new ProspectingAgent(llm, registry).run("ThirdWish");

    expect(asked).toEqual(["where else?"]); // human-in-the-loop actually fired
    expect(dossier.companyName).toBe("ThirdWish");
    expect(dossier.dataGaps.length).toBeGreaterThan(0);
  });

  it("throws AgentError with the history when the model never delivers", async () => {
    const llm = new FakeLLM([
      { type: "text", text: "hmm..." },
      { type: "text", text: "still thinking..." },
    ]);
    const agent = new ProspectingAgent(llm, defaultRegistry(), { maxIterations: 2 });

    await expect(agent.run("Acme Robotics")).rejects.toThrowError(AgentError);
  });
});

describe("ToolRegistry", () => {
  const boom: Tool<{ x: string }> = {
    name: "boom",
    description: "always throws",
    schema: z.object({ x: z.string() }),
    execute: async () => {
      throw new Error("upstream 500");
    },
  };

  it("converts a throwing tool into an error result instead of crashing", async () => {
    const registry = new ToolRegistry({ retries: 1, backoffMs: 1 }).register(boom);
    const result = await registry.execute("boom", { x: "1" });

    expect(result.status).toBe("error");
    expect(result.error).toContain("upstream 500");
    expect(result.error).toContain("2 attempts");
  });

  it("rejects invalid args with a teaching message, without executing", async () => {
    const result = await defaultRegistry().execute("get_company_data", { company: 42 });

    expect(result.status).toBe("error");
    expect(result.error).toContain("companyName");
  });

  it("returns an error result for an unknown tool", async () => {
    const result = await defaultRegistry().execute("get_linkedin", {});

    expect(result.status).toBe("error");
    expect(result.error).toContain("Unknown tool");
  });

  it("serves the second identical call from cache", async () => {
    const registry = defaultRegistry();
    const args = { companyName: "Nimbus Health" };

    const first = await registry.execute("get_company_data", args);
    const second = await registry.execute("get_company_data", args);

    expect(first.cached).toBeUndefined();
    expect(second.cached).toBe(true);
    expect(second.data).toEqual(first.data);
  });

  it("marks unknown companies as empty (feeds dataGaps, not hallucinations)", async () => {
    const result = await defaultRegistry().execute("get_recent_news", {
      companyName: "Empresa Fantasma SL",
    });

    expect(result.status).toBe("empty");
    expect(result.data).toBeUndefined();
  });

  it("blocks a source after repeated empties and refuses to retry it", async () => {
    const memory = new SourceMemory();
    const registry = new ToolRegistry().register(makeSearchAlternativeSource(memory));
    const args = { source: "x", query: "ThirdWish" }; // x has no data → always empty

    const first = await registry.execute("search_alternative_source", args);
    const second = await registry.execute("search_alternative_source", args);
    const third = await registry.execute("search_alternative_source", args);

    expect(first.status).toBe("empty");
    expect(second.status).toBe("empty");
    expect(third.status).toBe("error"); // blocked after 2 failures
    expect(third.error).toContain("blocked");
    expect(memory.blocked()).toContain("x");
  });

  it("marks a source trusted once it returns useful data", async () => {
    const memory = new SourceMemory();
    const registry = new ToolRegistry().register(makeSearchAlternativeSource(memory));

    const result = await registry.execute("search_alternative_source", {
      source: "crunchbase",
      query: "Acme Robotics",
    });

    expect(result.status).toBe("ok");
    expect(memory.trusted()).toContain("crunchbase");
  });

  it("ask_user relays the operator's answer; empty answer becomes empty", async () => {
    const answered = new ToolRegistry().register(makeAskUser(cannedResponder("try forbes")));
    const silent = new ToolRegistry().register(makeAskUser(cannedResponder("   ")));

    const withAnswer = await answered.execute("ask_user", { question: "where else?" });
    const noAnswer = await silent.execute("ask_user", { question: "where else?" });

    expect(withAnswer.status).toBe("ok");
    expect(withAnswer.data).toEqual({ answer: "try forbes" });
    expect(noAnswer.status).toBe("empty");
  });

  it("times out slow tools and reports the timeout", async () => {
    const slow: Tool<{ x: string }> = {
      ...boom,
      name: "slow",
      execute: () => new Promise((r) => setTimeout(() => r({ status: "ok" }), 200)),
    };
    const registry = new ToolRegistry({ timeoutMs: 20, retries: 0 }).register(slow);

    const result = await registry.execute("slow", { x: "1" });

    expect(result.status).toBe("error");
    expect(result.error).toContain("timed out");
  });
});
