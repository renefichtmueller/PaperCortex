# Setup Guide

## Prerequisites

- **Node.js** 20+ (or Docker)
- **Paperless-ngx** instance with API access
- **Ollama** with required models

## Step 1: Install Ollama Models

For a native installation, run these commands on the Ollama host. For the bundled Compose service, use the commands in Step 4.

```bash
# Required: LLM for classification and extraction
ollama pull qwen2.5:14b

# Required: Embedding model for semantic search
ollama pull nomic-embed-text
```

Verify Ollama is running:
```bash
curl http://localhost:11434/api/tags
```

## Step 2: Get Paperless-ngx API Token

1. Open your Paperless-ngx web UI
2. Go to Settings > API
3. Generate a new API token
4. Copy the token for the next step

## Step 3: Configure PaperCortex

```bash
git clone https://github.com/renefichtmueller/PaperCortex.git
cd PaperCortex
cp .env.example .env
```

Edit `.env` with your values:
```env
PAPERLESS_URL=http://localhost:8000
PAPERLESS_TOKEN=<your-api-token>
OLLAMA_URL=http://localhost:11434
```

## Step 4: Run

### Option A: Docker (Recommended)

Set `OLLAMA_URL=http://ollama:11434` in `.env` to use the bundled Ollama service. Set `PAPERLESS_URL` to an address the PaperCortex container can reach. Inside the container, `localhost` refers to PaperCortex itself.

```bash
docker compose up -d
docker compose exec ollama ollama pull qwen2.5:14b
docker compose exec ollama ollama pull nomic-embed-text
```

### Option B: Manual

```bash
npm install
npm run build
npm start
```

### Option C: Development

```bash
npm install
npm run dev
```

## Step 5: Register MCP Server

For a native installation, add the compiled stdio server to your Claude Code configuration (`~/.claude.json`). With Compose, an SSE client on the same host can connect to `http://localhost:3100/sse`.

```json
{
  "mcpServers": {
    "papercortex": {
      "command": "node",
      "args": ["/absolute/path/to/PaperCortex/dist/mcp-server/index.js"],
      "env": {
        "PAPERLESS_URL": "http://localhost:8000",
        "PAPERLESS_TOKEN": "your-token",
        "OLLAMA_URL": "http://localhost:11434"
      }
    }
  }
}
```

## Step 6: Populate Vector Store

Open `http://localhost:8140` and select **System check**. Verify the Paperless connection and the embedding model, then select **Build search index**. Wait for the job to finish and check the counts for indexed, skipped and failed documents before trying a semantic search.

## Troubleshooting

If setup still fails, [open a PaperCortex issue](https://github.com/renefichtmueller/PaperCortex/issues). Include your installation method, image tag or Git commit, the failed system check and a redacted error message. Keep access tokens, receipts and document contents private.

### "Connection refused" to Paperless-ngx
- Verify the URL in `.env` is reachable
- Check that the API token is valid
- Ensure Paperless-ngx is running

### "Connection refused" to Ollama
- Run `ollama serve` if not already running
- Check the port (default: 11434)
- Verify models are pulled: `ollama list`

### Slow first query
- The first embedding generation may take longer as Ollama loads the model into memory
- Subsequent queries will be faster once the model is loaded

## DATEV (German accounting)

Run the wizard once, then preview and export — see [datev.md](datev.md):

```bash
npm run datev:init
```
