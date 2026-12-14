#!/usr/bin/env python3
"""AI Console: local dashboard + proxy for OpenAI-compatible endpoints.

Stdlib only (no pip installs). Serves the UI from ./public and a small JSON API:

  GET  /api/health    liveness
  GET  /api/config    providers, limits, redirects, research notes (no secrets)
  GET  /api/models    model list per provider (live /v1/models, config fallback)
  GET  /api/usage     per-provider / per-model usage, limits, 60-minute series
  GET  /api/records   the 50 most recent proxied requests
  POST /api/chat      forward a chat completion to a provider (needs X-Console: 1)

API keys are read from environment variables named in the config and are never
returned to the browser. The server binds to 127.0.0.1 unless AI_CONSOLE_BIND says otherwise.
"""
import json
import mimetypes
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
PUBLIC = (HERE / "public").resolve()
DATA = HERE / "data"
HISTORY_FILE = DATA / "usage.jsonl"
MAX_RECORDS = 50_000
MAX_BODY = 2_000_000


def load_config():
    path = Path(os.environ.get("AI_CONSOLE_CONFIG", HERE / "config.json"))
    if not path.exists():
        path = HERE / "config.example.json"
    cfg = json.loads(path.read_text(encoding="utf-8"))
    cfg["_path"] = str(path)
    return cfg


CFG = load_config()
PROVIDERS = {p["id"]: p for p in CFG.get("providers", [])}
REDIRECTS = CFG.get("redirects", {})
RESEARCH = CFG.get("research", [])
RESEARCH_ROLE = {r["model"]: r.get("role", "research") for r in RESEARCH if "model" in r}

RECORDS = deque(maxlen=MAX_RECORDS)
LOCK = threading.Lock()
MODEL_CACHE = {"at": 0.0, "data": None}
REMOTE_CACHE = {}


# ---------- helpers ----------

def base(p):
    return p["base_url"].rstrip("/")


def api_key(p):
    env = p.get("api_key_env")
    return os.environ.get(env, "") if env else ""


def http_json(url, key=None, body=None, timeout=20):
    headers = {"Accept": "application/json"}
    if key:
        headers["Authorization"] = f"Bearer {key}"
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers,
                                 method="POST" if body is not None else "GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        payload = json.loads(resp.read() or b"{}")
        return resp.status, payload


def resolve(model):
    """Follow the redirect chain for an alias. Returns [alias, ..., final]."""
    chain = [model]
    while chain[-1] in REDIRECTS and REDIRECTS[chain[-1]] not in chain and len(chain) < 10:
        chain.append(REDIRECTS[chain[-1]])
    return chain


def role_for(name):
    if name in RESEARCH_ROLE:
        return RESEARCH_ROLE[name]
    low = name.lower()
    if "dream" in low or "sleep" in low:
        return "dreaming"
    if "research" in low or "deep" in low or "reason" in low:
        return "research"
    return "chat"


def _pct(used, limit):
    if not limit:
        return None
    return round(min(999.0, used / limit * 100), 1)


def _avg(total, count):
    return round(total / count) if count else None


def record(provider, requested, served, status, latency_s, usage):
    rec = {
        "ts": time.time(),
        "provider": provider,
        "requested": requested,
        "model": served,
        "status": status,
        "latency_ms": int(latency_s * 1000),
        "prompt_tokens": int((usage or {}).get("prompt_tokens", 0) or 0),
        "completion_tokens": int((usage or {}).get("completion_tokens", 0) or 0),
    }
    with LOCK:
        RECORDS.append(rec)
    try:
        DATA.mkdir(exist_ok=True)
        with HISTORY_FILE.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec) + "\n")
    except OSError:
        pass  # history is best-effort; in-memory stats still work


def load_history():
    if not HISTORY_FILE.exists():
        return 0
    loaded = 0
    with HISTORY_FILE.open(encoding="utf-8") as fh:
        for line in deque(fh, maxlen=MAX_RECORDS):
            try:
                RECORDS.append(json.loads(line))
                loaded += 1
            except json.JSONDecodeError:
                continue
    return loaded


# ---------- payload builders ----------

def public_config():
    return {
        "providers": [
            {
                "id": pid,
                "label": p.get("label", pid),
                "base_url": base(p),
                "kind": p.get("kind", "openai"),
                "limits": p.get("limits", {}),
                "has_key": bool(api_key(p)) or not p.get("api_key_env"),
                "usage_path": p.get("usage_path"),
            }
            for pid, p in PROVIDERS.items()
        ],
        "research": RESEARCH,
        "redirects": REDIRECTS,
        "generated_at": time.time(),
    }


def models_payload():
    now = time.time()
    if MODEL_CACHE["data"] and now - MODEL_CACHE["at"] < 60:
        return MODEL_CACHE["data"]

    items, statuses, available = [], [], set()
    for pid, p in PROVIDERS.items():
        ids, err = [], None
        if p.get("api_key_env") and not api_key(p):
            err = f"env {p['api_key_env']} not set"
        else:
            try:
                _, payload = http_json(base(p) + "/models", api_key(p), timeout=8)
                ids = [m["id"] for m in payload.get("data", []) if isinstance(m, dict) and m.get("id")]
            except Exception as exc:  # noqa: BLE001 - surface any failure to the UI
                err = str(exc)[:200]
        source = "live" if ids else "config"
        if not ids:
            ids = list(p.get("models", []))
        for mid in ids:
            available.add(mid)
            items.append({"provider": pid, "id": mid, "role": role_for(mid),
                          "source": source, "error": err if not ids or err else None})
        statuses.append({"provider": pid, "ok": err is None, "error": err, "count": len(ids),
                         "source": source})

    redirects = [{"alias": a, "target": t, "resolves": t in available, "chain": resolve(a)}
                 for a, t in REDIRECTS.items()]
    data = {"models": items, "providers": statuses, "redirects": redirects, "generated_at": now}
    MODEL_CACHE.update(at=now, data=data)
    return data


def usage_report(window=3600):
    now = time.time()
    lt = time.localtime(now)
    day_start = time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday, 0, 0, 0, 0, 0, -1))
    n = max(1, int(window // 60))
    with LOCK:
        recs = list(RECORDS)

    provs = {
        pid: {"id": pid, "label": p.get("label", pid), "limits": p.get("limits", {}),
              "requests": 0, "errors": 0, "tokens": 0, "latency_total": 0,
              "rpm": 0, "tpm": 0, "tokens_today": 0,
              "series": [0] * n, "tokens_series": [0] * n}
        for pid, p in PROVIDERS.items()
    }
    models = {}
    for r in recs:
        p = provs.get(r.get("provider"))
        if p is None:
            continue
        tok = int(r.get("prompt_tokens", 0)) + int(r.get("completion_tokens", 0))
        lat = int(r.get("latency_ms", 0))
        is_err = int(r.get("status", 0)) >= 400
        if r["ts"] >= day_start:
            p["tokens_today"] += tok
        age = now - r["ts"]
        if age < 60:
            p["rpm"] += 1
            p["tpm"] += tok
        if age < window:
            idx = n - 1 - int(age // 60)
            if 0 <= idx < n:
                p["series"][idx] += 1
                p["tokens_series"][idx] += tok
            p["requests"] += 1
            p["tokens"] += tok
            p["latency_total"] += lat
            p["errors"] += is_err
            key = f'{r["provider"]}/{r["model"]}'
            m = models.setdefault(key, {"provider": r["provider"], "model": r["model"], "requests": 0,
                                        "errors": 0, "tokens": 0, "latency_total": 0})
            m["requests"] += 1
            m["errors"] += is_err
            m["tokens"] += tok
            m["latency_total"] += lat

    out_providers = []
    for p in provs.values():
        lim = p["limits"]
        p["avg_latency_ms"] = _avg(p.pop("latency_total"), p["requests"])
        p["utilization"] = {
            "rpm": _pct(p["rpm"], lim.get("rpm")),
            "tpm": _pct(p["tpm"], lim.get("tpm")),
            "daily_tokens": _pct(p["tokens_today"], lim.get("daily_tokens")),
        }
        out_providers.append(p)

    out_models = []
    for m in models.values():
        m["avg_latency_ms"] = _avg(m.pop("latency_total"), m["requests"])
        m["role"] = role_for(m["model"])
        out_models.append(m)
    out_models.sort(key=lambda x: x["requests"], reverse=True)

    return {"generated_at": now, "window_s": window, "bucket_s": 60,
            "providers": out_providers, "models": out_models,
            "totals": {
                "requests": sum(p["requests"] for p in out_providers),
                "errors": sum(p["errors"] for p in out_providers),
                "tokens": sum(p["tokens"] for p in out_providers),
                "tokens_today": sum(p["tokens_today"] for p in out_providers),
                "rpm": sum(p["rpm"] for p in out_providers),
            }}


def remote_usage(pid):
    """Optional: fetch a provider's own usage endpoint (usage_path) and cache it 30 s."""
    p = PROVIDERS[pid]
    path = p.get("usage_path")
    if not path:
        return None
    cached = REMOTE_CACHE.get(pid)
    if cached and time.time() - cached[0] < 30:
        return cached[1]
    try:
        _, payload = http_json(base(p) + path, api_key(p), timeout=5)
    except Exception as exc:  # noqa: BLE001
        payload = {"error": str(exc)[:200]}
    REMOTE_CACHE[pid] = (time.time(), payload)
    return payload


def chat(body):
    pid = body.get("provider")
    requested = body.get("model")
    p = PROVIDERS.get(pid)
    if p is None or not requested:
        return 400, {"error": "provider and model are required"}
    if p.get("api_key_env") and not api_key(p):
        return 400, {"error": f"environment variable {p['api_key_env']} is not set"}

    chain = resolve(requested)
    served = chain[-1]
    payload = {k: v for k, v in body.items() if k not in ("provider", "model")}
    payload["model"] = served
    payload["stream"] = False
    payload.setdefault("max_tokens", 256)

    started = time.time()
    try:
        status, resp = http_json(base(p) + "/chat/completions", api_key(p), payload, timeout=120)
    except urllib.error.HTTPError as exc:
        status = exc.code
        try:
            resp = json.loads(exc.read() or b"{}")
        except (json.JSONDecodeError, ValueError):
            resp = {"error": f"HTTP {exc.code}"}
    except Exception as exc:  # noqa: BLE001
        status, resp = 502, {"error": f"upstream unreachable: {exc}"[:300]}

    if not isinstance(resp, dict):
        resp = {"data": resp}
    record(pid, requested, served, status, time.time() - started, resp.get("usage") or {})
    resp["_console"] = {"requested": requested, "served": served, "redirect_chain": chain}
    return status, resp


# ---------- HTTP ----------

class Handler(BaseHTTPRequestHandler):
    server_version = "AIConsole/1.0"

    def log_message(self, fmt, *args):  # keep the terminal quiet
        pass

    def _json(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _host_ok(self):
        # Blocks DNS-rebinding: only answer to loopback host names.
        host = self.headers.get("Host") or ""
        return host.startswith(("127.0.0.1", "localhost", "[::1]"))

    def do_GET(self):
        if not self._host_ok():
            return self._json(403, {"error": "host not allowed"})
        path = urllib.parse.urlparse(self.path).path
        if not path.startswith("/api/"):
            return self._static(path)
        try:
            if path == "/api/health":
                return self._json(200, {"ok": True})
            if path == "/api/config":
                return self._json(200, public_config())
            if path == "/api/models":
                return self._json(200, models_payload())
            if path == "/api/usage":
                report = usage_report()
                for p in report["providers"]:
                    p["remote"] = remote_usage(p["id"])
                return self._json(200, report)
            if path == "/api/records":
                with LOCK:
                    recent = list(RECORDS)[-50:]
                return self._json(200, {"records": recent})
            return self._json(404, {"error": "not found"})
        except Exception as exc:  # noqa: BLE001
            return self._json(500, {"error": str(exc)[:300]})

    def do_POST(self):
        if not self._host_ok() or self.headers.get("X-Console") != "1":
            return self._json(403, {"error": "forbidden"})
        path = urllib.parse.urlparse(self.path).path
        if path != "/api/chat":
            return self._json(404, {"error": "not found"})
        try:
            length = int(self.headers.get("Content-Length") or 0)
            if length > MAX_BODY:
                return self._json(413, {"error": "body too large"})
            body = json.loads(self.rfile.read(length) or b"{}")
            status, resp = chat(body)
            return self._json(status, resp)
        except json.JSONDecodeError:
            return self._json(400, {"error": "invalid JSON"})
        except Exception as exc:  # noqa: BLE001
            return self._json(500, {"error": str(exc)[:300]})

    def _static(self, path):
        rel = "index.html" if path in ("", "/") else path.lstrip("/")
        target = (PUBLIC / rel).resolve()
        if not target.is_file() or (target != PUBLIC and PUBLIC not in target.parents):
            self.send_response(404)
            self.end_headers()
            return
        ctype = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
            ctype += "; charset=utf-8"
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)


def main():
    port = int(os.environ.get("AI_CONSOLE_PORT", "8788"))
    bind = os.environ.get("AI_CONSOLE_BIND", "127.0.0.1")
    loaded = load_history()
    srv = ThreadingHTTPServer((bind, port), Handler)
    print(f"AI Console on http://{bind}:{port}")
    print(f"config: {CFG['_path']}  |  history records loaded: {loaded}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
