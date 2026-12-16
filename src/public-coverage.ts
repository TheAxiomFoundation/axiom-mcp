// What the public profile is allowed to answer for.
//
// The hosted server serves only the state and program pairs that have been
// verified, and says "not supported" for everything else. That list is data
// the deployment supplies, never something this server infers from what the
// API happens to compute: an encoded program is not a verified one.
//
// The default is empty. A public server started without a coverage file
// answers "not supported" for every state, which is the safe failure.

import { readFileSync } from "node:fs";

export interface CoverageEntry {
  /** Registry spelling, e.g. `us-co`. */
  jurisdiction: string;
  /** Short program name a person would use, e.g. `snap`. */
  program: string;
  /** What the program is called in an answer, e.g. `SNAP (food assistance)`. */
  program_name: string;
  /** Output variables computed for an estimate, e.g. `snap_benefit_amount`. */
  outputs: string[];
  /**
   * Fact names that must be present before a number is given.
   *
   * Interim. The API does not yet report which inputs took a default, so the
   * server cannot tell a real zero from an omitted fact. Until it does, the
   * few facts that decide the answer are listed here per package, in that
   * package's own names.
   */
  must_ask: string[];
  /** Where a person applies or asks, named in every estimate. */
  agency?: { name: string; url?: string };
}

export class CoverageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CoverageError";
  }
}

export function parseCoverage(raw: unknown): CoverageEntry[] {
  if (!Array.isArray(raw)) {
    throw new CoverageError("coverage must be a JSON array of entries");
  }
  return raw.map((entry, index) => parseEntry(entry, index));
}

export function loadCoverageFile(path: string): CoverageEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CoverageError(`could not read coverage file ${path}: ${detail}`);
  }
  return parseCoverage(parsed);
}

/** `CO`, `co` and `us-co` all name the same jurisdiction. */
export function toJurisdiction(state: string): string | null {
  const trimmed = state.trim().toLowerCase();
  if (/^[a-z]{2}$/.test(trimmed)) return `us-${trimmed}`;
  if (/^us-[a-z]{2}$/.test(trimmed)) return trimmed;
  return null;
}

export function stateCode(jurisdiction: string): string {
  return jurisdiction.slice(-2).toUpperCase();
}

export function entriesFor(
  coverage: readonly CoverageEntry[],
  jurisdiction: string,
  programs?: readonly string[]
): CoverageEntry[] {
  const wanted = programs?.map((program) => program.trim().toLowerCase());
  return coverage.filter(
    (entry) =>
      entry.jurisdiction === jurisdiction &&
      (wanted === undefined || wanted.length === 0 || wanted.includes(entry.program))
  );
}

function parseEntry(value: unknown, index: number): CoverageEntry {
  const where = `coverage entry ${index}`;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CoverageError(`${where} must be an object`);
  }
  const row = value as Record<string, unknown>;
  const jurisdiction = requireString(row.jurisdiction, `${where}.jurisdiction`).toLowerCase();
  if (!/^us-[a-z]{2}$/.test(jurisdiction)) {
    throw new CoverageError(`${where}.jurisdiction must look like "us-co"`);
  }
  const program = requireString(row.program, `${where}.program`).toLowerCase();
  const outputs = requireStrings(row.outputs, `${where}.outputs`);
  if (outputs.length === 0) {
    throw new CoverageError(`${where}.outputs must name at least one variable`);
  }
  const entry: CoverageEntry = {
    jurisdiction,
    program,
    program_name:
      typeof row.program_name === "string" && row.program_name.length > 0
        ? row.program_name
        : program.toUpperCase(),
    outputs,
    must_ask: row.must_ask === undefined ? [] : requireStrings(row.must_ask, `${where}.must_ask`)
  };
  if (row.agency !== undefined) {
    if (typeof row.agency !== "object" || row.agency === null) {
      throw new CoverageError(`${where}.agency must be an object`);
    }
    const agency = row.agency as Record<string, unknown>;
    entry.agency = {
      name: requireString(agency.name, `${where}.agency.name`),
      ...(typeof agency.url === "string" ? { url: agency.url } : {})
    };
  }
  return entry;
}

function requireString(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new CoverageError(`${where} must be a non-empty string`);
  }
  return value.trim();
}

function requireStrings(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.length === 0)) {
    throw new CoverageError(`${where} must be an array of non-empty strings`);
  }
  return value as string[];
}
