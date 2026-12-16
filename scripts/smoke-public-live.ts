// The public profile's four tools against the real API.
//
// The unit tests answer from responses written by hand, so they cannot say
// whether the API still answers in the shape this profile reads. This calls
// each tool once per state and prints what came back, cut short, so a
// changed shape is seen here before a person sees it.
//
// The coverage list is a fixture for this check: the states it asks about,
// not states anyone has verified.
//
//   AXIOM_API_BASE_URL=... AXIOM_API_KEY=... npx tsx scripts/smoke-public-live.ts

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AxiomApiClient } from "../src/axiom-client.js";
import type { CoverageEntry } from "../src/public-coverage.js";
import { createAxiomPublicServer } from "../src/public-server.js";
import { CatalogCache } from "../src/public-tools.js";

const baseUrl = process.env.AXIOM_API_BASE_URL || "https://api.axiom.org";
const apiKey = process.env.AXIOM_API_KEY || "";
if (!apiKey) throw new Error("AXIOM_API_KEY is required for the public profile smoke.");

const HOUSEHOLDS: Record<string, Record<string, number>> = {
  NY: { household_size: 2, snap_gross_monthly_income: 1200, shelter_costs: 900 },
  CO: { household_size: 3, snap_gross_monthly_income: 2000, shelter_costs: 300 },
  CA: {
    household_size: 2,
    snap_gross_monthly_earned_income: 1500,
    household_shelter_costs_incurred: 700
  }
};

const coverage: CoverageEntry[] = Object.entries(HOUSEHOLDS).map(([state, unit]) => ({
  jurisdiction: `us-${state.toLowerCase()}`,
  program: "snap",
  program_name: "SNAP (food assistance)",
  outputs: ["snap_benefit_amount"],
  must_ask: Object.keys(unit)
}));

const api = new AxiomApiClient({ baseUrl, apiKey });

// The catalog as the API sends it, before this profile reads it: when a
// facts list comes back empty, this says whether the API sent none or the
// profile dropped them.
for (const query of [
  { jurisdiction: "us-ny", kind: "input", limit: 3 },
  { jurisdiction: "us-ny", kind: "output", limit: 3 },
  { jurisdiction: "us-ny", limit: 3 },
  { kind: "input", limit: 3 },
  { q: "shelter_costs", limit: 5 }
]) {
  try {
    const raw = (await api.listVariables(query)) as { data?: Record<string, unknown> };
    const rows = Array.isArray(raw.data?.variables) ? raw.data.variables : [];
    console.log(
      `\n-- GET /v1/variables ${JSON.stringify(query)}: total ${String(raw.data?.total)}, ${rows.length} row(s)`
    );
    console.log(JSON.stringify(rows).slice(0, 1200));
  } catch (error) {
    console.log(`\n-- GET /v1/variables ${JSON.stringify(query)} failed: ${String(error)}`);
  }
}

const server = createAxiomPublicServer(api, {
  coverage,
  catalogCache: new CatalogCache()
});
const client = new Client({ name: "axiom-mcp-public-smoke", version: "0.1.0" });
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

const failures: string[] = [];

try {
  const all = await call("check_coverage", {});
  expect("check_coverage (no state)", all, "coverage");

  for (const [state, unit] of Object.entries(HOUSEHOLDS)) {
    const household = { state, month: "2026-01", people: { person_1: {} }, unit };

    const covered = await call("check_coverage", { state });
    expect(`check_coverage ${state}`, covered, "supported");
    // The first live run listed none: the catalog's `alias_for: null` was
    // read as an alias and every fact was dropped.
    if (list(covered.facts_optional).length === 0 && !covered.facts_note) {
      failures.push(`check_coverage ${state}: no optional facts, and no note that says why`);
    }
    if (covered.catalog_error) failures.push(`check_coverage ${state}: ${covered.catalog_error}`);

    const gate = await call("estimate_benefits", { ...household, unit: {} });
    expect(`estimate_benefits ${state} with no facts`, gate, "needs_facts");

    const estimate = await call("estimate_benefits", household);
    expect(`estimate_benefits ${state}`, estimate, "estimate");
    const first = list(estimate.estimates)[0] as Record<string, unknown> | undefined;
    if (typeof first?.value !== "number") {
      failures.push(`estimate_benefits ${state}: no numeric amount`);
    }
    if (list(estimate.citations).length === 0) {
      failures.push(`estimate_benefits ${state}: no citation`);
    }
    if (list(estimate.not_used).length > 0) {
      failures.push(`estimate_benefits ${state}: facts not used ${JSON.stringify(estimate.not_used)}`);
    }

    const explained = await call("explain_calculation", household);
    expect(`explain_calculation ${state}`, explained, "explanation");

    // Known gap: the API files every input under `us`, so a state's list
    // is empty. The estimate must then say so, not claim nothing was assumed.
    if (
      Number(estimate.assumed?.defaults?.count) === 0 &&
      !/assumed/.test(String(estimate.assumed?.defaults?.note))
    ) {
      failures.push(`estimate_benefits ${state}: nothing reported as assumed, and no note`);
    }
  }

  const search = await call("look_up_rule", { query: "SNAP standard deduction", state: "CO" });
  expect("look_up_rule (search)", search, "rules");
  const ruleId = (list(search.results)[0] as { id?: string } | undefined)?.id;
  if (ruleId) {
    const rule = await call("look_up_rule", { rule_id: ruleId });
    expect(`look_up_rule ${ruleId}`, rule, "rule");
  } else {
    failures.push("look_up_rule (search): no result with an id");
  }

  const texas = await call("estimate_benefits", {
    state: "TX",
    month: "2026-01",
    people: { person_1: {} },
    unit: HOUSEHOLDS.NY
  });
  expect("estimate_benefits TX", texas, "not_supported");
} finally {
  await client.close();
  await server.close();
}

if (failures.length > 0) {
  console.log(`\n${failures.length} finding(s):`);
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exit(1);
}
console.log("\nPublic profile smoke passed.");

async function call(name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text?: string }>)
    .map((part) => part.text ?? "")
    .join("");
  let data: Record<string, any>;
  try {
    data = JSON.parse(text);
  } catch {
    data = { status: "unparsed", text };
  }
  console.log(`\n== ${name} ${JSON.stringify(args).slice(0, 160)}`);
  console.log(`${text.length} characters${result.isError ? " (isError)" : ""}`);
  console.log(text.slice(0, 1800));
  return data;
}

function expect(label: string, data: Record<string, any>, status: string): void {
  if (data.status !== status) {
    failures.push(`${label}: status ${String(data.status)}, expected ${status}`);
  }
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
