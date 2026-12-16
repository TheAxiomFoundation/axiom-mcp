import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { AxiomApiClient } from "../src/axiom-client.js";
import {
  CoverageError,
  loadCoverageFile,
  parseCoverage,
  toJurisdiction
} from "../src/public-coverage.js";
import { createAxiomPublicServer } from "../src/public-server.js";
import {
  assumedFacts,
  CatalogCache,
  collectSteps,
  type Step
} from "../src/public-tools.js";

const COVERAGE = parseCoverage([
  {
    jurisdiction: "us-co",
    program: "snap",
    program_name: "SNAP (food assistance)",
    outputs: ["snap_benefit_amount"],
    must_ask: ["snap_gross_monthly_income"],
    agency: { name: "Colorado Department of Human Services", url: "https://example.test/co" }
  }
]);

const CATALOG = [
  { name: "snap_gross_monthly_income", kind: "input", entity: "spm_unit", dtype: "Money", period: "Month", jurisdiction: "us-co", alias_for: null },
  { name: "shelter_costs", kind: "input", entity: "spm_unit", dtype: "Money", period: "Month", jurisdiction: "us-co", alias_for: null },
  { name: "age", kind: "input", entity: "person", dtype: "Integer", period: "Month", jurisdiction: "us-co", alias_for: null },
  { name: "rent", kind: "input", jurisdiction: "us-co", alias_for: "shelter_costs" }
];

interface Call {
  path: string;
  body: unknown;
}

async function connect(
  coverage = COVERAGE,
  respond?: (path: string, body: unknown) => Response | undefined,
  catalogCache?: CatalogCache
) {
  const calls: Call[] = [];
  const apiClient = new AxiomApiClient({
    baseUrl: "https://api.example.test",
    fetchImpl: async (url, init) => {
      const path = String(url).replace("https://api.example.test", "");
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ path, body });
      const custom = respond?.(path, body);
      if (custom) return custom;
      const meta = { request_id: "req-1", api_version: "0.1.0", environment: "local" };
      if (path.startsWith("/v1/variables") && path.includes("kind=output")) {
        return Response.json({
          status: "ok",
          data: {
            total: 2,
            offset: 0,
            variables: [
              { name: "snap_benefit_amount", kind: "output", legal_id: "us-co/snap/benefit" },
              { name: "snap_eligible", kind: "output", legal_id: null }
            ]
          },
          meta
        });
      }
      if (path.startsWith("/v1/variables")) {
        return Response.json({ status: "ok", data: { total: 4, offset: 0, variables: CATALOG }, meta });
      }
      if (path === "/v1/calculate") {
        return Response.json({
          status: "ok",
          data: {
            period: "2026-12",
            jurisdiction: "us-co",
            computed: [
              {
                variable: "snap_benefit_amount",
                value: 412,
                served_by: { kind: "package", program_id: "co-snap" }
              }
            ],
            unsupported: [],
            ignored_inputs: [{ field: "people.parent.agee", reason: "not sent to the engine; closest input: age" }],
            native_request: [{ inferred: { unit_members: ["parent", "child"] } }],
            instance_ids: {},
            warnings: [],
            ...(body?.explain
              ? {
                  explanation: {
                    trees: [
                      {
                        variable: "snap_benefit_amount",
                        roots: [
                          {
                            kind: "rule",
                            variable: "snap_benefit_amount",
                            value: 412,
                            legal_id: "us-co:snap#benefit",
                            children: [
                              {
                                kind: "rule",
                                variable: "net_income",
                                value: 900,
                                legal_id: "us-co:snap#net",
                                children: [
                                  {
                                    kind: "input",
                                    variable: "snap_gross_monthly_income",
                                    value: 2000,
                                    children: [
                                      { kind: "parameter", variable: "deep", value: 1, children: [] }
                                    ]
                                  },
                                  { kind: "rule", variable: "skipped", not_evaluated: true, children: [] }
                                ]
                              },
                              { kind: "parameter", variable: "max_allotment", value: 785, children: [] }
                            ]
                          }
                        ]
                      }
                    ],
                    node_count: 5,
                    node_limit: 2000,
                    truncated: false,
                    parameters_included: true,
                    inputs_included: true
                  }
                }
              : {})
          },
          meta
        });
      }
      if (path === "/v1/search") {
        return Response.json({
          status: "ok",
          data: {
            query: body.query,
            results: [
              { id: "us-co.snap_dependent_care", name: "Dependent care deduction", citation_path: "us-co/snap/dependent-care", jurisdiction: "us-co", program_id: "co-snap", status: "encoded" },
              { id: "us-az.snap_dependent_care", name: "Dependent care deduction", citation_path: "us-az/snap/dependent-care", jurisdiction: "us-az", program_id: "az-snap", status: "encoded" }
            ]
          },
          meta
        });
      }
      if (path.endsWith("/sources")) {
        return Response.json({ status: "ok", data: { sources: [{ title: "10 CCR 2506-1", url: "https://example.test/ccr" }] }, meta });
      }
      if (path.startsWith("/v1/rules/us-az")) {
        return Response.json({ status: "ok", data: { id: "us-az.snap_dependent_care", jurisdiction: "us-az", summary: "AZ text" }, meta });
      }
      if (path.startsWith("/v1/rules/")) {
        return Response.json({
          status: "ok",
          data: { id: "us-co.snap_dependent_care", name: "Dependent care deduction", citation_path: "us-co/snap/dependent-care", jurisdiction: "us-co", program_id: "co-snap", status: "encoded", summary: "Dependent care costs are deducted." },
          meta
        });
      }
      return Response.json({ status: "ok", data: {}, meta });
    }
  });
  const server = createAxiomPublicServer(apiClient, { coverage, catalogCache });
  const client = new Client({ name: "test-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return {
      isError: result.isError === true,
      data: result.structuredContent as Record<string, any>
    };
  };
  const close = async () => {
    await client.close();
    await server.close();
  };
  return { client, call, calls, close };
}

const HOUSEHOLD = {
  state: "CO",
  month: "2026-12",
  people: { parent: {}, child: {} },
  unit: { snap_gross_monthly_income: 2000 }
};

describe("public profile", () => {
  it("offers four read-only tools and nothing from the developer profile", async () => {
    const { client, close } = await connect();
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        "check_coverage",
        "estimate_benefits",
        "explain_calculation",
        "look_up_rule"
      ]);
      for (const tool of tools) {
        expect(tool.title).toBeTruthy();
        expect(tool.annotations?.readOnlyHint).toBe(true);
      }
      // Some clients surface tools only, so nothing may depend on a prompt
      // or a resource.
      expect(client.getServerCapabilities()?.prompts).toBeUndefined();
      expect(client.getServerCapabilities()?.resources).toBeUndefined();
    } finally {
      await close();
    }
  });

  it("covers nothing when no coverage is configured", async () => {
    const { call, calls, close } = await connect([]);
    try {
      const coverage = await call("check_coverage", {});
      expect(coverage.data.covered).toEqual([]);
      const estimate = await call("estimate_benefits", HOUSEHOLD);
      expect(estimate.data.status).toBe("not_supported");
      const rules = await call("look_up_rule", { query: "dependent care" });
      expect(rules.data.results).toEqual([]);
      // No calculation reaches the API for an uncovered state.
      expect(calls.some((entry) => entry.path === "/v1/calculate")).toBe(false);
    } finally {
      await close();
    }
  });

  it("says an uncovered state is not supported, not that the person is ineligible", async () => {
    const { call, calls, close } = await connect();
    try {
      for (const tool of ["check_coverage", "estimate_benefits", "explain_calculation"]) {
        const { data, isError } = await call(tool, { ...HOUSEHOLD, state: "AZ" });
        expect(data.status).toBe("not_supported");
        expect(data.note).toMatch(/says nothing about eligibility/);
        expect(data.covered).toEqual([
          { state: "CO", program: "snap", name: "SNAP (food assistance)" }
        ]);
        expect(isError).toBe(false);
      }
      expect(calls).toEqual([]);
    } finally {
      await close();
    }
  });

  it("lists the facts an estimate needs, required ones first, aliases left out", async () => {
    const { call, close } = await connect();
    try {
      const { data } = await call("check_coverage", { state: "co", program: "SNAP" });
      expect(data.status).toBe("supported");
      expect(data.programs[0].agency.name).toBe("Colorado Department of Human Services");
      expect(data.facts_needed).toEqual([
        { name: "snap_gross_monthly_income", required: true, entity: "spm_unit", type: "Money", period: "Month" }
      ]);
      expect(data.facts_optional.map((fact: any) => fact.name)).toEqual(["age", "shelter_costs"]);
      expect(data.facts_optional.find((fact: any) => fact.name === "age").entity).toBe("person");
    } finally {
      await close();
    }
  });

  it("gives no number while a deciding fact is missing", async () => {
    const { call, calls, close } = await connect();
    try {
      const { data } = await call("estimate_benefits", {
        state: "CO",
        month: "December",
        people: {},
        unit: { shelter_costs: 900 }
      });
      expect(data.status).toBe("needs_facts");
      expect(data.missing.map((fact: any) => fact.name)).toEqual([
        "month",
        "people",
        "snap_gross_monthly_income"
      ]);
      expect(data.missing[2].entity).toBe("spm_unit");
      expect(data.estimates).toBeUndefined();
      expect(calls.some((entry) => entry.path === "/v1/calculate")).toBe(false);
    } finally {
      await close();
    }
  });

  it("counts a fact sent as zero as supplied", async () => {
    const { call, close } = await connect();
    try {
      const { data } = await call("estimate_benefits", {
        ...HOUSEHOLD,
        unit: { snap_gross_monthly_income: 0 }
      });
      expect(data.status).toBe("estimate");
    } finally {
      await close();
    }
  });

  it("returns an estimate with what was assumed, what was not used, and where to apply", async () => {
    const { call, calls, close } = await connect();
    try {
      const { data, isError } = await call("estimate_benefits", HOUSEHOLD);
      expect(isError).toBe(false);
      expect(data.status).toBe("estimate");
      expect(data.estimates).toEqual([
        { program: "snap", variable: "snap_benefit_amount", value: 412 }
      ]);
      expect(data.assumed.inferred).toEqual([{ unit_members: ["parent", "child"] }]);
      // `rent` is an alias and `snap_gross_monthly_income` was supplied.
      expect(data.assumed.defaults.facts).toEqual(["age", "shelter_costs"]);
      expect(data.assumed.defaults.count).toBe(2);
      expect(data.not_used).toHaveLength(1);
      expect(data.next_step.agencies[0].name).toBe("Colorado Department of Human Services");
      expect(data.rules.served_by).toEqual([{ kind: "package", program_id: "co-snap" }]);
      expect(data.rules.as_of).toBe("2026-12");
      expect(data.citations).toEqual([
        { program: "snap", variable: "snap_benefit_amount", legal_id: "us-co/snap/benefit" }
      ]);
      expect(data.disclaimer).toMatch(/estimate/);

      const sent = calls.find((entry) => entry.path === "/v1/calculate")?.body;
      expect(sent).toEqual({
        period: "2026-12",
        state: "CO",
        people: { parent: {}, child: {} },
        unit: { snap_gross_monthly_income: 2000 },
        variables: ["snap_benefit_amount"]
      });
    } finally {
      await close();
    }
  });

  it("sends unit groups in the API's own shape", async () => {
    const { call, calls, close } = await connect();
    try {
      const groups = {
        spm_units: {
          family: { members: ["parent", "child"], snap_gross_monthly_income: 2000 }
        }
      };
      const { data } = await call("estimate_benefits", {
        state: "CO",
        month: "2026-12",
        people: { parent: {}, child: {} },
        unit_groups: groups
      });
      expect(data.status).toBe("estimate");
      const sent = calls.find((entry) => entry.path === "/v1/calculate")?.body as any;
      expect(sent.spm_units).toEqual(groups.spm_units);
      expect(sent.unit).toBeUndefined();

      const both = await call("estimate_benefits", { ...HOUSEHOLD, unit_groups: groups });
      expect(both.data.status).toBe("invalid_request");
    } finally {
      await close();
    }
  });

  it("explains a calculation as steps, short by default and whole on request", async () => {
    const { call, calls, close } = await connect();
    try {
      const summary = await call("explain_calculation", HOUSEHOLD);
      expect(summary.data.status).toBe("explanation");
      const steps = summary.data.trees[0].steps;
      expect(steps.map((step: any) => [step.depth, step.variable])).toEqual([
        [0, "snap_benefit_amount"],
        [1, "net_income"],
        [2, "snap_gross_monthly_income"],
        [1, "max_allotment"]
      ]);
      expect(steps[0].legal_id).toBe("us-co:snap#benefit");
      expect(summary.data.trees[0].steps_not_listed).toBe(1);
      expect((calls.find((entry) => entry.path === "/v1/calculate")?.body as any).explain).toBe(true);

      const full = await call("explain_calculation", { ...HOUSEHOLD, detail: "full" });
      expect(full.data.trees[0].steps).toHaveLength(5);
      expect(full.data.trees[0].steps_not_listed).toBeUndefined();
    } finally {
      await close();
    }
  });

  it("searches rules in supported states only", async () => {
    const { call, close } = await connect();
    try {
      const { data } = await call("look_up_rule", { query: "dependent care" });
      expect(data.status).toBe("rules");
      expect(data.results.map((rule: any) => rule.id)).toEqual(["us-co.snap_dependent_care"]);
      expect(data.not_served).toBe(1);

      const uncovered = await call("look_up_rule", { query: "dependent care", state: "AZ" });
      expect(uncovered.data.status).toBe("not_supported");

      const neither = await call("look_up_rule", {});
      expect(neither.data.status).toBe("invalid_request");
      expect(neither.isError).toBe(true);
    } finally {
      await close();
    }
  });

  it("reads one rule with its sources, and refuses one from an unsupported state", async () => {
    const { call, close } = await connect();
    try {
      const { data } = await call("look_up_rule", { rule_id: "us-co.snap_dependent_care" });
      expect(data.status).toBe("rule");
      expect(data.rule.summary).toBe("Dependent care costs are deducted.");
      expect(data.rule.citation).toBe("us-co/snap/dependent-care");
      expect(data.rule.sources).toEqual([{ title: "10 CCR 2506-1", url: "https://example.test/ccr" }]);

      const other = await call("look_up_rule", { rule_id: "us-az.snap_dependent_care" });
      expect(other.data.status).toBe("not_supported");
      expect(JSON.stringify(other.data)).not.toContain("AZ text");
    } finally {
      await close();
    }
  });

  it("reports an API failure as an error with no number", async () => {
    const { call, close } = await connect(COVERAGE, (path) =>
      path === "/v1/calculate"
        ? Response.json(
            { status: "error", error: { code: "rate_limited", message: "Too many requests." } },
            { status: 429, headers: { "retry-after": "120" } }
          )
        : undefined
    );
    try {
      const { data, isError } = await call("estimate_benefits", HOUSEHOLD);
      expect(isError).toBe(true);
      expect(data.status).toBe("error");
      expect(data.code).toBe("rate_limited");
      expect(data.retry_after).toBe("120");
      expect(data.estimates).toBeUndefined();
    } finally {
      await close();
    }
  });

  it("still answers when the facts catalog cannot be read", async () => {
    const { call, close } = await connect(COVERAGE, (path) =>
      path.startsWith("/v1/variables")
        ? Response.json({ status: "error", error: {} }, { status: 500 })
        : undefined
    );
    try {
      const { data } = await call("estimate_benefits", HOUSEHOLD);
      expect(data.status).toBe("estimate");
      expect(data.assumed.defaults.count).toBe(0);
      // With no catalog the answer must not claim that nothing was assumed.
      expect(data.assumed.defaults.note).toMatch(/not known/);
      // No catalog, no citation: none is made up.
      expect(data.citations).toEqual([]);
      const coverage = await call("check_coverage", { state: "CO" });
      // The must-ask fact is listed even with no catalog row to describe it.
      expect(coverage.data.facts_needed).toEqual([
        { name: "snap_gross_monthly_income", required: true }
      ]);
      expect(coverage.data.catalog_error).toMatch(/HTTP 500/);
    } finally {
      await close();
    }
  });
});

describe("facts catalog cache", () => {
  it("reads the catalog once for several estimates, and again when it expires", async () => {
    let now = 0;
    const cache = new CatalogCache(1000, () => now);
    const { call, calls, close } = await connect(COVERAGE, undefined, cache);
    const catalogReads = () => calls.filter((entry) => entry.path.includes("kind=input")).length;
    const citationReads = () => calls.filter((entry) => entry.path.includes("kind=output")).length;
    try {
      await call("estimate_benefits", HOUSEHOLD);
      await call("estimate_benefits", HOUSEHOLD);
      const coverage = await call("check_coverage", { state: "CO" });
      expect(catalogReads()).toBe(1);
      expect(citationReads()).toBe(1);
      // A cached catalog does not pass off an old request id as this one's.
      expect(coverage.data.rules.request_id).toBeUndefined();
      expect(coverage.data.rules.api_version).toBe("0.1.0");
      now = 1000;
      await call("estimate_benefits", HOUSEHOLD);
      expect(catalogReads()).toBe(2);
    } finally {
      await close();
    }
  });

  it("does not keep a failed read", async () => {
    let fail = true;
    const cache = new CatalogCache();
    const { call, calls, close } = await connect(
      COVERAGE,
      (path) =>
        fail && path.startsWith("/v1/variables")
          ? Response.json({ status: "error", error: {} }, { status: 500 })
          : undefined,
      cache
    );
    try {
      const first = await call("check_coverage", { state: "CO" });
      expect(first.data.catalog_error).toBeTruthy();
      fail = false;
      const second = await call("check_coverage", { state: "CO" });
      expect(second.data.catalog_error).toBeUndefined();
      expect(second.data.facts_optional.length).toBeGreaterThan(0);
      expect(calls.filter((entry) => entry.path.startsWith("/v1/variables"))).toHaveLength(2);
    } finally {
      await close();
    }
  });
});

describe("public coverage", () => {
  it("reads every spelling of a state", () => {
    expect(toJurisdiction("CO")).toBe("us-co");
    expect(toJurisdiction(" co ")).toBe("us-co");
    expect(toJurisdiction("us-CO")).toBe("us-co");
    expect(toJurisdiction("Colorado")).toBeNull();
  });

  it("refuses a malformed coverage file by naming the field", () => {
    expect(() => parseCoverage({})).toThrow(CoverageError);
    expect(() => parseCoverage([{ jurisdiction: "CO", program: "snap", outputs: ["x"] }])).toThrow(
      /entry 0\.jurisdiction/
    );
    expect(() => parseCoverage([{ jurisdiction: "us-co", program: "snap", outputs: [] }])).toThrow(
      /at least one variable/
    );
    expect(parseCoverage([{ jurisdiction: "US-CO", program: "SNAP", outputs: ["x"] }])[0]).toEqual({
      jurisdiction: "us-co",
      program: "snap",
      program_name: "SNAP",
      outputs: ["x"],
      must_ask: []
    });
  });
  it("loads the example coverage file the docs point at", () => {
    const entries = loadCoverageFile(
      fileURLToPath(new URL("../examples/coverage.example.json", import.meta.url))
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.must_ask.length).toBeGreaterThan(0);
    expect(() => loadCoverageFile("/nonexistent/coverage.json")).toThrow(CoverageError);
  });
});

describe("public shaping helpers", () => {
  it("caps the list of defaulted facts and keeps the count", () => {
    const rows = Array.from({ length: 60 }, (_, index) => ({
      name: `fact_${String(index).padStart(2, "0")}`
    }));
    const assumed = assumedFacts(rows, new Set(["fact_00"]), []);
    expect(assumed.defaults.count).toBe(59);
    expect(assumed.defaults.facts).toHaveLength(40);
    expect(assumed.defaults.facts[0]).toBe("fact_01");
  });

  it("leaves repeated and unevaluated nodes out of the steps", () => {
    const steps: Step[] = [];
    const cut = collectSteps(
      {
        kind: "rule",
        variable: "a",
        value: 1,
        children: [
          { kind: "rule", variable: "b", repeated: true, children: [] },
          { kind: "rule", variable: "c", not_evaluated: true, children: [] },
          { kind: "input", variable: "d", value: 2, entity_id: "person:1:1", children: [] }
        ]
      },
      0,
      5,
      steps
    );
    expect(cut).toBe(0);
    expect(steps).toEqual([
      { depth: 0, kind: "rule", variable: "a", value: 1 },
      { depth: 1, kind: "input", variable: "d", value: 2, entity_id: "person:1:1" }
    ]);
  });
});
