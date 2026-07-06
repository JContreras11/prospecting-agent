/**
 * Contracts shared by every layer. This is the only file the agent, the
 * tools and the LLM clients all depend on — everything else points inward.
 */
import { z } from "zod";

// ---------------------------------------------------------------------------
// Dossier: the agent's final deliverable. Also exposed to the LLM as the
// JSON Schema of the `submit_dossier` tool, so the model can only "answer"
// with data that validates against this.
// ---------------------------------------------------------------------------

export const DossierSchema = z.object({
  companyName: z.string().describe("Company the dossier is about"),
  basicData: z.object({
    description: z.string().describe("What the company does, 1-3 sentences"),
    sector: z.string(),
    estimatedSize: z.string().describe('e.g. "200-500 employees" or "unknown"'),
    location: z.string(),
  }),
  buyingSignals: z
    .array(
      z.object({
        signal: z.string().describe("The buying signal, e.g. a funding round"),
        source: z.string().describe("Where it was found (tool + article/url)"),
      }),
    )
    .describe("Only signals backed by tool results. Empty array if none."),
  scoring: z.object({
    score: z.number().int().min(1).max(10),
    justification: z.string().describe("Why this score, citing the evidence"),
  }),
  recommendation: z
    .string()
    .describe("Suggested angle for the first sales contact"),
  dataGaps: z
    .array(z.string())
    .describe("Information that could NOT be obtained (empty/failed tools)"),
});

export type Dossier = z.infer<typeof DossierSchema>;

// ---------------------------------------------------------------------------
// ToolResult: the ONLY thing a tool execution can produce. Tools never throw
// past the registry — failures become { status: "error" } so the agent can
// degrade gracefully instead of crashing.
// ---------------------------------------------------------------------------

export type ToolStatus = "ok" | "empty" | "error";

export interface ToolResult {
  status: ToolStatus;
  /** Present when status is "ok". */
  data?: unknown;
  /** Present when status is "error". Written to teach the model to correct itself. */
  error?: string;
  /** True when served from the registry cache. */
  cached?: boolean;
}

/** Structured, injectable logging: (event, context) — no console coupling. */
export type Logger = (event: string, ctx?: Record<string, unknown>) => void;
