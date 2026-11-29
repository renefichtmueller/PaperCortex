import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const entry = fileURLToPath(new URL("../dist/mcp-server/index.js", import.meta.url));
const expectedTools = ["classify", "export", "query", "receipt", "search"]
  .map((name) => `papercortex_${name}`);

async function scratch(t) {
  const cwd = await mkdtemp(join(tmpdir(), "papercortex-mcp-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

async function connect(t, cwd, env = {}) {
  const client = new Client({ name: "discovery-check", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [entry], cwd, env,
  });
  t.after(() => client.close());
  await client.connect(transport);
  return client;
}

test("stdio publishes the tool schemas before setup and rejects execution", async (t) => {
  const cwd = await scratch(t);
  const client = await connect(t, cwd);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), expectedTools);
  for (const tool of tools) assert.equal(tool.inputSchema.type, "object");
  const result = await client.callTool({ name: "papercortex_search", arguments: { query: "example" } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /PAPERLESS_URL and PAPERLESS_TOKEN/);
  assert.deepEqual(await readdir(cwd), []);
});

test("configured stdio starts the services and dispatches a tool", async (t) => {
  const cwd = await scratch(t);
  const paths = [];
  const ollama = createServer((req, res) => {
    paths.push(req.url);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ embedding: [1, 0] }));
  });
  await new Promise((resolve, reject) => {
    ollama.once("error", reject);
    ollama.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => ollama.close(resolve)));
  const client = await connect(t, cwd, {
    PAPERLESS_URL: "http://127.0.0.1:1", PAPERLESS_TOKEN: "test-only",
    OLLAMA_URL: `http://127.0.0.1:${ollama.address().port}`, WEBUI_ENABLED: "false",
  });
  assert.equal((await client.listTools()).tools.length, expectedTools.length);
  const result = await client.callTool({ name: "papercortex_search", arguments: { query: "office" } });
  assert.ok(!result.isError);
  assert.match(result.content[0].text, /No documents found matching "office"/);
  assert.deepEqual(paths, ["/api/embeddings"]);
  assert.ok((await readdir(join(cwd, "data"))).includes("vectors.db"));
});

test("HTTP requires configuration before listening", async (t) => {
  const cwd = await scratch(t);
  const result = spawnSync(process.execPath, [entry], {
    cwd, env: { TRANSPORT: "http" }, encoding: "utf8", timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /PAPERLESS_URL and PAPERLESS_TOKEN/);
  assert.deepEqual(await readdir(cwd), []);
});
