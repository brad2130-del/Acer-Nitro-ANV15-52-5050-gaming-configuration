/* AI Console client. Plain JS, no build step, no CDN.
   Talks to server.py at /api/*. Falls back to clearly-labelled demo data when the server is down. */
(() => {
  "use strict";

  // ---------- tiny helpers ----------
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = (n) => (n == null ? "—" : Math.round(n).toLocaleString());
  const compact = (n) => (n == null ? "—" : new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(n));
  const pct = (used, limit) => (limit ? Math.min(999, Math.round((used / limit) * 1000) / 10) : null);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const SLEEP_AFTER_MS = 2 * 60 * 1000;
  const ROLE_COLOR = { chat: "#7a7dff", research: "#46d2ff", dreaming: "#a983ff", redirect: "#f5b84b" };
  const PROV_COLORS = ["#7a7dff", "#46d2ff", "#a983ff", "#3ddc97", "#f5b84b", "#ff7aa2"];

  const S = {
    cfg: null, models: null, usage: null,
    demo: false, filter: "all", sleeping: false, lastAct: Date.now(),
    graph: null,
  };

  async function getJSON(path) {
    const r = await fetch(path, { cache: "no-store" });
    if (!r.ok) throw new Error(`${path} → ${r.status}`);
    return r.json();
  }

  function toast(msg) {
    const t = $("#toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => (t.hidden = true), 2600);
  }

  // ---------- demo data (only used when server.py is not reachable) ----------
  function demoConfig() {
    return {
      providers: [
        { id: "api-cluster", label: "api-cluster", base_url: "demo", has_key: true, usage_path: null, limits: { rpm: 120, tpm: 400000, daily_tokens: 20000000 } },
        { id: "qwen-api", label: "qwen-api", base_url: "demo", has_key: true, usage_path: null, limits: { rpm: 60, tpm: 1000000, daily_tokens: 10000000 } },
      ],
      research: [
        { model: "dream-graph", role: "dreaming", summary: "Demo: background model that runs while the console sleeps.", links: [] },
        { model: "deep-research-70b", role: "research", summary: "Demo: long-form research model.", links: [] },
      ],
      redirects: { "cluster-fast": "qwen-turbo", "cluster-deep": "qwen-plus" },
    };
  }

  function demoModels() {
    const list = [
      ["api-cluster", "llama-cluster-8b", "chat"],
      ["api-cluster", "dream-graph", "dreaming"],
      ["api-cluster", "deep-research-70b", "research"],
      ["qwen-api", "qwen-plus", "chat"],
      ["qwen-api", "qwen-turbo", "chat"],
      ["qwen-api", "qwen-max", "chat"],
    ].map(([provider, id, role]) => ({ provider, id, role, source: "demo", error: null }));
    return {
      models: list,
      providers: [{ provider: "api-cluster", ok: true, count: 3 }, { provider: "qwen-api", ok: true, count: 3 }],
      redirects: [
        { alias: "cluster-fast", target: "qwen-turbo", resolves: true, chain: ["cluster-fast", "qwen-turbo"] },
        { alias: "cluster-deep", target: "qwen-plus", resolves: true, chain: ["cluster-deep", "qwen-plus"] },
      ],
    };
  }

  function demoUsage(cfg, models) {
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const providers = cfg.providers.map((p, i) => {
      const series = Array.from({ length: 60 }, (_, k) =>
        Math.round((i ? 6 : 12) * (0.4 + 0.6 * Math.sin(k / 7 + i) ** 2) + rnd() * 6));
      const requests = series.reduce((a, b) => a + b, 0);
      const rpm = series[59] + series[58];
      const tokensToday = 1200000 * (i ? 0.6 : 1.4);
      const tpm = rpm * 420;
      return {
        id: p.id, label: p.label, limits: p.limits, requests, errors: Math.round(requests * 0.03),
        tokens: requests * 420, rpm, tpm, tokens_today: tokensToday, series,
        tokens_series: series.map((v) => v * 420), avg_latency_ms: 640 + i * 210,
        utilization: { rpm: pct(rpm, p.limits.rpm), tpm: pct(tpm, p.limits.tpm), daily_tokens: pct(tokensToday, p.limits.daily_tokens) },
      };
    });
    const mUsage = models.models.map((m, i) => {
      const requests = Math.round((30 - i * 4) * (0.6 + rnd()));
      return { provider: m.provider, model: m.id, requests: Math.max(2, requests), errors: 0, tokens: requests * 400, avg_latency_ms: 500 + i * 90, role: m.role };
    });
    return {
      providers, models: mUsage,
      totals: {
        requests: providers.reduce((a, p) => a + p.requests, 0),
        errors: providers.reduce((a, p) => a + p.errors, 0),
        tokens: providers.reduce((a, p) => a + p.tokens, 0),
        tokens_today: providers.reduce((a, p) => a + p.tokens_today, 0),
        rpm: providers.reduce((a, p) => a + p.rpm, 0),
      },
    };
  }

  // ---------- rendering ----------
  function roleOf(name) {
    const m = S.models?.models.find((x) => x.id === name);
    return m ? m.role : "chat";
  }

  function usageFor(pid, model) {
    return S.usage?.models?.find((m) => m.provider === pid && m.model === model);
  }

  function emptyUsage() {
    return {
      providers: (S.cfg?.providers || []).map((p) => ({
        id: p.id, label: p.label, limits: p.limits || {}, requests: 0, errors: 0, tokens: 0, tpm: 0, rpm: 0,
        tokens_today: 0, series: new Array(60).fill(0), tokens_series: new Array(60).fill(0),
        avg_latency_ms: null, utilization: {},
      })),
      models: [],
      totals: { requests: 0, errors: 0, tokens: 0, tokens_today: 0, rpm: 0 },
    };
  }

  function renderKPIs() {
    const t = S.usage.totals;
    const withLat = S.usage.providers.filter((p) => p.requests && p.avg_latency_ms);
    const reqs = withLat.reduce((a, p) => a + p.requests, 0);
    const avgLat = reqs ? Math.round(withLat.reduce((a, p) => a + p.avg_latency_ms * p.requests, 0) / reqs) : null;
    const errRate = t.requests ? ((t.errors / t.requests) * 100).toFixed(1) : "0.0";
    const cards = [
      ["Requests", num(t.requests), "last 60 minutes"],
      ["Live rate", num(t.rpm) + " /min", "last 60 seconds"],
      ["Tokens today", compact(t.tokens_today), "since local midnight"],
      ["Errors", errRate + "%", avgLat == null ? "no latency yet" : `avg ${num(avgLat)} ms`],
    ];
    $("#kpis").innerHTML = cards.map(([l, v, h]) =>
      `<div class="kpi"><div class="label">${esc(l)}</div><div class="value">${esc(v)}</div><div class="hint">${esc(h)}</div></div>`).join("");
  }

  function renderChart() {
    const box = $("#chart");
    const ps = S.usage.providers;
    if (!ps.length || !ps[0].series.length) { box.innerHTML = '<p class="empty">No providers configured.</p>'; return; }
    const n = ps[0].series.length;
    const W = 800, H = 200, pad = 14;
    const total = new Array(n).fill(0);
    ps.forEach((p) => p.series.forEach((v, i) => (total[i] += v)));
    const maxV = Math.max(4, ...total, ...ps.flatMap((p) => p.series));
    const x = (i) => pad + (i / Math.max(1, n - 1)) * (W - pad * 2);
    const y = (v) => H - pad - (v / maxV) * (H - pad * 2);
    const line = (arr) => arr.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
    const area = `${line(total)} L${x(n - 1)},${H - pad} L${x(0)},${H - pad} Z`;
    const grid = [0, 0.5, 1].map((f) => `<line x1="${pad}" x2="${W - pad}" y1="${y(maxV * f)}" y2="${y(maxV * f)}" stroke="#1c2030" stroke-width="1"/>`).join("");
    const provLines = ps.map((p, i) =>
      `<path d="${line(p.series)}" fill="none" stroke="${PROV_COLORS[i % PROV_COLORS.length]}" stroke-width="1.6" stroke-dasharray="4 4" opacity="0.85"/>`).join("");
    box.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Requests per minute over the last hour">
        <defs>
          <linearGradient id="ga" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stop-color="#4a4ff0" stop-opacity="0.55"/>
            <stop offset="1" stop-color="#4a4ff0" stop-opacity="0"/>
          </linearGradient>
        </defs>
        ${grid}
        <path d="${area}" fill="url(#ga)"/>
        <path d="${line(total)}" fill="none" stroke="#7a7dff" stroke-width="2.4" stroke-linejoin="round"/>
        ${provLines}
      </svg>`;
    $("#legend").innerHTML =
      `<span style="--c:#7a7dff">total</span>` +
      ps.map((p, i) => `<span style="--c:${PROV_COLORS[i % PROV_COLORS.length]}">${esc(p.label)}</span>`).join("");
    $("#chartNote").textContent = `peak ${num(maxV)}/min · ${num(S.usage.totals.errors)} errors`;
  }

  function meterRow(label, used, limit, p, fmt) {
    const v = p ?? 0;
    const cls = v >= 90 ? "bad" : v >= 70 ? "warn" : "";
    return `
      <div class="limit">
        <div class="limit-head"><b>${esc(label)}</b><span>${p == null ? "no limit set" : v.toFixed(1) + "%"}</span></div>
        <div class="meter"><i class="${cls}" style="width:${Math.min(100, v)}%"></i></div>
        <div class="limit-sub"><span>${esc(fmt(used))}</span><span>${limit ? "of " + esc(compact(limit)) : ""}</span></div>
      </div>`;
  }

  function renderLimits() {
    $("#limits").innerHTML = S.usage.providers.map((p) => {
      const u = p.utilization || {};
      const l = p.limits || {};
      return `
        <h3 class="small muted" style="margin:0 0 4px">${esc(p.label)}</h3>
        ${meterRow("Requests / min", p.rpm, l.rpm, u.rpm, (v) => num(v))}
        ${meterRow("Tokens / min", p.tpm, l.tpm, u.tpm, (v) => compact(v))}
        ${meterRow("Tokens / day", p.tokens_today, l.daily_tokens, u.daily_tokens, (v) => compact(v))}`;
    }).join("") || '<p class="empty">No providers configured.</p>';
  }

  function renderKPIsAndCharts() {
    renderKPIs();
    renderChart();
    renderLimits();
  }

  function renderModels() {
    const list = $("#modelList");
    const f = S.filter;
    let rows = [];
    if (f === "redirects") {
      rows = (S.models?.redirects || []).map((r) => ({ kind: "redirect", r }));
    } else {
      rows = (S.models?.models || []).filter((m) => f === "all" || m.role === f).map((m) => ({ kind: "model", m }));
    }
    const maxReq = Math.max(1, ...(S.usage?.models || []).map((m) => m.requests));
    $("#modelCount").textContent = rows.length;
    list.innerHTML = rows.map((row) => {
      if (row.kind === "redirect") {
        const r = row.r;
        const ok = r.resolves;
        return `<li><button class="model-item" data-kind="redirect" data-alias="${esc(r.alias)}" data-target="${esc(r.target)}" type="button">
          <span class="model-name">${esc(r.alias)} → ${esc(r.target)}</span>
          <span class="model-meta">${ok ? "resolves to an available model" : "target not found on any provider"}</span>
          <span class="tag ${ok ? "redirect" : "err"}">redirect</span>
        </button></li>`;
      }
      const m = row.m;
      const prov = S.cfg.providers.find((p) => p.id === m.provider);
      const u = usageFor(m.provider, m.id);
      const reqs = u ? u.requests : 0;
      return `<li><button class="model-item" data-kind="model" data-provider="${esc(m.provider)}" data-model="${esc(m.id)}" type="button">
        <span class="model-name">${esc(m.id)}</span>
        <span class="tag ${esc(m.role)}">${esc(m.role)}</span>
        <span class="model-meta">${esc(prov ? prov.label : m.provider)} · ${num(reqs)} req/h${m.error ? " · " + esc(m.error) : ""}</span>
        <span class="bar"><i style="width:${Math.round((reqs / maxReq) * 100)}%"></i></span>
      </button></li>`;
    }).join("") || '<li class="empty">Nothing in this group yet.</li>';
  }

  function renderResearch() {
    const cfgItems = (S.cfg.research || []).map((r) => ({
      model: r.model, role: r.role || "research", summary: r.summary || "", links: r.links || [],
      provider: S.models?.models.find((m) => m.id === r.model)?.provider || "",
    }));
    const detected = (S.models?.models || [])
      .filter((m) => (m.role === "research" || m.role === "dreaming") && !cfgItems.some((c) => c.model === m.id))
      .map((m) => ({ model: m.id, role: m.role, summary: "Detected from the model name. Add a note under \"research\" in config.json.", links: [], provider: m.provider }));
    const all = [...cfgItems, ...detected];
    $("#researchList").innerHTML = all.length ? all.map((r) => `
      <article class="research-card" role="button" tabindex="0" data-provider="${esc(r.provider)}" data-model="${esc(r.model)}">
        <div class="top"><span class="name">${esc(r.model)}</span><span class="tag ${esc(r.role)}">${esc(r.role)}</span></div>
        <p>${esc(r.summary)}</p>
        ${r.links.map((l) => `<a href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">${esc(l.label || l.url)}</a>`).join("")}
      </article>`).join("") : '<p class="empty">No research or dreaming models yet. Add a "research" list in config.json.</p>';
  }

  function renderRedirects() {
    const rs = S.models?.redirects || [];
    $("#redirectList").innerHTML = rs.length ? rs.map((r) => `
      <li title="${r.resolves ? "resolves" : "target not available"}">
        <span class="alias">${esc(r.alias)}</span><span class="arrow">→</span>
        <span class="target">${esc(r.target)}</span><span class="status-dot ${r.resolves ? "" : "bad"}"></span>
      </li>`).join("") : '<li><span class="muted">No redirects configured.</span></li>';
  }

  function renderProviders() {
    const status = S.models?.providers || [];
    $("#providerList").innerHTML = S.cfg.providers.map((p) => {
      const st = status.find((s) => s.provider === p.id);
      const ok = st ? st.ok : true;
      const count = st ? st.count : "";
      return `<li>
        <span>${esc(p.label)}<br><span class="muted small">${esc(st && st.error ? st.error : (count !== "" ? count + " models" : ""))}</span></span>
        <span class="status-dot ${ok ? "" : "bad"}" title="${ok ? "reachable" : "problem"}"></span>
      </li>`;
    }).join("");
  }

  // ---------- detail sheet ----------
  function openSheet({ title, sub, body, onMount }) {
    $("#sheetTitle").textContent = title;
    $("#sheetSub").textContent = sub || "";
    $("#sheetBody").innerHTML = body;
    $("#sheetBackdrop").hidden = false;
    $("#sheet").hidden = false;
    if (onMount) onMount($("#sheetBody"));
    $("#sheetClose").focus();
  }

  function closeSheets() {
    $("#sheet").hidden = true;
    $("#offloadSheet").hidden = true;
    $("#sheetBackdrop").hidden = true;
  }

  function chainFor(name) {
    const map = {};
    (S.models?.redirects || []).forEach((r) => (map[r.alias] = r.target));
    const chain = [name];
    while (map[chain[chain.length - 1]] && chain.length < 10) chain.push(map[chain[chain.length - 1]]);
    return chain;
  }

  function openModel(pid, model, alias) {
    const prov = S.cfg.providers.find((p) => p.id === pid);
    const u = usageFor(pid, model) || { requests: 0, errors: 0, tokens: 0, avg_latency_ms: null };
    const pu = S.usage?.providers?.find((p) => p.id === pid);
    const role = roleOf(model);
    const aliases = (S.models?.redirects || []).filter((r) => r.target === model).map((r) => r.alias);
    const research = (S.cfg.research || []).find((r) => r.model === model);
    const chain = chainFor(alias || model);
    const canTest = !S.demo && prov && prov.has_key;
    const body = `
      <div class="stat-row">
        <div><b>${num(u.requests)}</b><span>requests / hour</span></div>
        <div><b>${compact(u.tokens)}</b><span>tokens / hour</span></div>
        <div><b>${u.avg_latency_ms == null ? "—" : num(u.avg_latency_ms) + " ms"}</b><span>avg latency</span></div>
      </div>
      <div class="row-actions" style="justify-content:flex-start">
        <span class="tag ${esc(role)}">${esc(role)}</span>
        <span class="muted small">provider ${esc(prov ? prov.label : pid)}${prov && prov.base_url && !S.demo ? " · " + esc(prov.base_url) : ""}</span>
      </div>
      ${research ? `<p class="muted">${esc(research.summary || "")}</p>` : ""}
      ${chain.length > 1 || aliases.length ? `<div class="redirect-chain">redirect: ${chain.map(esc).join(" → ")}${aliases.length ? " · aliases: " + aliases.map(esc).join(", ") : ""}</div>` : ""}
      ${pu ? `<div>${meterRow("Requests / min", pu.rpm, pu.limits.rpm, pu.utilization.rpm, (v) => num(v))}${meterRow("Tokens / day", pu.tokens_today, pu.limits.daily_tokens, pu.utilization.daily_tokens, (v) => compact(v))}</div>` : ""}
      <label class="small muted" for="testPrompt">Quick test${canTest ? "" : S.demo ? " (needs the live server)" : " (set the provider's API key env var)"}</label>
      <textarea class="textarea" id="testPrompt" placeholder="Say hello to ${esc(model)}" ${canTest ? "" : "disabled"}></textarea>
      <div class="row-actions">
        <button class="btn primary" id="testSend" type="button" ${canTest ? "" : "disabled"}>Send</button>
      </div>
      <div class="reply" id="testReply" aria-live="polite">${canTest ? "Reply appears here." : "Not available."}</div>`;
    openSheet({
      title: model, sub: `${prov ? prov.label : pid}`, body,
      onMount: () => {
        const send = $("#testSend");
        if (!send) return;
        send.addEventListener("click", async () => {
          const text = $("#testPrompt").value.trim();
          if (!text) return toast("Type something first");
          const reply = $("#testReply");
          reply.classList.remove("err");
          reply.textContent = "Waiting for " + model + "…";
          send.disabled = true;
          try {
            const r = await fetch("/api/chat", {
              method: "POST",
              headers: { "Content-Type": "application/json", "X-Console": "1" },
              body: JSON.stringify({ provider: pid, model, messages: [{ role: "user", content: text }], max_tokens: 256 }),
            });
            const j = await r.json();
            if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
            const content = j.choices?.[0]?.message?.content ?? JSON.stringify(j).slice(0, 800);
            reply.textContent = content;
            const served = j._console?.served;
            if (served && served !== model) toast(`Served by ${served}`);
            S.lastAct = Date.now();
            refreshUsage();
          } catch (err) {
            reply.classList.add("err");
            reply.textContent = String(err.message || err);
          } finally {
            send.disabled = false;
          }
        });
      },
    });
  }

  function openProvider(pid) {
    const prov = S.cfg.providers.find((p) => p.id === pid);
    if (!prov) return;
    const models = (S.models?.models || []).filter((m) => m.provider === pid);
    const pu = S.usage?.providers?.find((p) => p.id === pid);
    const body = `
      ${pu ? `<div>${meterRow("Requests / min", pu.rpm, pu.limits.rpm, pu.utilization.rpm, (v) => num(v))}${meterRow("Tokens / min", pu.tpm, pu.limits.tpm, pu.utilization.tpm, (v) => compact(v))}${meterRow("Tokens / day", pu.tokens_today, pu.limits.daily_tokens, pu.utilization.daily_tokens, (v) => compact(v))}</div>` : ""}
      <div class="stat-row">
        <div><b>${models.length}</b><span>models</span></div>
        <div><b>${num(pu?.requests)}</b><span>requests / hour</span></div>
        <div><b>${num(pu?.errors)}</b><span>errors / hour</span></div>
      </div>
      <div class="redirect-list">${models.map((m) => `
        <li><button class="model-item" data-kind="model" data-provider="${esc(pid)}" data-model="${esc(m.id)}" type="button" style="min-height:44px">
          <span class="model-name">${esc(m.id)}</span><span class="tag ${esc(m.role)}">${esc(m.role)}</span></button></li>`).join("")}</div>`;
    openSheet({ title: prov.label, sub: prov.base_url && !S.demo ? prov.base_url : "provider", body });
  }

  // ---------- usage map (canvas) ----------
  class UsageMap {
    constructor(canvas) {
      this.c = canvas;
      this.ctx = canvas.getContext("2d");
      this.nodes = [];
      this.edges = [];
      this.hubs = [];
      this.sleep = false;
      this.t0 = performance.now();
      this.w = 0; this.h = 0;
      new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
      this.resize();
      requestAnimationFrame((now) => this.frame(now));
    }
    resize() {
      const r = this.c.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      this.w = r.width; this.h = r.height;
      this.c.width = Math.max(1, Math.round(r.width * dpr));
      this.c.height = Math.max(1, Math.round(r.height * dpr));
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    setData(nodes, edges) {
      this.nodes = nodes;
      this.edges = edges;
      this.hubs = nodes.filter((n) => n.kind === "hub");
    }
    setSleep(on) { this.sleep = on; }
    frame(now) {
      this.draw((now - this.t0) / 1000);
      requestAnimationFrame((n) => this.frame(n));
    }
    pos(n, t) {
      if (n.kind === "hub") return { x: n.nx * this.w, y: n.ny * this.h };
      const k = this.sleep ? 0.35 : 1;
      const hub = this.hubs[n.hubIdx];
      const base = Math.min(this.w, this.h);
      const hx = hub ? hub.nx * this.w : this.w / 2;
      const hy = hub ? hub.ny * this.h : this.h / 2;
      const ang = n.ang + Math.sin(t * 0.3 * k + n.phase) * 0.07 * k;
      const rad = n.rad * base * (1 + Math.sin(t * 0.5 * k + n.phase) * 0.04 * k);
      return { x: hx + Math.cos(ang) * rad, y: hy + Math.sin(ang) * rad };
    }
    radius(n) {
      if (n.kind === "hub") return 20 + Math.min(16, Math.sqrt(n.requests || 0) * 2);
      if (n.kind === "alias") return 4.5;
      return 6 + Math.min(9, Math.sqrt(n.requests || 0) * 1.6);
    }
    color(n) {
      if (n.kind === "hub") return PROV_COLORS[n.hubIdx % PROV_COLORS.length];
      if (n.kind === "alias") return ROLE_COLOR.redirect;
      return ROLE_COLOR[n.role] || ROLE_COLOR.chat;
    }
    draw(t) {
      const ctx = this.ctx, w = this.w, h = this.h;
      if (!w || !h) return;
      const k = this.sleep ? 0.35 : 1;
      ctx.clearRect(0, 0, w, h);

      // dot grid
      ctx.fillStyle = "rgba(125,132,154,0.10)";
      for (let x = 14; x < w; x += 28) for (let y = 14; y < h; y += 28) ctx.fillRect(x, y, 1.2, 1.2);

      // sleep glow behind dreaming / research nodes
      if (this.sleep) {
        const glowy = h * 0.5;
        const g = ctx.createRadialGradient(w / 2, glowy, 20, w / 2, glowy, Math.max(w, h) * 0.6);
        g.addColorStop(0, `rgba(169,131,255,${0.10 + 0.04 * Math.sin(t * 0.8)})`);
        g.addColorStop(1, "rgba(169,131,255,0)");
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, w, h);
      }

      const P = new Map();
      this.nodes.forEach((n) => P.set(n, this.pos(n, t)));

      // edges
      for (const e of this.edges) {
        const a = P.get(e.from), b = P.get(e.to);
        if (!a || !b) continue;
        const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
        const dx = b.x - a.x, dy = b.y - a.y;
        const cx = mx - dy * 0.12, cy = my + dx * 0.12;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.quadraticCurveTo(cx, cy, b.x, b.y);
        if (e.kind === "redirect") {
          ctx.setLineDash([5, 6]);
          ctx.strokeStyle = `rgba(245,184,75,${this.sleep ? 0.25 : 0.55})`;
        } else {
          ctx.setLineDash([]);
          ctx.strokeStyle = e.kind === "research" ? `rgba(169,131,255,${this.sleep ? 0.45 : 0.3})` : `rgba(122,125,255,${this.sleep ? 0.08 : 0.22})`;
        }
        ctx.lineWidth = 1.2;
        ctx.stroke();
        ctx.setLineDash([]);

        if (e.load > 0 && e.kind !== "redirect") {
          const f = (t * 0.35 * k + e.phase) % 1;
          const px = (1 - f) * (1 - f) * a.x + 2 * (1 - f) * f * cx + f * f * b.x;
          const py = (1 - f) * (1 - f) * a.y + 2 * (1 - f) * f * cy + f * f * b.y;
          ctx.beginPath();
          ctx.arc(px, py, 2.4, 0, Math.PI * 2);
          ctx.fillStyle = "#cfd2ff";
          ctx.shadowColor = "#7a7dff";
          ctx.shadowBlur = 8;
          ctx.fill();
          ctx.shadowBlur = 0;
        }
      }

      // nodes
      ctx.font = "11px 'Noto Sans Mono', ui-monospace, monospace";
      ctx.textAlign = "center";
      for (const n of this.nodes) {
        const p = P.get(n);
        const r = this.radius(n);
        const col = this.color(n);
        const isDream = n.role === "dreaming" || n.role === "research";
        const alpha = this.sleep && !isDream && n.kind !== "hub" ? 0.3 : 1;
        n._x = p.x; n._y = p.y; n._r = r;

        ctx.globalAlpha = alpha;
        ctx.shadowColor = col;
        ctx.shadowBlur = (isDream && this.sleep) ? 18 + 8 * Math.sin(t * 2 + n.phase) : 6;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.fillStyle = n.kind === "hub" ? "rgba(20,22,32,0.95)" : "rgba(10,12,18,0.9)";
        ctx.fill();
        ctx.lineWidth = n.error ? 2.4 : 1.8;
        ctx.strokeStyle = n.error ? "#ff5d6c" : col;
        if (n.kind === "alias") ctx.setLineDash([3, 3]);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.shadowBlur = 0;

        if (n.kind === "hub" || isDream || (n.requests || 0) > 0) {
          const label = n.label.length > 18 ? n.label.slice(0, 17) + "…" : n.label;
          ctx.fillStyle = n.kind === "hub" ? "#e8eaf2" : (isDream ? "#d9ccff" : "#9aa1b6");
          ctx.fillText(label, p.x, p.y + r + 14);
        }
        ctx.globalAlpha = 1;
      }
    }
    hit(clientX, clientY) {
      const rect = this.c.getBoundingClientRect();
      const x = clientX - rect.left, y = clientY - rect.top;
      let best = null, bestD = Infinity;
      for (const n of this.nodes) {
        if (n._x == null) continue;
        const d = Math.hypot(n._x - x, n._y - y);
        if (d < n._r + 12 && d < bestD) { best = n; bestD = d; }
      }
      return best;
    }
  }

  function buildGraph() {
    if (!S.graph || !S.cfg || !S.models || !S.usage) return;
    const provs = S.cfg.providers;
    const H = provs.length || 1;
    const spacing = H > 1 ? Math.min(0.42, 0.84 / (H - 1)) : 0;
    const hubs = provs.map((p, i) => ({
      kind: "hub", id: p.id, label: p.label, provider: p.id, hubIdx: i,
      nx: 0.5 + (i - (H - 1) / 2) * spacing, ny: 0.5,
      requests: S.usage.providers.find((u) => u.id === p.id)?.requests || 0, role: "hub",
    }));
    const nodes = [...hubs];
    const byKey = new Map();
    const bucket = new Map();
    for (const m of S.models.models) {
      const hi = Math.max(0, provs.findIndex((p) => p.id === m.provider));
      if (!bucket.has(hi)) bucket.set(hi, []);
      bucket.get(hi).push(m);
    }
    const edges = [];
    for (const [hi, list] of bucket) {
      list.forEach((m, j) => {
        const u = usageFor(m.provider, m.id);
        const node = {
          kind: "model", id: m.id, label: m.id, provider: m.provider, role: m.role, hubIdx: hi,
          ang: -Math.PI / 2 + (2 * Math.PI * j) / list.length + hi * 0.4,
          rad: j % 2 ? 0.27 : 0.17,
          phase: (j * 1.7 + hi) % (Math.PI * 2),
          requests: u ? u.requests : 0, error: !!m.error,
        };
        nodes.push(node);
        byKey.set(m.id, node);
        edges.push({ from: hubs[hi], to: node, kind: m.role === "research" || m.role === "dreaming" ? "research" : "load", load: node.requests, phase: j * 0.37 });
      });
    }
    for (const r of S.models.redirects || []) {
      const target = byKey.get(r.target);
      const hubIdx = target ? target.hubIdx : 0;
      const node = {
        kind: "alias", id: r.alias, label: r.alias, provider: "", role: "redirect", hubIdx,
        ang: (target ? target.ang : 0) + 0.4, rad: 0.36, phase: 0, requests: 0,
      };
      nodes.push(node);
      edges.push({ from: node, to: target || hubs[hubIdx], kind: "redirect", load: 0, phase: 0 });
    }
    S.graph.setData(nodes, edges);
    $("#mapNote").textContent = `${S.models.models.length} models · tap a node to open it`;
  }

  // ---------- sleep / wake ----------
  function setSleep(on) {
    S.sleeping = on;
    document.body.classList.toggle("sleeping", on);
    $("#stateText").textContent = on ? "Dreaming" : "Awake";
    $("#sleepBtn").textContent = on ? "Wake" : "Sleep";
    $("#mapSleep").hidden = !on;
    S.graph?.setSleep(on);
  }

  function activity() {
    S.lastAct = Date.now();
    if (S.sleeping) setSleep(false);
  }

  // ---------- "!" offload ----------
  function buildOffloadText() {
    const snapshot = {
      generated_at: new Date().toISOString(),
      mode: S.demo ? "demo (server not reachable)" : "live",
      window: "last 60 minutes",
      providers: S.cfg.providers.map((p) => {
        const u = S.usage.providers.find((x) => x.id === p.id) || {};
        return {
          id: p.id, base_url: p.base_url, has_key: p.has_key, limits: p.limits,
          requests_60m: u.requests, errors_60m: u.errors, rpm: u.rpm, tokens_today: u.tokens_today,
          utilization_pct: u.utilization, avg_latency_ms: u.avg_latency_ms,
        };
      }),
      models: (S.models?.models || []).map((m) => ({ provider: m.provider, id: m.id, role: m.role, source: m.source, error: m.error })),
      redirects: S.models?.redirects || [],
      research: S.cfg.research || [],
      provider_status: S.models?.providers || [],
    };
    return [
      "I run a local AI Console on my Fedora KDE Plasma desktop. It proxies my api-cluster and qwen-api endpoints.",
      "Snapshot below (no API keys). Please:",
      "1. Say which providers are near their limits and what to change.",
      "2. Check the redirect table for dangling or risky aliases.",
      "3. Suggest which models should be research or dreaming models, and why.",
      "4. Propose concrete edits to config.json or server.py. Ask before changing anything.",
      "",
      "```json",
      JSON.stringify(snapshot, null, 2),
      "```",
    ].join("\n");
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    }
  }

  function openOffload() {
    const text = buildOffloadText();
    $("#offloadText").value = text;
    $("#offloadNote").textContent = text.length > 6000
      ? "The snapshot is long. Copy it, then paste it into Claude. Open in Claude will open a new chat with a short note."
      : "Open in Claude starts a new chat with this snapshot prefilled.";
    $("#offloadSheet").hidden = false;
    $("#sheetBackdrop").hidden = false;
  }

  // ---------- data loops ----------
  // A failed poll keeps the last good data; only a failed first /api/config switches to demo mode.
  async function refreshUsage() {
    try {
      S.usage = S.demo ? demoUsage(S.cfg, S.models) : await getJSON("/api/usage");
    } catch {
      S.usage = S.usage || emptyUsage();
    }
    renderKPIsAndCharts();
    renderModels();
    buildGraph();
  }

  async function refreshModels() {
    try {
      S.models = S.demo ? demoModels() : await getJSON("/api/models");
    } catch {
      S.models = S.models || { models: [], providers: [], redirects: [] };
    }
    renderModels();
    renderResearch();
    renderRedirects();
    renderProviders();
    buildGraph();
  }

  function enterDemo() {
    S.demo = true;
    $("#demoBanner").hidden = false;
    S.cfg = demoConfig();
    S.models = demoModels();
    S.usage = demoUsage(S.cfg, S.models);
  }

  async function boot() {
    try {
      S.cfg = await getJSON("/api/config");
      S.demo = false;
    } catch {
      enterDemo();
    }
    if (!S.cfg) enterDemo();
    await refreshModels();
    await refreshUsage();
    renderResearch();
    setInterval(refreshUsage, 5000);
    setInterval(refreshModels, 60000);
  }

  // ---------- wiring ----------
  function wire() {
    const canvas = $("#map");
    S.graph = new UsageMap(canvas);
    canvas.addEventListener("click", (ev) => {
      const n = S.graph.hit(ev.clientX, ev.clientY);
      if (!n) return;
      if (n.kind === "hub") return openProvider(n.provider);
      if (n.kind === "alias") {
        const target = (S.models?.redirects || []).find((r) => r.alias === n.id);
        return openModel(S.models.models.find((m) => m.id === target?.target)?.provider || "", target?.target || n.id, n.id);
      }
      openModel(n.provider, n.id);
    });

    $("#modelList").addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-kind]");
      if (!btn) return;
      if (btn.dataset.kind === "model") openModel(btn.dataset.provider, btn.dataset.model);
      if (btn.dataset.kind === "redirect") {
        const target = btn.dataset.target;
        const prov = S.models.models.find((m) => m.id === target)?.provider || "";
        openModel(prov, target, btn.dataset.alias);
      }
    });

    $("#researchList").addEventListener("click", (ev) => {
      if (ev.target.closest("a")) return;
      const card = ev.target.closest(".research-card");
      if (card) openModel(card.dataset.provider, card.dataset.model);
    });
    $("#researchList").addEventListener("keydown", (ev) => {
      if ((ev.key === "Enter" || ev.key === " ") && ev.target.classList.contains("research-card")) {
        ev.preventDefault();
        openModel(ev.target.dataset.provider, ev.target.dataset.model);
      }
    });

    $$chips().forEach((chip) => chip.addEventListener("click", () => {
      S.filter = chip.dataset.filter;
      $$chips().forEach((c) => c.classList.toggle("on", c === chip));
      renderModels();
    }));

    $("#sheetClose").addEventListener("click", closeSheets);
    $("#sheetBackdrop").addEventListener("click", closeSheets);
    $("#offloadClose").addEventListener("click", closeSheets);
    document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closeSheets(); });

    $("#sleepBtn").addEventListener("click", () => setSleep(!S.sleeping));
    $("#wakeBtn").addEventListener("click", () => setSleep(false));
    $("#refreshBtn").addEventListener("click", () => { refreshModels(); refreshUsage(); toast("Refreshed"); });

    $("#offloadBtn").addEventListener("click", openOffload);
    $("#copyBtn").addEventListener("click", async () => {
      toast((await copyText($("#offloadText").value)) ? "Copied" : "Copy failed: select the text and copy it");
    });
    $("#openClaudeBtn").addEventListener("click", async () => {
      const text = $("#offloadText").value;
      if (text.length > 6000) {
        await copyText(text);
        window.open("https://claude.ai/new?q=" + encodeURIComponent("I pasted an AI Console snapshot from my clipboard. Please review it."), "_blank", "noopener");
        toast("Snapshot copied. Paste it into the new chat.");
      } else {
        window.open("https://claude.ai/new?q=" + encodeURIComponent(text), "_blank", "noopener");
      }
    });

    ["pointerdown", "keydown", "touchstart", "wheel"].forEach((evt) =>
      window.addEventListener(evt, activity, { passive: true }));
    setInterval(() => {
      if (!S.sleeping && Date.now() - S.lastAct > SLEEP_AFTER_MS) setSleep(true);
    }, 10000);

    const tick = () => {
      const d = new Date();
      $("#clock").textContent = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    };
    tick();
    setInterval(tick, 15000);
  }

  function $$chips() { return Array.from(document.querySelectorAll(".chip")); }

  wire();
  boot();
})();
