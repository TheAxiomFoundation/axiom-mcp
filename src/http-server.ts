// Streamable HTTP for the public profile.
//
// Stateless: each request gets its own server and transport, and nothing
// survives the response. There is no session to resume, so any instance can
// answer any request, and a household's facts exist only for the call that
// carries them.
//
// Nothing about a request is logged here. Household facts are in the body,
// and the body is never written anywhere.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/** Requests larger than this are refused before they are parsed. */
export const MAX_BODY_BYTES = 256 * 1024;

export const MCP_PATH = "/mcp";

export function createHttpServer(createMcpServer: () => McpServer): Server {
  return createServer((request, response) => {
    handle(request, response, createMcpServer).catch(() => {
      if (!response.headersSent) rpcError(response, 500, -32603, "Internal error");
      else response.end();
    });
  });
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  createMcpServer: () => McpServer
): Promise<void> {
  const path = (request.url ?? "/").split("?")[0];
  if (path === "/healthz") {
    response.writeHead(200, { "content-type": "application/json" }).end('{"status":"ok"}');
    return;
  }
  if (path !== MCP_PATH) {
    rpcError(response, 404, -32601, "Not found");
    return;
  }
  // Stateless: no stream to open with GET, no session to end with DELETE.
  if (request.method !== "POST") {
    response.setHeader("allow", "POST");
    rpcError(response, 405, -32000, "Method not allowed");
    return;
  }

  let body: unknown;
  try {
    body = JSON.parse(await readBody(request));
  } catch (error) {
    if (error instanceof BodyTooLarge) rpcError(response, 413, -32600, "Request too large");
    else rpcError(response, 400, -32700, "Parse error");
    return;
  }

  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  });
  response.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(request, response, body);
}

class BodyTooLarge extends Error {}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLarge();
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function rpcError(response: ServerResponse, status: number, code: number, message: string): void {
  response
    .writeHead(status, { "content-type": "application/json" })
    .end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}
