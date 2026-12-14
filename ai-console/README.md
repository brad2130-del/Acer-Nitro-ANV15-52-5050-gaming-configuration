# AI Console

A local, touch-friendly dashboard for your OpenAI-compatible endpoints (**api-cluster** and **qwen-api**).
Blacked-out, Plasma-style UI with an Ultramarine accent. Stdlib-only Python; no pip installs.

- **Models**: every model from each provider's `/v1/models`, filter by chat / research / dreaming / redirects. Tap one to see usage, limits, redirect chain, and run a quick test prompt.
- **Usage & limits**: requests and tokens over the last hour, live requests/min, tokens/day, and meters against the limits you set.
- **Usage map**: a canvas graph of providers and models. After 2 minutes idle (or with **Sleep**) it goes into *dreaming* mode: research and dreaming models glow, everything else dims.
- **Research & redirects**: notes for research/dreaming models, alias → target redirects with a resolve check.
- **!** button: builds a snapshot of the console (no API keys) and offers it to Claude (copy, or open claude.ai with it prefilled).

## Run it (Fedora / Ultramarine)

```bash
cd ai-console
cp config.example.json config.json        # then edit base_url, limits, redirects, research
export API_CLUSTER_KEY='...'              # keys come from env vars, never from config.json
export QWEN_API_KEY='...'
python3 server.py                         # http://127.0.0.1:8788
```

Open http://127.0.0.1:8788 in a browser. To use it from a tablet on your LAN, set `AI_CONSOLE_BIND=0.0.0.0`.
Only do that on a network you trust: the console proxies requests with your keys.

If the page loads without the server, it shows labelled **demo data** instead.

## Configuration

| Key | Meaning |
| --- | --- |
| `providers[].base_url` | Base URL including `/v1`. The console calls `{base_url}/models` and `{base_url}/chat/completions`. |
| `providers[].api_key_env` | Name of the environment variable holding the key. |
| `providers[].limits` | `rpm`, `tpm`, `daily_tokens`. Set these to your real plan limits; they drive the meters. |
| `providers[].usage_path` | Optional. If your endpoint has its own usage route, the console fetches it and shows the raw result. |
| `providers[].models` | Fallback model ids used when `/models` is unreachable. |
| `redirects` | `alias → target`. Chat requests to an alias go to the target; the response shows the chain. |
| `research` | Notes for research/dreaming models: `model`, `role` (`research` or `dreaming`), `summary`, `links`. |

Environment variables: `AI_CONSOLE_CONFIG` (path to a config file), `AI_CONSOLE_PORT` (default 8788), `AI_CONSOLE_BIND` (default 127.0.0.1).

## What is measured

The console counts only traffic that goes **through it** (the Chat panel and the `/api/chat` endpoint). Other tools that call api-cluster or qwen-api directly are not counted, unless the provider exposes a `usage_path`. History is kept in `data/usage.jsonl` (gitignored) and reloaded on restart.

## Security notes

- Keys are read from environment variables and are never sent to the browser or written to disk.
- The server answers only to `127.0.0.1` / `localhost` host headers (blocks DNS rebinding), and `POST` requests require `X-Console: 1`, which a plain cross-site form cannot send.
- Limits are displayed and not enforced. The console does not block requests over a limit.

## Files

```
server.py              stdlib HTTP server + proxy + usage recording
config.example.json    template config (no secrets)
public/index.html      layout
public/app.css         blacked-out Plasma look, touch targets 44px+
public/app.js          rendering, usage map, sleep mode, "!" offload
```
