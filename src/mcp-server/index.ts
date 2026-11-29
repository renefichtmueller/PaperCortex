/**
 * PaperCortex MCP Server entry point.
 *
 * Exposes document intelligence tools via the Model Context Protocol (MCP)
 * for integration with Claude Code and other AI agents.
 *
 * @see https://modelcontextprotocol.io
 */

import * as http from "http";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { config } from "dotenv";

import { createOllamaClient } from "../embeddings/ollama.js";
import { createVectorStore } from "../embeddings/store.js";
import { createPaperlessClient } from "../paperless/client.js";
import { handleClassify } from "./tools/classify.js";
import { handleExport } from "./tools/export.js";
import { handleQuery } from "./tools/query.js";
import { handleReceipt } from "./tools/receipt.js";
import { handleSearch } from "./tools/search.js";
import { maybeStartWebUi } from "../webui/start.js";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

config(); // Load .env

// ---------------------------------------------------------------------------
// Service initialization
// ---------------------------------------------------------------------------

function createToolContext(baseUrl: string, token: string) {
  return {
    paperless: createPaperlessClient({ baseUrl, token }),
    ollama: createOllamaClient({
      baseUrl: process.env["OLLAMA_URL"] ?? "http://localhost:11434",
      model: process.env["OLLAMA_MODEL"] ?? "qwen2.5:14b",
      embeddingModel: process.env["OLLAMA_EMBEDDING_MODEL"] ?? "nomic-embed-text",
      visionModel: process.env["OLLAMA_VISION_MODEL"] || undefined,
    }),
    vectorStore: createVectorStore({
      dbPath: process.env["VECTOR_DB_PATH"] ?? "./data/vectors.db",
    }),
  };
}

export type ToolContext = ReturnType<typeof createToolContext>;

const setupMessage = "Set PAPERLESS_URL and PAPERLESS_TOKEN and restart PaperCortex to use its tools.";

// ---------------------------------------------------------------------------
// MCP Server setup
//
// Builds a fresh Server instance per call. The SDK's Server.connect() can
// only ever be bound to one transport at a time (throws "Already connected
// to a transport" if called twice on the same instance) - since /sse serves
// one long-lived connection per client and multiple clients can connect
// concurrently, each connection needs its own Server, not a shared one.
// ---------------------------------------------------------------------------

function createMcpServer(ctx?: ToolContext): Server {
  const server = new Server(
    {
      name: "papercortex",
      version: "0.1.0",
    },
    {
      capabilities: {
        tools: {},
      },
      instructions: "Listing tools requires no credentials. To run them, configure PAPERLESS_URL and PAPERLESS_TOKEN and restart the server. Use an Ollama service you trust with document text. Build the local search index before using search or query.",
    },
  );

  /**
   * List all available PaperCortex tools.
   */
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "papercortex_search",
      description:
        "Find matching documents in the local Paperless search index. Returns ranked IDs, titles, tags, similarity scores and short excerpts as text. " +
        "Use the IDs for receipt extraction or classification. Use papercortex_query for a synthesized answer. Only indexed documents are searched.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: "object" as const,
        properties: {
          query: {
            type: "string",
            minLength: 1,
            description: "Words or a phrase to embed with Ollama and match by meaning.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            default: 10,
            description: "Maximum number of matching documents to return, highest similarity first.",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "Match any of these exact, case-sensitive tag names in the index. An empty list leaves results unfiltered.",
          },
        },
        required: ["query"],
      },
    },
    {
      name: "papercortex_classify",
      description:
        "Suggest metadata for one existing Paperless document using its OCR text and Ollama. Returns a text report with suggested tags, type, correspondent, language, summary and confidence. " +
        "The suggestions are for review. The tool leaves the document and its tags unchanged, including when applyTags is true.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: "object" as const,
        properties: {
          documentId: {
            type: "integer",
            minimum: 1,
            description: "Positive Paperless document ID, available from papercortex_search. The document must have OCR text.",
          },
          applyTags: {
            type: "boolean",
            default: false,
            description: "Legacy flag accepted for compatibility. Tag writing is unimplemented. Omit this flag for suggestions.",
          },
        },
        required: ["documentId"],
      },
    },
    {
      name: "papercortex_receipt",
      description:
        "Read one receipt or invoice by Paperless document ID. Ollama extracts vendor, date, currency, totals, tax and line items into a labeled text report with model confidence. " +
        "Missing totals default to 0 and missing currencies to EUR. Check these values against the original. Uses OCR text or a configured vision model and reports an error if extraction fails. " +
        "Use papercortex_search to find an ID and papercortex_export to produce accounting files.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: "object" as const,
        properties: {
          documentId: {
            type: "integer",
            minimum: 1,
            description: "Positive ID of an existing receipt or invoice readable by the configured Paperless API token.",
          },
        },
        required: ["documentId"],
      },
    },
    {
      name: "papercortex_query",
      description:
        "Answer a question using Ollama and the closest matching excerpts from the local search index. Returns an answer with source IDs, titles and relevance scores, or a message when no sources match. " +
        "Use papercortex_search to browse matches. For exact archive-wide totals, a sample of retrieved excerpts is insufficient.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      inputSchema: {
        type: "object" as const,
        properties: {
          question: {
            type: "string",
            minLength: 1,
            description: "Question used both to retrieve related excerpts and to generate the answer.",
          },
          maxDocuments: {
            type: "integer",
            minimum: 1,
            default: 5,
            description:
              "Maximum matching documents to use as evidence. Each contributes up to 2,000 characters of indexed text.",
          },
        },
        required: ["question"],
      },
    },
    {
      name: "papercortex_export",
      description:
        "Export selected Paperless receipts, using a local extraction cache. DATEV requires configured accounting settings and writes batch files in the export directory, replacing matching filenames. " +
        "Its text report lists paths and skipped receipts. CSV returns successful rows inline. Use papercortex_receipt to inspect a single receipt first.",
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      inputSchema: {
        type: "object" as const,
        properties: {
          documentIds: {
            type: "array",
            minItems: 1,
            items: { type: "integer", minimum: 1 },
            description: "One or more Paperless IDs of receipt documents, such as IDs returned by papercortex_search.",
          },
          format: {
            type: "string",
            enum: ["datev", "csv"],
            default: "datev",
            description: "Choose datev for on-disk DATEV batches or csv for inline semicolon-separated text.",
          },
        },
        required: ["documentIds"],
      },
    },
  ],
}));

/**
 * Route tool calls to their respective handlers.
 */
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  if (!ctx) {
    return { isError: true, content: [{ type: "text", text: setupMessage }] };
  }

  try {
    switch (name) {
      case "papercortex_search":
        return await handleSearch(ctx, args as Record<string, unknown>);
      case "papercortex_classify":
        return await handleClassify(ctx, args as Record<string, unknown>);
      case "papercortex_receipt":
        return await handleReceipt(ctx, args as Record<string, unknown>);
      case "papercortex_query":
        return await handleQuery(ctx, args as Record<string, unknown>);
      case "papercortex_export":
        return await handleExport(ctx, args as Record<string, unknown>);
      default:
        return {
          content: [
            { type: "text" as const, text: `Unknown tool: ${name}` },
          ],
          isError: true,
        };
    }
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Unknown error occurred";
    return {
      content: [{ type: "text" as const, text: `Error: ${message}` }],
      isError: true,
    };
  }
  });

  return server;
}

// ---------------------------------------------------------------------------
// Start server — stdio (local) or http (remote / Cloudflare Tunnel)
// ---------------------------------------------------------------------------

async function startHttp(ctx: ToolContext): Promise<void> {
  const port = parseInt(process.env["PORT"] ?? "3100", 10);
  // Track active SSE transports by session id
  const sessions: Record<string, SSEServerTransport> = {};

  const httpServer = http.createServer(async (req, res) => {
    try {
      if (req.url === "/health" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", service: "PaperCortex", transport: "http" }));
        return;
      }

      // SSE endpoint — client opens a long-lived connection
      if (req.url === "/sse" && req.method === "GET") {
        const transport = new SSEServerTransport("/messages", res);
        sessions[transport.sessionId] = transport;
        res.on("close", () => {
          delete sessions[transport.sessionId];
        });
        const connectionServer = createMcpServer(ctx);
        await connectionServer.connect(transport);
        return;
      }

      // Message endpoint — client posts tool calls here
      if (req.url?.startsWith("/messages") && req.method === "POST") {
        const sessionId = new URL(req.url, `http://localhost`).searchParams.get("sessionId");
        const transport = sessionId ? sessions[sessionId] : undefined;
        if (transport) {
          await transport.handlePostMessage(req, res);
        } else {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Session not found" }));
        }
        return;
      }

      res.writeHead(404);
      res.end("Not found");
    } catch (err) {
      console.error("HTTP handler error:", err);
      if (!res.headersSent) {
        res.writeHead(500);
        res.end("Internal error");
      }
    }
  });

  httpServer.listen(port, () => {
    console.error(`PaperCortex MCP Server running on HTTP port ${port} (SSE at /sse)`);
  });
}

async function main(): Promise<void> {
  const transport = (process.env["TRANSPORT"] ?? "stdio").toLowerCase();
  const { PAPERLESS_URL, PAPERLESS_TOKEN } = process.env;
  const ctx = PAPERLESS_URL && PAPERLESS_TOKEN
    ? createToolContext(PAPERLESS_URL, PAPERLESS_TOKEN)
    : undefined;

  if (ctx) {
    maybeStartWebUi(ctx);
  }

  if (transport === "http") {
    if (!ctx) throw new Error(setupMessage);
    await startHttp(ctx);
  } else {
    if (!ctx) console.error(`Only MCP tool discovery is available. ${setupMessage}`);
    const stdioTransport = new StdioServerTransport();
    await createMcpServer(ctx).connect(stdioTransport);
    console.error("PaperCortex MCP Server running on stdio");
  }
}

main().catch((error) => {
  console.error("Fatal error starting PaperCortex:", error);
  process.exit(1);
});
