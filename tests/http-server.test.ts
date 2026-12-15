import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { AxiomApiClient } from "../src/axiom-client.js";
import { createHttpServer, MAX_BODY_BYTES, MCP_PATH } from "../src/http-server.js";
import { createAxiomPublicServer } from "../src/public-server.js";

let stop: (() => Promise<void>) | undefined;

afterEach(async () => {
  await stop?.();
  stop = undefined;
});

async function start() {
  let built = 0;
  const apiClient = new AxiomApiClient({
    baseUrl: "https://api.example.test",
    fetchImpl: async () => Response.json({ status: "ok", data: {}, meta: {} })
  });
  const server = createHttpServer(() => {
    built += 1;
    return createAxiomPublicServer(apiClient, { coverage: [] });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stop = () => new Promise<void>((resolve) => server.close(() => resolve()));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, builtCount: () => built };
}

describe("public profile over Streamable HTTP", () => {
  it("serves the public tools to an MCP client, with a fresh server for each request", async () => {
    const { base, builtCount } = await start();
    const client = new Client({ name: "test-client", version: "0.1.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}${MCP_PATH}`)));
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(4);
      const result = await client.callTool({ name: "check_coverage", arguments: {} });
      expect((result.structuredContent as { status: string }).status).toBe("coverage");
      // Stateless: nothing is kept between requests, so each one builds its own.
      expect(builtCount()).toBeGreaterThanOrEqual(3);
    } finally {
      await client.close();
    }
  });

  it("issues no session id", async () => {
    const { base } = await start();
    const response = await fetch(`${base}${MCP_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "raw", version: "0" }
        }
      })
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("mcp-session-id")).toBeNull();
    const body = (await response.json()) as { result: { serverInfo: { name: string } } };
    expect(body.result.serverInfo.name).toBe("axiom");
  });

  it("refuses what it does not serve", async () => {
    const { base } = await start();
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/other`)).status).toBe(404);
    const get = await fetch(`${base}${MCP_PATH}`);
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
    expect((await fetch(`${base}${MCP_PATH}`, { method: "DELETE" })).status).toBe(405);
    const garbage = await fetch(`${base}${MCP_PATH}`, { method: "POST", body: "{not json" });
    expect(garbage.status).toBe(400);
    const huge = await fetch(`${base}${MCP_PATH}`, {
      method: "POST",
      body: JSON.stringify({ pad: "x".repeat(MAX_BODY_BYTES + 1) })
    });
    expect(huge.status).toBe(413);
  });
});
