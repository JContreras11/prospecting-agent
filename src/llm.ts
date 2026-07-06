/**
 * LLM layer. The agent speaks a small, provider-neutral protocol
 * (HistoryEntry / LLMResponse). Each client translates that protocol to its
 * provider's wire format, so swapping Claude for GPT is an env var change
 * (LLM_MODEL) — the agent never imports a vendor SDK.
 */
import OpenAI from "openai";

// ---------------------------------------------------------------------------
// Neutral protocol
// ---------------------------------------------------------------------------

export interface ToolCall {
  id: string;
  name: string;
  args: unknown;
}

/** What a tool looks like to the model: name + description + JSON Schema. */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type LLMResponse =
  | { type: "text"; text: string }
  | { type: "toolCalls"; calls: ToolCall[] };

/** Discriminated union — the agent's conversation, in its own vocabulary. */
export type HistoryEntry =
  | { kind: "userText"; text: string }
  | { kind: "assistantText"; text: string }
  | { kind: "assistantToolCalls"; calls: ToolCall[] }
  | {
      kind: "toolResults";
      results: { toolCallId: string; content: string; isError: boolean }[];
    };

export interface LLMClient {
  chat(
    system: string,
    history: HistoryEntry[],
    tools: ToolSpec[],
  ): Promise<LLMResponse>;
}

// ---------------------------------------------------------------------------
// FakeLLM: replays a script, ignoring the input. Makes the demo and the
// tests deterministic — no network, no API key, no flakiness.
// ---------------------------------------------------------------------------

export class FakeLLM implements LLMClient {
  private turn = 0;

  constructor(private readonly script: LLMResponse[]) {}

  async chat(): Promise<LLMResponse> {
    const response = this.script[this.turn++];
    if (!response) {
      throw new Error(`FakeLLM script exhausted after ${this.script.length} turns`);
    }
    return response;
  }
}

// ---------------------------------------------------------------------------
// OpenRouterClient: real inference through OpenRouter (OpenAI-compatible),
// so one client covers Claude, GPT, Gemini... — the model is just a slug.
// ---------------------------------------------------------------------------

type OpenAIMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;

export class OpenRouterClient implements LLMClient {
  private readonly client: OpenAI;

  constructor(
    private readonly model = process.env.LLM_MODEL ?? "anthropic/claude-sonnet-4.5",
    apiKey = process.env.OPENROUTER_API_KEY,
  ) {
    if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");
    this.client = new OpenAI({
      baseURL: "https://openrouter.ai/api/v1",
      apiKey,
      defaultHeaders: { "X-Title": "Prospecting Agent" },
    });
  }

  async chat(
    system: string,
    history: HistoryEntry[],
    tools: ToolSpec[],
  ): Promise<LLMResponse> {
    const response = await this.client.chat.completions.create({
      model: this.model,
      messages: [{ role: "system", content: system }, ...history.flatMap(toOpenAI)],
      tools: tools.map((t) => ({
        type: "function" as const,
        function: { name: t.name, description: t.description, parameters: t.parameters },
      })),
    });

    const message = response.choices[0]?.message;
    if (!message) throw new Error("OpenRouter returned no choices");

    if (message.tool_calls?.length) {
      return {
        type: "toolCalls",
        calls: message.tool_calls
          .filter((c) => c.type === "function")
          .map((c) => ({ id: c.id, name: c.function.name, args: parseArgs(c.function.arguments) })),
      };
    }
    return { type: "text", text: message.content ?? "" };
  }
}

/**
 * Real web search via OpenRouter's `:online` models (web-grounded answers).
 * Only needs OPENROUTER_API_KEY — no extra search-provider key. Returns a plain
 * text summary (bullet points + source URLs) the agent can read; empty string
 * when nothing useful is found. This is what turns `search_web` from a mock stub
 * into an actual internet search.
 */
export function makeOpenRouterWebSearch(
  model = process.env.LLM_MODEL ?? "anthropic/claude-sonnet-4.5",
  apiKey = process.env.OPENROUTER_API_KEY,
): (query: string) => Promise<string> {
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");
  const client = new OpenAI({
    baseURL: "https://openrouter.ai/api/v1",
    apiKey,
    defaultHeaders: { "X-Title": "Prospecting Agent" },
  });
  // `:online` enables OpenRouter's web plugin (real Google-backed search) for any model.
  const onlineModel = model.includes(":online") ? model : `${model}:online`;
  // General searcher: the caller (each tool) passes its own scoped instruction.
  return async (query: string): Promise<string> => {
    const res = await client.chat.completions.create({
      model: onlineModel,
      messages: [
        {
          role: "system",
          content:
            "You are a web research assistant. Search the web and answer with concise, " +
            "factual bullet points, each with a source URL. Do not speculate. If you " +
            "find nothing reliable, reply with exactly NONE.",
        },
        { role: "user", content: query },
      ],
    });
    const text = res.choices[0]?.message?.content?.trim() ?? "";
    return /^none$/i.test(text) ? "" : text;
  };
}

/** Neutral history → OpenAI wire format. Tool results fan out to N messages. */
function toOpenAI(entry: HistoryEntry): OpenAIMessage[] {
  switch (entry.kind) {
    case "userText":
      return [{ role: "user", content: entry.text }];
    case "assistantText":
      return [{ role: "assistant", content: entry.text }];
    case "assistantToolCalls":
      return [
        {
          role: "assistant",
          content: null,
          tool_calls: entry.calls.map((c) => ({
            id: c.id,
            type: "function" as const,
            function: { name: c.name, arguments: JSON.stringify(c.args) },
          })),
        },
      ];
    case "toolResults":
      return entry.results.map((r) => ({
        role: "tool" as const,
        tool_call_id: r.toolCallId,
        content: r.content,
      }));
  }
}

/**
 * Models occasionally emit malformed JSON in tool arguments. Instead of
 * crashing, surface the raw string — zod validation downstream will reject it
 * with a message the model can use to self-correct on the next turn.
 */
function parseArgs(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return { invalidJson: raw };
  }
}
