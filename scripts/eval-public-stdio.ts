// The public profile over stdio, for the tool-set eval only.
//
// The public profile is served over HTTP (`src/http.ts`). The eval's CLI
// driver starts its server as a child process on stdio, so this gives it the
// same four tools on the transport it already speaks. It is not a supported
// way to run the public profile and is not part of the published package.

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AxiomApiClient } from "../src/axiom-client.js";
import { configFromEnv, publicConfigFromEnv } from "../src/config.js";
import { loadCoverageFile } from "../src/public-coverage.js";
import { createAxiomPublicServer } from "../src/public-server.js";
import { CatalogCache } from "../src/public-tools.js";

const config = configFromEnv();
const { coverageFile } = publicConfigFromEnv();
const client = new AxiomApiClient({
  baseUrl: config.apiBaseUrl,
  apiKey: config.apiKey,
  timeoutMs: config.timeoutMs
});
const server = createAxiomPublicServer(client, {
  coverage: coverageFile ? loadCoverageFile(coverageFile) : [],
  catalogCache: new CatalogCache()
});
await server.connect(new StdioServerTransport());
