# LiaoBots 2API (Deno)

OpenAI-compatible API proxy for LiaoBots with infinite mode.

## Features

- OpenAI-compatible `/v1/chat/completions` and `/v1/models` endpoints
- Infinite mode: Always requests fresh AuthCode for each request
- Streaming support
- Web UI dashboard for testing
- Compatible with Cherry Studio, NextChat, OneAPI, etc.

## Supported Models

- gpt-4o
- gpt-4o-mini
- gpt-4-turbo
- gemini-3-pro-preview

## Quick Start

```bash
deno run --allow-net --allow-env server.ts
```

Server starts at `http://localhost:8000`

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `PORT` | Server port | `8000` |
| `API_MASTER_KEY` | API key for authentication | `1` |
| `LIAOBOTS_COOKIE` | Seed cookie for upstream auth | (built-in) |

## API Usage

```bash
# List models
curl http://localhost:8000/v1/models

# Chat completion
curl http://localhost:8000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer 1" \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"Hello"}]}'
```

## Web UI

Open `http://localhost:8000` in your browser for the dashboard.

## License

MIT
