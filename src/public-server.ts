// The public profile: the server a person reaches by link, with no install
// and no API key of their own.
//
// It is a second face on the same adapter, not a second product. The
// developer profile (`createAxiomMcpServer`) mirrors the API route by route
// for people who build on it. This one offers four tools shaped around what
// someone asks, answers only for the state and program pairs the deployment
// lists as verified, and keeps nothing between calls.
//
// No resources and no prompts: some clients surface tools only, so anything
// a person needs has to be reachable as a tool.

import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { AxiomApiClient } from "./axiom-client.js";
import type { CoverageEntry } from "./public-coverage.js";
import {
  type CatalogCache,
  checkCoverage,
  estimateBenefits,
  explainCalculation,
  lookUpRule
} from "./public-tools.js";

const { version: packageVersion } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8")
) as { version: string };

// Every public tool only reads. A calculation is computed and returned;
// nothing about the household is stored.
const READ_ONLY = { readOnlyHint: true } as const;

const householdShape = {
  state: z
    .string()
    .min(2)
    .describe("Two-letter state code, e.g. CO."),
  month: z
    .string()
    .describe("The month the estimate is for, as YYYY-MM. Ask if the person has not said."),
  people: z
    .record(z.record(z.unknown()))
    .describe(
      "Everyone in the household, keyed by any ids you choose (e.g. `parent`, `child1`). An entry may be empty; who is in the household is itself a fact. Put per-person facts here."
    ),
  unit: z
    .record(z.unknown())
    .optional()
    .describe(
      "Facts about the household as one unit, such as income and housing costs, using the fact names check_coverage returns for this state. Everyone in `people` is treated as one unit."
    ),
  unit_groups: z
    .record(z.record(z.record(z.unknown())))
    .optional()
    .describe(
      "Only when the people form more than one unit. Keyed by the unit kind (e.g. `spm_units`), then by your own unit id; each unit lists `members` and its own facts. Not together with `unit`."
    ),
  programs: z
    .array(z.string())
    .optional()
    .describe("Limit the answer to these programs, e.g. [\"snap\"]. Leave out for every supported program in the state.")
};

export interface PublicServerOptions {
  coverage: readonly CoverageEntry[];
  /** Pass one cache to every server a deployment builds, so requests share it. */
  catalogCache?: CatalogCache;
}

export function createAxiomPublicServer(
  client: AxiomApiClient,
  options: PublicServerOptions
): McpServer {
  const server = new McpServer({ name: "axiom", version: packageVersion });
  const context = {
    client,
    coverage: options.coverage,
    catalogCache: options.catalogCache
  };

  server.registerTool(
    "check_coverage",
    {
      title: "Check what is covered",
      annotations: READ_ONLY,
      description:
        "Find out whether a state and benefit program are supported, and which facts an estimate needs. Call it first when someone names a state or a program, and before estimate_benefits to learn the fact names for that state — they differ by state. With no state it lists every supported state and program. A state that is not supported says nothing about whether the person is eligible.",
      inputSchema: {
        state: z.string().optional().describe("Two-letter state code, e.g. CO."),
        program: z.string().optional().describe("Program short name, e.g. snap.")
      }
    },
    async (input) => checkCoverage(context, input)
  );

  server.registerTool(
    "estimate_benefits",
    {
      title: "Estimate benefits for a household",
      annotations: READ_ONLY,
      description:
        "Estimate what one household could get from the supported programs in its state. If a fact that decides the answer is missing, it returns `needs_facts` with the questions to ask and no number — ask the person, then call again. An `estimate` lists the amounts, what was assumed, and where to apply. Always pass on the assumptions and that this is an estimate, not a decision. Never give an amount this tool did not return.",
      inputSchema: householdShape
    },
    async (input) => estimateBenefits(context, input)
  );

  server.registerTool(
    "explain_calculation",
    {
      title: "Explain how an estimate was calculated",
      annotations: READ_ONLY,
      description:
        "Show the steps behind an estimate: the rules applied, the parameter values used, and the facts they read, each with its citation. Send the same household you sent to estimate_benefits. Use it when someone asks why the amount is what it is, or wants to check it against policy. `detail: \"full\"` returns the whole trace.",
      inputSchema: {
        ...householdShape,
        detail: z
          .enum(["summary", "full"])
          .optional()
          .describe("`summary` (default) gives the main steps; `full` gives every step.")
      }
    },
    async (input) => explainCalculation(context, input)
  );

  server.registerTool(
    "look_up_rule",
    {
      title: "Look up a program rule",
      annotations: READ_ONLY,
      description:
        "Find what the rules say, without a household: for questions such as whether child care counts as a deduction. Send `query` to search, or a `rule_id` from an earlier result for that rule's text, citation, and sources. Rules are served for supported states only.",
      inputSchema: {
        query: z.string().min(2).optional().describe("A question or keywords."),
        rule_id: z.string().min(1).optional().describe("A rule id from an earlier result."),
        state: z.string().optional().describe("Two-letter state code to search within.")
      }
    },
    async (input) => lookUpRule(context, input)
  );

  return server;
}
