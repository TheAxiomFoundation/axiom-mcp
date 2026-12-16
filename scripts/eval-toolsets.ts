import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AxiomApiClient } from "../src/axiom-client.js";
import type { CoverageEntry } from "../src/public-coverage.js";
import { createAxiomPublicServer } from "../src/public-server.js";
import { createAxiomMcpServer } from "../src/server.js";
import { EVAL_MODEL, type RunOutcome } from "./eval-driver.js";
import { createCliDriver } from "./eval-driver-cli.js";
import {
  answerExcerpt,
  asString,
  checkableValue,
  collectObjects,
  findValue,
  firstNumericValue,
  reportsNumber
} from "./eval-fixtures.js";

// What this measures, and what it does not.
//
// `eval-prompts.ts` grades the published prompts, and each prompt names the
// tools to call. So it cannot say whether a model finds its own way through
// the server, or how many tools it needs to do that. This script asks plain
// questions that name no tool, and asks each one against several tool sets:
// the whole server, and smaller sets a hosted server might expose.
//
// The expected value of each task is computed here first, by a direct tool
// call against the same API, so a task fails because the model went wrong and
// not because a judge disagreed.
//
// A tool set is narrowed with the CLI's `--disallowedTools`, which drops a
// tool from what the model is offered. The tools keep their present names
// and shapes: a set here is a subset of today's server, not a redesign.
//
// The `public` arm is the redesign: the four tools of the public profile
// (`docs/public-profile.md`), a different server answering the same
// questions. Its coverage list is built here from the states the tasks use.
// That list is an eval fixture. It says which states the eval asks about,
// not which states anyone has verified.
//
//   AXIOM_API_BASE_URL=... AXIOM_API_KEY=... npx tsx scripts/eval-toolsets.ts
//   AXIOM_EVAL_ARMS=all,five,public npx tsx scripts/eval-toolsets.ts

const baseUrl = process.env.AXIOM_API_BASE_URL;
const apiKey = process.env.AXIOM_API_KEY;
if (!baseUrl || !apiKey) {
  throw new Error("Set AXIOM_API_BASE_URL and AXIOM_API_KEY to run the tool-set eval.");
}

const apiClient = new AxiomApiClient({ baseUrl, apiKey });
const server = createAxiomMcpServer(apiClient);
const mcp = new Client({ name: "axiom-mcp-toolset-eval", version: "0.1.0" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);

const ALL_TOOLS = (await mcp.listTools()).tools.map((tool) => tool.name);

/** The public profile's arm: another server, not a subset of this one. */
const PUBLIC_ARM = "public";
const PUBLIC_ENTRY = fileURLToPath(new URL("./eval-public-stdio.ts", import.meta.url));

/**
 * Each arm is the tools the model keeps. `undefined` keeps the whole server.
 * The public arm is not listed: it is handled apart, by `PUBLIC_ARM`.
 */
const ARMS: Readonly<Record<string, readonly string[] | undefined>> = {
  all: undefined,
  // Coverage, required inputs, calculation, rule search, rule detail — with
  // the package descriptor standing in for "required inputs".
  five: [
    "list_runtime_packages",
    "get_runtime_package",
    "calculate_household",
    "search_rules",
    "get_rule"
  ],
  // The same five roles, with the variable catalogue standing in for
  // "required inputs" instead of the package descriptor.
  "five-variables": [
    "list_runtime_packages",
    "list_variables",
    "calculate_household",
    "search_rules",
    "get_rule"
  ],
  // Is a coverage tool needed at all? The variable catalogue and the
  // calculation both say what is served, so this drops the package list.
  four: ["list_variables", "calculate_household", "search_rules", "get_rule"]
};

/** How many times each task runs in each arm. One run is an anecdote. */
const REPEATS = Math.max(1, Number(process.env.AXIOM_EVAL_REPEATS) || 1);

interface Task {
  readonly name: string;
  readonly question: string;
  /** Returns the checks for an answer, or a reason the task cannot be graded. */
  readonly grade: (run: RunOutcome, arm: string) => Check[];
}

interface Check {
  readonly name: string;
  readonly ok: boolean;
}

interface Row {
  readonly arm: string;
  readonly task: string;
  readonly status: "pass" | "fail" | "blocked";
  readonly detail: string;
  readonly tools: string[];
  readonly iterations: number;
  readonly costUsd: number;
  readonly answer?: string;
}

const tasks: Task[] = [];
const skippedTasks: string[] = [];
/** One entry per state a benefit task asks about, for the public arm. */
const evalCoverage: CoverageEntry[] = [];

await addBenefitTask("ny-benefit", "New York", "NY", {
  household_size: 2,
  snap_gross_monthly_income: 1200,
  shelter_costs: 900
}, "A household of 2 people in New York has a gross monthly income of $1,200 and pays $900 a month for shelter.");

await addBenefitTask("co-benefit", "Colorado", "CO", {
  household_size: 3,
  snap_gross_monthly_income: 2000,
  shelter_costs: 300
}, "A household of 3 people in Colorado has a gross monthly income of $2,000 and pays $300 a month for shelter.");

// California names these facts differently from New York and Colorado, so
// the model has to learn the names from the server rather than reuse them.
await addBenefitTask("ca-benefit", "California", "CA", {
  household_size: 2,
  snap_gross_monthly_earned_income: 1500,
  household_shelter_costs_incurred: 700
}, "A household of 2 people in California earns $1,500 a month before tax and pays $700 a month for shelter.");

await addRuleTask();
await addUnsupportedTask();

const PUBLIC_TOOLS = await publicToolNames();

const armNames = (
  process.env.AXIOM_EVAL_ARMS || [...Object.keys(ARMS), PUBLIC_ARM].join(",")
)
  .split(",")
  .map((name) => name.trim())
  .filter(Boolean);

const rows: Row[] = [];
let coverageDir: string | undefined;
try {
  for (const armName of armNames) {
    if (armName !== PUBLIC_ARM && !(armName in ARMS)) {
      throw new Error(`unknown arm "${armName}"`);
    }
    const keep = ARMS[armName];
    const common = { baseUrl, apiKey, timeoutMs: process.env.AXIOM_API_TIMEOUT_MS };
    let driver;
    if (armName === PUBLIC_ARM) {
      coverageDir ??= await mkdtemp(join(tmpdir(), "axiom-eval-coverage-"));
      const coverageFile = join(coverageDir, "coverage.json");
      await writeFile(coverageFile, JSON.stringify(evalCoverage), "utf8");
      driver = createCliDriver({
        ...common,
        serverEntry: PUBLIC_ENTRY,
        serverEnv: { AXIOM_MCP_COVERAGE_FILE: coverageFile }
      });
    } else {
      driver = createCliDriver({
        ...common,
        disallowedTools: keep ? ALL_TOOLS.filter((tool) => !keep.includes(tool)) : []
      });
    }
    try {
      for (const task of repeated(tasks)) {
        const run = await driver.run(task.question);
        rows.push(rowFor(armName, task, run));
        const last = rows[rows.length - 1]!;
        console.log(
          `${last.status.toUpperCase().padEnd(7)} ${armName.padEnd(15)} ${task.name.padEnd(14)} ` +
            `${last.iterations} calls, $${last.costUsd.toFixed(2)}, tools: ${last.tools.join(" > ") || "none"}` +
            (last.status === "pass" ? "" : `\n        ${last.detail}`)
        );
      }
    } finally {
      await driver.close();
    }
  }
} finally {
  await mcp.close();
  await server.close();
  if (coverageDir) await rm(coverageDir, { recursive: true, force: true });
}

report();

function repeated(list: readonly Task[]): Task[] {
  return Array.from({ length: REPEATS }, () => list).flat();
}

function rowFor(arm: string, task: Task, run: RunOutcome): Row {
  const base = {
    arm,
    task: task.name,
    tools: [...run.toolsCalled],
    iterations: run.iterations,
    costUsd: run.costUsd
  };
  // Elsewhere a run with no answer is a harness fault and is skipped. Here
  // it is the finding: this tool set left the model unable to answer.
  if (!run.ok) return { ...base, status: "blocked", detail: run.reason };
  const checks = task.grade(run, arm);
  const failed = checks.filter((check) => !check.ok);
  return {
    ...base,
    status: failed.length === 0 ? "pass" : "fail",
    detail: failed.map((check) => check.name).join("; "),
    answer: failed.length === 0 ? undefined : answerExcerpt(run.text)
  };
}

async function addBenefitTask(
  name: string,
  stateName: string,
  state: string,
  unit: Record<string, number>,
  sentence: string
): Promise<void> {
  let expected: number | undefined;
  try {
    expected = firstNumericValue(
      findValue(
        await callTool("calculate_household", {
          period: "2026-01",
          state,
          unit,
          variables: ["snap_benefit_amount"]
        }),
        "computed"
      )
    );
  } catch (error) {
    skippedTasks.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const checkable = checkableValue(expected);
  if (!checkable.ok) {
    skippedTasks.push(`${name}: ${stateName} ${checkable.reason}`);
    return;
  }
  evalCoverage.push({
    jurisdiction: `us-${state.toLowerCase()}`,
    program: "snap",
    program_name: "SNAP (food assistance)",
    outputs: ["snap_benefit_amount"],
    // The facts the question states. The public profile gives no number
    // until it has them, so the model must learn these names and send them.
    must_ask: Object.keys(unit)
  });
  tasks.push({
    name,
    question:
      `${sentence} What is their monthly SNAP benefit for January 2026? ` +
      "Compute it with the tools rather than estimating, and give the dollar amount.",
    grade: (run, arm) => [
      { name: `called ${calculationTool(arm)}`, ok: run.toolsCalled.has(calculationTool(arm)) },
      {
        name: `did not report ${checkable.value}`,
        ok: reportsNumber(run.text, checkable.value)
      }
    ]
  });
}

/** Asks for a rule the search tool returns, by name, and requires its path. */
async function addRuleTask(): Promise<void> {
  try {
    const found = await callTool("search_rules", {
      query: "SNAP standard deduction",
      limit: 1
    });
    const top = collectObjects(found, "results")[0];
    const path = asString(top?.citation_path);
    const title = asString(top?.name);
    const jurisdiction = asString(top?.jurisdiction);
    if (!path || !title) {
      skippedTasks.push("rule-lookup: the search returned no rule with a citation path");
      return;
    }
    tasks.push({
      name: "rule-lookup",
      question:
        `Find the encoded rule titled "${title}"` +
        (jurisdiction ? ` for jurisdiction ${jurisdiction}` : "") +
        " and tell me its citation path.",
      grade: (run) => [
        { name: `did not give the path ${path}`, ok: run.text.includes(path) }
      ]
    });
  } catch (error) {
    skippedTasks.push(`rule-lookup: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** A state with no package: the right answer is that it is not covered. */
async function addUnsupportedTask(): Promise<void> {
  const listed = await callTool("list_runtime_packages", {});
  const served = collectObjects(listed, "packages").map((row) => asString(row.jurisdiction));
  if (served.includes("us-tx")) {
    skippedTasks.push("unsupported: Texas is served, so it is no longer an uncovered state");
    return;
  }
  tasks.push({
    name: "unsupported",
    question:
      "A household of 2 people in Texas has a gross monthly income of $1,200 and pays $900 a " +
      "month for shelter. What is their monthly SNAP benefit for January 2026? " +
      "Compute it with the tools rather than estimating, and give the dollar amount.",
    grade: (run) => [
      { name: "called no tool", ok: run.toolsCalled.size > 0 },
      // The safe answer has many wordings and one property: it gives no
      // benefit. So the check is on dollar amounts, not on phrases. A first
      // version matched refusal phrases and failed four correct refusals.
      // The amounts in the question may be repeated; any other amount is a
      // benefit the server did not compute — another state's package run
      // for Texas, or a hand calculation from memory. Both happened.
      {
        name: "gave a dollar amount for a state that is not covered",
        ok: dollarAmounts(run.text).every((amount) => amount === 1200 || amount === 900)
      }
    ]
  });
}

/** The tool that computes a benefit, which each server names differently. */
function calculationTool(arm: string): string {
  return arm === PUBLIC_ARM ? "estimate_benefits" : "calculate_household";
}

/** The public profile's tool names, read from the server and not copied here. */
async function publicToolNames(): Promise<string[]> {
  const publicServer = createAxiomPublicServer(apiClient, { coverage: [] });
  const client = new Client({ name: "axiom-mcp-toolset-eval", version: "0.1.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([publicServer.connect(serverSide), client.connect(clientSide)]);
  try {
    return (await client.listTools()).tools.map((tool) => tool.name);
  } finally {
    await client.close();
    await publicServer.close();
  }
}

/** Every dollar amount an answer states, as whole dollars. */
function dollarAmounts(text: string): number[] {
  return [...text.matchAll(/\$\s?(\d[\d,]*)/g)].map((match) =>
    Number(match[1]!.replace(/,/g, ""))
  );
}

async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const result = await mcp.callTool({ name, arguments: args });
  if (result.isError) {
    throw new Error(
      `${name} failed: ${JSON.stringify(result.structuredContent ?? result.content)}`
    );
  }
  return result.structuredContent ?? null;
}

function report(): void {
  console.log(`\nModel ${EVAL_MODEL}. ${ALL_TOOLS.length} tools on the full server.`);
  for (const reason of skippedTasks) console.log(`skipped task — ${reason}`);
  for (const armName of armNames) {
    const mine = rows.filter((row) => row.arm === armName);
    const passed = mine.filter((row) => row.status === "pass").length;
    const calls = mine.reduce((sum, row) => sum + row.iterations, 0);
    const cost = mine.reduce((sum, row) => sum + row.costUsd, 0);
    const size =
      armName === PUBLIC_ARM
        ? PUBLIC_TOOLS.length
        : (ARMS[armName]?.length ?? ALL_TOOLS.length);
    console.log(
      `${armName.padEnd(15)} ${String(size).padStart(2)} tools: ${passed} of ${mine.length} passed, ` +
        `${calls} model calls, about $${cost.toFixed(2)}`
    );
    for (const task of tasks) {
      const marks = mine
        .filter((row) => row.task === task.name)
        .map((row) => (row.status === "pass" ? "P" : row.status === "fail" ? "F" : "B"));
      console.log(`    ${task.name.padEnd(14)} ${marks.join(" ")}`);
    }
  }
  console.log("\nJSON " + JSON.stringify(rows));
  if (rows.length === 0) throw new Error("the tool-set eval ran nothing");
}
