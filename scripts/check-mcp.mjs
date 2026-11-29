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
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.annotations?.readOnlyHint, tool.name !== "papercortex_export");
  }
  const exportTool = tools.find((tool) => tool.name === "papercortex_export");
  assert.equal(exportTool.annotations.destructiveHint, true);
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

test("receipt reports and classification suggestions only read the Paperless document", async (t) => {
  const cwd = await scratch(t);
  const requests = [];
  const backend = createServer(async (req, res) => {
    requests.push([req.method, req.url]);
    res.setHeader("Content-Type", "application/json");
    if (req.method === "GET" && req.url === "/api/documents/42/") {
      res.end(JSON.stringify({ id: 42, title: "Sample receipt", content: "Stationery shop. Paper, 12.00 EUR." }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/generate") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { prompt } = JSON.parse(body);
      const data = prompt.startsWith("Classify")
        ? { suggestedTags: ["office"], suggestedType: "receipt", suggestedCorrespondent: "Stationery shop", summary: "Paper purchase", language: "en", confidence: 0.9 }
        : { vendor: "Stationery shop", totalAmount: 12, currency: "EUR", confidence: 0.9 };
      res.end(JSON.stringify({ response: JSON.stringify(data) }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve, reject) => {
    backend.once("error", reject);
    backend.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => backend.close(resolve)));
  const url = `http://127.0.0.1:${backend.address().port}`;
  const client = await connect(t, cwd, {
    PAPERLESS_URL: url, PAPERLESS_TOKEN: "test-only", OLLAMA_URL: url, WEBUI_ENABLED: "false",
  });
  const receipt = await client.callTool({ name: "papercortex_receipt", arguments: { documentId: 42 } });
  assert.ok(!receipt.isError);
  assert.equal(receipt.content[0].type, "text");
  assert.match(receipt.content[0].text, /Vendor: Stationery shop/);
  assert.match(receipt.content[0].text, /Total: 12\.00/);
  assert.match(receipt.content[0].text, /Confidence: 90%/);
  const classification = await client.callTool({
    name: "papercortex_classify", arguments: { documentId: 42, applyTags: true },
  });
  assert.ok(!classification.isError);
  assert.match(classification.content[0].text, /Tags: office/);
  assert.deepEqual(requests, [
    ["GET", "/api/documents/42/"], ["POST", "/api/generate"],
    ["GET", "/api/documents/42/"], ["POST", "/api/generate"],
  ]);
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
