#!/usr/bin/env node
// Entry point for the public profile over Streamable HTTP.
//
// Experimental. The tool set, the result format and the coverage file are a
// prototype for design review, and the server answers "not supported" for
// every state until AXIOM_MCP_COVERAGE_FILE lists verified pairs.

import { AxiomApiClient } from "./axiom-client.js";
import { configFromEnv, publicConfigFromEnv } from "./config.js";
import { createHttpServer, MCP_PATH } from "./http-server.js";
import { loadCoverageFile } from "./public-coverage.js";
import { createAxiomPublicServer } from "./public-server.js";
import { CatalogCache } from "./public-tools.js";

function main() {
  const config = configFromEnv();
  const publicConfig = publicConfigFromEnv();
  const coverage = publicConfig.coverageFile ? loadCoverageFile(publicConfig.coverageFile) : [];
  const client = new AxiomApiClient({
    baseUrl: config.apiBaseUrl,
    apiKey: config.apiKey,
    timeoutMs: config.timeoutMs
  });
  // One cache for the process: each request builds its own server.
  const catalogCache = new CatalogCache();
  const server = createHttpServer(() =>
    createAxiomPublicServer(client, { coverage, catalogCache })
  );
  server.listen(publicConfig.port, publicConfig.host, () => {
    // Start-up facts only; no request is ever logged.
    console.error(
      `axiom-mcp public profile on http://${publicConfig.host}:${publicConfig.port}${MCP_PATH} — ${coverage.length} verified state and program pair(s)`
    );
  });
}

try {
  main();
} catch (error: unknown) {
  console.error(error);
  process.exit(1);
}
