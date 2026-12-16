// Handlers for the public profile: four tools shaped around what a person
// asks, over the same Axiom API the developer profile wraps route by route.
//
// The server stays an adapter. It computes no benefit, holds no rule, and
// keeps nothing between calls. What it adds is a gate (only verified state
// and program pairs are answered), a refusal to give a number while a
// deciding fact is missing, and one result shape for every answer.

import { AxiomApiError } from "./axiom-client.js";
import type { AxiomApiClient, CalculateRequest } from "./axiom-client.js";
import {
  entriesFor,
  stateCode,
  toJurisdiction,
  type CoverageEntry
} from "./public-coverage.js";
import type { ToolResult } from "./tool-handlers.js";

export interface PublicToolContext {
  client: AxiomApiClient;
  coverage: readonly CoverageEntry[];
  /** Shared across requests when the deployment supplies one. */
  catalogCache?: CatalogCache;
}

export const CATALOG_TTL_MS = 5 * 60 * 1000;

/**
 * Keeps each state's facts catalog for a few minutes.
 *
 * An estimate reads the catalog and then calculates, so without this every
 * estimate costs two API calls. The catalog is public reference data, the
 * same for every caller; nothing about a household is ever held here. Only
 * successful reads are kept, so a failed read is tried again next time.
 */
export class CatalogCache {
  private readonly entries = new Map<string, { at: number; catalog: Catalog }>();

  constructor(
    private readonly ttlMs: number = CATALOG_TTL_MS,
    private readonly now: () => number = Date.now
  ) {}

  /** `key` names one catalog: a kind and a jurisdiction. */
  get(jurisdiction: string): Catalog | undefined {
    const entry = this.entries.get(jurisdiction);
    if (!entry) return undefined;
    if (this.now() - entry.at >= this.ttlMs) {
      this.entries.delete(jurisdiction);
      return undefined;
    }
    return entry.catalog;
  }

  set(jurisdiction: string, catalog: Catalog): void {
    // The request id names the read that filled the cache, not the request
    // being answered from it.
    const { request_id: _requestId, ...meta } = catalog.meta;
    this.entries.set(jurisdiction, { at: this.now(), catalog: { rows: catalog.rows, meta } });
  }
}

export const DISCLAIMER =
  "This is an estimate from published program rules, not a decision. Only the agency that runs the program decides eligibility and the amount.";

export const NOT_SUPPORTED_NOTE =
  "Not supported yet. This says nothing about eligibility: the rules for this state or program are not in this service.";

/** How many catalog facts or trace steps one answer lists before it counts the rest. */
export const FACT_LIST_LIMIT = 40;
export const SUMMARY_STEP_DEPTH = 2;
export const STEP_LIMIT = 120;

export interface HouseholdInput {
  state: string;
  month: string;
  people: Record<string, Record<string, unknown>>;
  unit?: Record<string, unknown>;
  unit_groups?: Record<string, Record<string, Record<string, unknown>>>;
  programs?: string[];
}

// ---------------------------------------------------------------------------
// check_coverage

export async function checkCoverage(
  context: PublicToolContext,
  input: { state?: string; program?: string }
): Promise<ToolResult> {
  const covered = coveredPairs(context.coverage);
  if (!input.state) {
    const wanted = input.program?.trim().toLowerCase();
    return answer({
      status: "coverage",
      covered: wanted ? covered.filter((pair) => pair.program === wanted) : covered,
      note:
        "Only these state and program pairs are answered. Anything else is not supported yet, which says nothing about eligibility."
    });
  }
  const jurisdiction = toJurisdiction(input.state);
  if (!jurisdiction) return invalid(`"${input.state}" is not a two-letter state code.`);
  const entries = entriesFor(
    context.coverage,
    jurisdiction,
    input.program ? [input.program] : undefined
  );
  if (entries.length === 0) {
    return answer({
      status: "not_supported",
      state: stateCode(jurisdiction),
      ...(input.program ? { program: input.program.toLowerCase() } : {}),
      note: NOT_SUPPORTED_NOTE,
      covered
    });
  }
  const catalog = await inputCatalog(context, jurisdiction);
  const mustAsk = new Set(entries.flatMap((entry) => entry.must_ask));
  const facts = describeFacts(catalog.rows, mustAsk);
  return answer({
    status: "supported",
    state: stateCode(jurisdiction),
    programs: entries.map((entry) => ({
      program: entry.program,
      name: entry.program_name,
      ...(entry.agency ? { agency: entry.agency } : {})
    })),
    household_shape:
      "Send `state`, `month` (YYYY-MM), `people` keyed by any ids you choose, and `unit` with the household's facts. Use the fact names below exactly; they differ by state.",
    facts_needed: facts.listed.filter((fact) => fact.required),
    facts_optional: facts.listed.filter((fact) => !fact.required),
    ...(facts.more > 0 ? { facts_not_listed: facts.more } : {}),
    // Today the API files every input under `us`, not under the state that
    // reads it, so a state's own list comes back empty. Saying so beats an
    // empty list that reads as "there is nothing else to ask".
    ...(catalog.rows.length === 0 && !catalog.error
      ? {
          facts_note:
            "Only the facts that must be asked are listed. The rules read more facts than these, and the list of them is not available for this state yet."
        }
      : {}),
    ...(catalog.error ? { catalog_error: catalog.error } : {}),
    rules: rulesStamp(catalog.meta)
  });
}

// ---------------------------------------------------------------------------
// estimate_benefits

export async function estimateBenefits(
  context: PublicToolContext,
  input: HouseholdInput
): Promise<ToolResult> {
  const prepared = await prepare(context, input);
  if ("result" in prepared) return prepared.result;
  const { entries, jurisdiction, body, catalog } = prepared;

  let response: unknown;
  try {
    response = await context.client.calculateHousehold(body);
  } catch (error) {
    return apiFailure(error);
  }
  const data = dataOf(response);
  const computed = rowsOf(data.computed);
  const citations = await citationsFor(context, jurisdiction, entries, computed);
  // One shape for every estimate, in the order a person needs it: the
  // amounts, what was assumed, which rules and as of when, where they come
  // from in law, and what to do next.
  return answer({
    status: "estimate",
    state: stateCode(jurisdiction),
    month: input.month,
    estimates: computed.map((row) => ({
      program: programOf(entries, row.variable),
      variable: row.variable,
      value: row.value,
      ...(typeof row.unit === "string" ? { unit: row.unit } : {})
    })),
    assumed: assumedFacts(catalog.rows, suppliedFactNames(input), inferredOf(data)),
    not_used: rowsOf(data.ignored_inputs),
    not_computed: rowsOf(data.unsupported),
    warnings: Array.isArray(data.warnings) ? data.warnings : [],
    rules: {
      // The rules in force for the month asked about, not for today.
      as_of: input.month,
      ...rulesStamp(metaOf(response)),
      served_by: servedBy(computed)
    },
    citations,
    next_step: nextStep(entries),
    disclaimer: DISCLAIMER
  });
}

// ---------------------------------------------------------------------------
// explain_calculation

export async function explainCalculation(
  context: PublicToolContext,
  input: HouseholdInput & { detail?: "summary" | "full" }
): Promise<ToolResult> {
  const prepared = await prepare(context, input);
  if ("result" in prepared) return prepared.result;
  const { jurisdiction, body } = prepared;

  let response: unknown;
  try {
    response = await context.client.calculateHousehold({ ...body, explain: true });
  } catch (error) {
    return apiFailure(error);
  }
  const data = dataOf(response);
  const explanation = isRecord(data.explanation) ? data.explanation : {};
  const maxDepth = input.detail === "full" ? Number.POSITIVE_INFINITY : SUMMARY_STEP_DEPTH;
  const trees = rowsOf(explanation.trees).map((tree) => {
    const steps: Step[] = [];
    let cut = 0;
    for (const root of rowsOf(tree.roots)) {
      cut += collectSteps(root, 0, maxDepth, steps);
    }
    return {
      variable: tree.variable,
      ...(typeof tree.unit === "string" ? { unit: tree.unit } : {}),
      steps,
      ...(cut > 0 ? { steps_not_listed: cut } : {})
    };
  });
  return answer({
    status: "explanation",
    state: stateCode(jurisdiction),
    month: input.month,
    detail: input.detail ?? "summary",
    how_to_read:
      "Each step is a rule the engine evaluated, a parameter it applied, or a fact it received, with the value it had. `depth` 0 is the result; deeper steps feed the step above them. `legal_id` is the citation.",
    trees,
    truncated: explanation.truncated === true,
    warnings: Array.isArray(data.warnings) ? data.warnings : [],
    rules: rulesStamp(metaOf(response)),
    disclaimer: DISCLAIMER
  });
}

// ---------------------------------------------------------------------------
// look_up_rule

export async function lookUpRule(
  context: PublicToolContext,
  input: { query?: string; rule_id?: string; state?: string }
): Promise<ToolResult> {
  if (!input.query && !input.rule_id) {
    return invalid("Send `query` (a question or keywords) or `rule_id`.");
  }
  const allowed = allowedJurisdictions(context.coverage);
  let jurisdiction: string | undefined;
  if (input.state) {
    const resolved = toJurisdiction(input.state);
    if (!resolved) return invalid(`"${input.state}" is not a two-letter state code.`);
    if (!allowed.has(resolved)) {
      return answer({
        status: "not_supported",
        state: stateCode(resolved),
        note: NOT_SUPPORTED_NOTE,
        covered: coveredPairs(context.coverage)
      });
    }
    jurisdiction = resolved;
  }

  try {
    if (input.rule_id) {
      const response = await context.client.getRule(input.rule_id, {});
      const rule = ruleOf(response);
      if (!allowed.has(String(rule.jurisdiction))) {
        return answer({ status: "not_supported", rule_id: input.rule_id, note: NOT_SUPPORTED_NOTE });
      }
      const sources = await context.client
        .getRuleSources(input.rule_id)
        .then((value) => rowsOf(dataOf(value).sources))
        .catch(() => []);
      return answer({
        status: "rule",
        rule: {
          ...summarizeRule(rule),
          summary: typeof rule.summary === "string" ? rule.summary : "",
          sources
        },
        rules: rulesStamp(metaOf(response))
      });
    }
    const response = await context.client.searchRules({
      query: input.query as string,
      ...(jurisdiction ? { jurisdiction } : {}),
      limit: 20
    });
    const results = rowsOf(dataOf(response).results);
    const served = results.filter((rule) => allowed.has(String(rule.jurisdiction)));
    return answer({
      status: "rules",
      query: input.query,
      results: served.slice(0, 8).map(summarizeRule),
      ...(results.length > served.length
        ? { not_served: results.length - served.length }
        : {}),
      note:
        served.length === 0
          ? "No rule in a supported state matched. Try other words, or check_coverage for what is supported."
          : "Call look_up_rule with a `rule_id` from these results for the rule text and sources.",
      rules: rulesStamp(metaOf(response))
    });
  } catch (error) {
    return apiFailure(error);
  }
}

// ---------------------------------------------------------------------------
// Shared gate for the two tools that take a household.

type Prepared =
  | { result: ToolResult }
  | {
      entries: CoverageEntry[];
      jurisdiction: string;
      body: CalculateRequest;
      catalog: Catalog;
    };

async function prepare(context: PublicToolContext, input: HouseholdInput): Promise<Prepared> {
  const jurisdiction = toJurisdiction(input.state ?? "");
  if (!jurisdiction) {
    return { result: invalid(`"${input.state}" is not a two-letter state code.`) };
  }
  const entries = entriesFor(context.coverage, jurisdiction, input.programs);
  if (entries.length === 0) {
    return {
      result: answer({
        status: "not_supported",
        state: stateCode(jurisdiction),
        ...(input.programs?.length ? { programs: input.programs } : {}),
        note: NOT_SUPPORTED_NOTE,
        covered: coveredPairs(context.coverage)
      })
    };
  }
  if (input.unit && input.unit_groups && Object.keys(input.unit_groups).length > 0) {
    return {
      result: invalid("Send `unit` for one household unit or `unit_groups` for several, not both.")
    };
  }

  const catalog = await inputCatalog(context, jurisdiction);
  const supplied = suppliedFactNames(input);
  const missing: Array<Record<string, unknown>> = [];
  if (!/^\d{4}-\d{2}$/.test(input.month ?? "")) {
    missing.push({ name: "month", ask: "Which month is the estimate for? Send it as YYYY-MM." });
  }
  if (!input.people || Object.keys(input.people).length === 0) {
    missing.push({
      name: "people",
      ask: "Who is in the household? Send one entry per person, even if it is empty."
    });
  }
  const byName = new Map(catalog.rows.map((row) => [String(row.name), row]));
  for (const name of new Set(entries.flatMap((entry) => entry.must_ask))) {
    if (supplied.has(name)) continue;
    const row = byName.get(name);
    missing.push({
      name,
      ...(row ? factDetail(row) : {})
    });
  }
  if (missing.length > 0) {
    return {
      result: answer({
        status: "needs_facts",
        state: stateCode(jurisdiction),
        missing,
        note:
          "No estimate yet: these facts decide the answer, so none of them is assumed. Ask the person for them, then call again with the same household plus the answers. A fact that is truly zero must be sent as 0.",
        ...(catalog.error ? { catalog_error: catalog.error } : {})
      })
    };
  }

  const body: CalculateRequest = {
    period: input.month,
    state: stateCode(jurisdiction),
    people: input.people,
    ...(input.unit_groups && Object.keys(input.unit_groups).length > 0
      ? input.unit_groups
      : { unit: input.unit ?? {} }),
    variables: [...new Set(entries.flatMap((entry) => entry.outputs))]
  };
  return { entries, jurisdiction, body, catalog };
}

// ---------------------------------------------------------------------------
// Shaping helpers. Exported for tests.

export function suppliedFactNames(input: HouseholdInput): Set<string> {
  const names = new Set<string>();
  for (const person of Object.values(input.people ?? {})) {
    if (isRecord(person)) for (const key of Object.keys(person)) names.add(key);
  }
  for (const key of Object.keys(input.unit ?? {})) names.add(key);
  for (const group of Object.values(input.unit_groups ?? {})) {
    if (!isRecord(group)) continue;
    for (const unit of Object.values(group)) {
      if (!isRecord(unit)) continue;
      for (const key of Object.keys(unit)) if (key !== "members") names.add(key);
    }
  }
  return names;
}

/**
 * What the estimate rests on that the person did not say.
 *
 * Two kinds. `inferred` is what the API says it worked out from the request
 * (who is in which unit). `defaults` are catalog inputs the request did not
 * carry: the rule package's own default stood in for each. The API does not
 * yet say which of them the calculation read, so the list is every one, by
 * name, and it is capped.
 */
export function assumedFacts(
  catalogRows: readonly Record<string, unknown>[],
  supplied: ReadonlySet<string>,
  inferred: unknown[]
) {
  const names = [
    ...new Set(
      catalogRows
        .filter(isNotAlias)
        .map((row) => String(row.name))
        .filter((name) => !supplied.has(name))
    )
  ].sort();
  return {
    inferred,
    defaults: {
      count: names.length,
      facts: names.slice(0, FACT_LIST_LIMIT),
      note:
        catalogRows.length === 0
          ? "The API lists no facts for this state, so which facts took a default is not known. Say in the answer that facts not asked about were assumed."
          : names.length === 0
            ? "Every fact the rules can read was supplied."
            : "These facts were not supplied, so the rule package's default stood in for each. Say so in the answer, and ask about any that could apply to this household."
    }
  };
}

export interface Step {
  depth: number;
  kind: string;
  variable?: unknown;
  value?: unknown;
  legal_id?: unknown;
  entity_id?: unknown;
}

/** Depth-first steps of one evaluation tree. Returns how many nodes it left out. */
export function collectSteps(
  node: Record<string, unknown>,
  depth: number,
  maxDepth: number,
  into: Step[]
): number {
  if (node.repeated === true || node.not_evaluated === true) return 0;
  if (depth > maxDepth || into.length >= STEP_LIMIT) return countNodes(node);
  into.push({
    depth,
    kind: String(node.kind),
    ...(node.variable !== undefined ? { variable: node.variable } : {}),
    ...(node.value !== undefined ? { value: node.value } : {}),
    ...(node.legal_id !== undefined ? { legal_id: node.legal_id } : {}),
    ...(typeof node.entity_id === "string" ? { entity_id: node.entity_id } : {})
  });
  let cut = 0;
  for (const child of rowsOf(node.children)) {
    cut += collectSteps(child, depth + 1, maxDepth, into);
  }
  return cut;
}

function countNodes(node: Record<string, unknown>): number {
  if (node.repeated === true || node.not_evaluated === true) return 0;
  return 1 + rowsOf(node.children).reduce((sum, child) => sum + countNodes(child), 0);
}

function describeFacts(rows: readonly Record<string, unknown>[], mustAsk: ReadonlySet<string>) {
  const described = rows
    .filter(isNotAlias)
    .map((row) => ({
      name: String(row.name),
      required: mustAsk.has(String(row.name)),
      ...factDetail(row)
    }))
    .sort((a, b) => Number(b.required) - Number(a.required) || a.name.localeCompare(b.name));
  const known = new Set(described.map((fact) => fact.name));
  // A must-ask fact the catalog does not list is still required.
  const unlisted = [...mustAsk]
    .filter((name) => !known.has(name))
    .map((name) => ({ name, required: true }));
  const all = [...unlisted, ...described];
  return { listed: all.slice(0, FACT_LIST_LIMIT), more: Math.max(0, all.length - FACT_LIST_LIMIT) };
}

/**
 * The API sends `alias_for: null` on a fact that is not an alias. Reading
 * only `undefined` as "not an alias" dropped every fact from the list.
 */
function isNotAlias(row: Record<string, unknown>): boolean {
  return row.alias_for === undefined || row.alias_for === null;
}

function factDetail(row: Record<string, unknown>) {
  return {
    // `entity` says whether the fact belongs to a person or to the unit.
    ...(typeof row.entity === "string" ? { entity: row.entity } : {}),
    ...(typeof row.dtype === "string" ? { type: row.dtype } : {}),
    ...(typeof row.period === "string" ? { period: row.period } : {}),
    ...(Array.isArray(row.values) ? { allowed_values: row.values } : {})
  };
}

export interface Catalog {
  rows: Record<string, unknown>[];
  meta: Record<string, unknown>;
  error?: string;
}

function inputCatalog(context: PublicToolContext, jurisdiction: string): Promise<Catalog> {
  return readCatalog(context, jurisdiction, "input");
}

/**
 * Where each amount comes from in law: the legal id of each output computed.
 *
 * Read from the catalog of outputs, which is cached like the facts catalog,
 * so a citation costs no API call on most estimates. An output with no legal
 * id in the catalog gets no citation; nothing is made up to fill the gap.
 */
async function citationsFor(
  context: PublicToolContext,
  jurisdiction: string,
  entries: readonly CoverageEntry[],
  computed: readonly Record<string, unknown>[]
) {
  const catalog = await readCatalog(context, jurisdiction, "output");
  const legalIds = new Map<string, string>();
  for (const row of catalog.rows) {
    if (typeof row.name === "string" && typeof row.legal_id === "string" && row.legal_id) {
      legalIds.set(row.name, row.legal_id);
    }
  }
  return computed.flatMap((row) => {
    const legalId = typeof row.variable === "string" ? legalIds.get(row.variable) : undefined;
    return legalId
      ? [{ program: programOf(entries, row.variable), variable: row.variable, legal_id: legalId }]
      : [];
  });
}

async function readCatalog(
  context: PublicToolContext,
  jurisdiction: string,
  kind: "input" | "output"
): Promise<Catalog> {
  const key = `${kind}:${jurisdiction}`;
  const cached = context.catalogCache?.get(key);
  if (cached) return cached;
  try {
    const response = await context.client.listVariables({ jurisdiction, kind, limit: 500 });
    const catalog = { rows: rowsOf(dataOf(response).variables), meta: metaOf(response) };
    context.catalogCache?.set(key, catalog);
    return catalog;
  } catch (error) {
    // The catalog describes facts; it does not decide the answer. A failed
    // read leaves the descriptions out and says so.
    return {
      rows: [],
      meta: {},
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

function coveredPairs(coverage: readonly CoverageEntry[]) {
  return coverage.map((entry) => ({
    state: stateCode(entry.jurisdiction),
    program: entry.program,
    name: entry.program_name
  }));
}

/** Federal rules sit under `us`; they are served once any state is covered. */
function allowedJurisdictions(coverage: readonly CoverageEntry[]): Set<string> {
  const allowed = new Set(coverage.map((entry) => entry.jurisdiction));
  if (allowed.size > 0) allowed.add("us");
  return allowed;
}

function programOf(entries: readonly CoverageEntry[], variable: unknown): string | null {
  return entries.find((entry) => entry.outputs.includes(String(variable)))?.program ?? null;
}

function nextStep(entries: readonly CoverageEntry[]) {
  const agencies = entries.flatMap((entry) =>
    entry.agency ? [{ program: entry.program, ...entry.agency }] : []
  );
  return {
    text:
      agencies.length > 0
        ? "To apply or to confirm the amount, contact the agency below."
        : "To apply or to confirm the amount, contact the state agency that runs the program.",
    ...(agencies.length > 0 ? { agencies } : {})
  };
}

function servedBy(computed: readonly Record<string, unknown>[]) {
  const seen = new Map<string, unknown>();
  for (const row of computed) {
    if (row.served_by !== undefined) seen.set(JSON.stringify(row.served_by), row.served_by);
  }
  return [...seen.values()];
}

function inferredOf(data: Record<string, unknown>): unknown[] {
  return rowsOf(data.native_request).flatMap((request) =>
    request.inferred === undefined ? [] : [request.inferred]
  );
}

function summarizeRule(rule: Record<string, unknown>) {
  return {
    id: rule.id,
    name: rule.name,
    citation: rule.citation_path,
    jurisdiction: rule.jurisdiction,
    program_id: rule.program_id,
    status: rule.status
  };
}

function ruleOf(response: unknown): Record<string, unknown> {
  const data = dataOf(response);
  return isRecord(data.rule) ? data.rule : data;
}

function rulesStamp(meta: Record<string, unknown>) {
  const certified = isRecord(meta.certified) ? meta.certified : {};
  return {
    ...(typeof meta.api_version === "string" ? { api_version: meta.api_version } : {}),
    ...(typeof certified.vintage === "string" ? { vintage: certified.vintage } : {}),
    ...(typeof meta.request_id === "string" ? { request_id: meta.request_id } : {})
  };
}

function dataOf(response: unknown): Record<string, unknown> {
  return isRecord(response) && isRecord(response.data) ? response.data : {};
}

function metaOf(response: unknown): Record<string, unknown> {
  return isRecord(response) && isRecord(response.meta) ? response.meta : {};
}

function rowsOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(message: string): ToolResult {
  return answer({ status: "invalid_request", message }, true);
}

function apiFailure(error: unknown): ToolResult {
  if (error instanceof AxiomApiError) {
    const body = isRecord(error.body) && isRecord(error.body.error) ? error.body.error : {};
    return answer(
      {
        status: "error",
        message:
          typeof body.message === "string"
            ? body.message
            : "The rules service could not answer this request.",
        ...(typeof body.code === "string" ? { code: body.code } : {}),
        http_status: error.status,
        ...(error.retryAfter === null ? {} : { retry_after: error.retryAfter }),
        note: "No estimate was produced. Do not give a number from memory in its place."
      },
      true
    );
  }
  throw error;
}

function answer(payload: Record<string, unknown>, isError = false): ToolResult {
  return {
    // Compact: a person-facing answer has a size budget, and the model reads
    // the structure either way.
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {})
  };
}
