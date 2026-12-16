import { DEFAULT_TIMEOUT_MS } from "./axiom-client.js";

export interface AxiomMcpConfig {
  apiBaseUrl: string;
  apiKey: string | null;
  timeoutMs: number;
}

export function configFromEnv(): AxiomMcpConfig {
  return {
    apiBaseUrl:
      process.env.AXIOM_API_BASE_URL?.replace(/\/+$/, "") ||
      "https://api.axiom.org",
    apiKey: process.env.AXIOM_API_KEY || null,
    timeoutMs: timeoutFromEnv(process.env.AXIOM_API_TIMEOUT_MS)
  };
}

export interface AxiomPublicConfig {
  host: string;
  port: number;
  /** JSON file of verified state and program pairs. Unset: nothing is covered. */
  coverageFile: string | null;
}

export function publicConfigFromEnv(): AxiomPublicConfig {
  const rawPort = process.env.AXIOM_MCP_PORT || process.env.PORT || "8787";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`AXIOM_MCP_PORT must be a port number, got "${rawPort}"`);
  }
  return {
    // Loopback by default: a prototype should not listen on every interface
    // unless the deployment says so.
    host: process.env.AXIOM_MCP_HOST || "127.0.0.1",
    port,
    coverageFile: process.env.AXIOM_MCP_COVERAGE_FILE || null
  };
}

function timeoutFromEnv(raw: string | undefined): number {
  if (!raw) return DEFAULT_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      `AXIOM_API_TIMEOUT_MS must be a positive number of milliseconds, got "${raw}"`
    );
  }
  return parsed;
}
