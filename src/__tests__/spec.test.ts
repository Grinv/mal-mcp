// registerTools is the one place every tool's result and failure is shaped; this drives it
// through a real MCP client, so the SDK's own outputSchema check runs on the result.
import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/server";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { defineTool, registerTools } from "../tools/spec.ts";
import { note } from "../lib/notes.ts";
import { callSignal } from "../lib/cancel.ts";
import { ToolError } from "../lib/errors.ts";
import { silentLogger } from "./helpers.ts";

// `unknown`: one test returns data its outputSchema rejects, on purpose.
async function connect(handler: () => Promise<unknown>) {
  const server = new McpServer({ name: "t", version: "0" });
  registerTools(
    server,
    [
      defineTool({
        name: "t",
        title: "t",
        description: "t",
        inputSchema: z.strictObject({}),
        outputSchema: z.strictObject({ n: z.number() }),
        annotations: {},
        handler: handler as () => Promise<{ n: number }>,
      }),
    ],
    silentLogger(),
  );
  const client = new Client({ name: "c", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}

test("a degraded result tells the model in the data itself, and the client in _meta", async () => {
  const client = await connect(async () => {
    note({ fallback: true });
    note({ dropped: 2 });
    return { n: 1 };
  });
  const r = await client.callTool({ name: "t", arguments: {} });
  assert.notEqual(r.isError, true);
  const data = r.structuredContent as { n: number; notice: string };
  assert.equal(data.n, 1);
  assert.match(data.notice, /official MyAnimeList API.*2 malformed upstream entries/);
  assert.match((r.content as { text: string }[])[0]!.text, /"notice":/); // the text mirror too
  assert.deepEqual(r._meta, {
    "io.github.Grinv.mal-mcp/fallback": true,
    "io.github.Grinv.mal-mcp/partial": { dropped: 2 },
  });
});

test("a complete result carries no notice and no _meta", async () => {
  const client = await connect(async () => ({ n: 1 }));
  const r = await client.callTool({ name: "t", arguments: {} });
  assert.deepEqual(r.structuredContent, { n: 1 });
  assert.equal(r._meta, undefined);
});

test("a thrown ToolError becomes an isError result the model reads", async () => {
  const client = await connect(async () => {
    throw new ToolError("invalid_arguments", "Provide a field.");
  });
  const r = await client.callTool({ name: "t", arguments: {} });
  assert.equal(r.isError, true);
  assert.equal((r.content as { text: string }[])[0]!.text, "Provide a field.");
});

test("the client cancelling a call aborts the handler's call signal", async () => {
  const { promise: aborted, resolve: sawAbort } = Promise.withResolvers<boolean>();
  const client = await connect(async () => {
    const signal = callSignal.getStore()!;
    signal.addEventListener("abort", () => sawAbort(true), { once: true });
    return new Promise<never>(() => {}); // never answers
  });
  const controller = new AbortController();
  const call = client.callTool({ name: "t", arguments: {} }, { signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(call);
  assert.equal(await aborted, true);
});

test("a result its outputSchema rejects is this server's bug: internal, not an upstream error", async () => {
  const client = await connect(async () => ({ n: "1" }));
  const r = await client.callTool({ name: "t", arguments: {} });
  assert.equal(r.isError, true);
  assert.match((r.content as { text: string }[])[0]!.text, /Internal error in mal-mcp/);
});

// Our shaper out of step with its outputSchema is a compile error; whatever slips past the
// compiler (an `as`, an `any`) fails the runtime check here as internal, never as data.
test("a result that fails its outputSchema is internal", async () => {
  const client = await connect(async () => ({ n: "not a number" }) as unknown as { n: number });
  const r = await client.callTool({ name: "t", arguments: {} });
  assert.equal(r.isError, true);
  const problem = (r._meta as Record<string, { type?: string }>)["io.github.Grinv.mal-mcp/problem"];
  assert.match(problem?.type ?? "", /#internal$/);
});
