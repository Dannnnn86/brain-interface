/**
 * brain-interface — fail-silent reporter plugin for the Brain Interface.
 * OpenCode V2 (2.3.x) port.
 *
 * Forwards *interesting* opencode session events to the Brain Interface server
 * over HTTP so the 3D visualization can render live activity.
 *
 * V2 plugin contract (breaking change from V1):
 *   - a plugin is a DIRECTORY loaded via `plugins` in opencode.json(c)
 *   - the entrypoint default-exports `{ id, setup(ctx) }`
 *   - events arrive through `ctx.event.subscribe({ signal })`
 *   - event payloads live under `event.data` (V1 used `event.properties`)
 *
 * Design rules (unchanged from V1):
 *   - ZERO npm dependencies (node builtins only; fetch is global).
 *   - Fire-and-forget POSTs with a 2s abort timeout — never awaited.
 *   - Backoff after failures: 30s of silence while the server is down.
 *   - Fails safe: any error here is swallowed.
 *
 * Process singleton: V2 loads a plugin instance per location (project). One
 * subscription serves them all — otherwise every open project would double
 * post events and reset the live deck.
 *
 * Config via env:
 *   BRAIN_SERVER   server base URL   (default http://127.0.0.1:3030)
 */

import path from 'path';
import fs from 'fs';

const SERVER = (process.env.BRAIN_SERVER || 'http://127.0.0.1:3030').replace(/\/+$/, '');
const POST_TIMEOUT_MS = 2000;
const FAILURE_BACKOFF_MS = 30_000;
const ACTIVITY_MIN_GAP_MS = 1500;
const IDLE_DEDUPE_MS = 2000;
const PAYLOAD_MIN_GAP_MS = 5000;
// Payload estimate calibration: raw text/output lengths * JSON overhead.
const PAYLOAD_OVERHEAD = 1.25;
const PAYLOAD_PART_FIXED = 600;
const MAX_TRACKED = 500;

/* ------------------------------------------------------------------ */
/* Vault discovery (same signature walk as session-logger)             */
/* ------------------------------------------------------------------ */

function looksLikeVault(dir) {
  try {
    return (
      fs.existsSync(path.join(dir, 'Home.md')) &&
      fs.existsSync(path.join(dir, 'log.md')) &&
      fs.existsSync(path.join(dir, 'sessions'))
    );
  } catch {
    return false;
  }
}

/** Walk upward for the vault root; null when none found. */
function findVault(directory) {
  let dir = directory;
  if (!dir) return null;
  while (true) {
    if (looksLikeVault(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Reporter state                                                      */
/* ------------------------------------------------------------------ */

const state = {
  lastFailureAt: 0,
  lastActivityAt: new Map(),   // sessionId -> ms (throttle activity posts)
  lastIdleAt: new Map(),       // sessionId -> ms (dedupe status+idle pair)
  toolCalls: new Map(),        // callId -> { name, startedAt }
  titles: new Map(),           // sessionId -> title
  models: new Map(),           // sessionId -> model id
  agents: new Map(),           // sessionId -> agent id (youtube/trend-scout…)
  payloadKeys: new Set(),      // payload part keys already counted
  payloadBySession: new Map(), // sessionId -> estimated bytes
  lastPayloadAt: new Map(),    // sessionId -> ms (throttle payload posts)
  sent: 0,
};

function prune(map, max = MAX_TRACKED) {
  if (map.size <= max) return;
  const excess = map.size - max;
  let i = 0;
  for (const key of map.keys()) {
    map.delete(key);
    if (++i >= excess) break;
  }
}

function serverReachable() {
  return Date.now() - state.lastFailureAt > FAILURE_BACKOFF_MS;
}

/** Fire-and-forget POST (never awaited by callers). */
function post(event) {
  if (!serverReachable()) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  fetch(`${SERVER}/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(event),
    signal: controller.signal,
  })
    .then((res) => {
      clearTimeout(timer);
      if (res.ok) {
        state.sent += 1;
        state.lastFailureAt = 0;
      } else {
        state.lastFailureAt = Date.now();
      }
    })
    .catch(() => {
      clearTimeout(timer);
      state.lastFailureAt = Date.now();
    });
}

function textSnippet(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/\s+/g, ' ').trim().slice(0, 120);
}

function titleFor(sessionId) {
  return state.titles.get(sessionId) || undefined;
}

function modelFor(sessionId) {
  return state.models.get(sessionId) || undefined;
}

function rememberModel(sessionId, model) {
  if (!model || typeof model !== 'object') return;
  const id = [model.providerID, model.id].filter(Boolean).join('/');
  if (id) state.models.set(sessionId, id.slice(0, 120));
}

function agentFor(sessionId) {
  return state.agents.get(sessionId) || undefined;
}

function baseEvent(sessionId, type, extra = {}) {
  return {
    type,
    sessionId,
    at: Date.now(),
    title: titleFor(sessionId),
    model: modelFor(sessionId),
    agent: agentFor(sessionId),
    ...extra,
  };
}

/* ------------------------------------------------------------------ */
/* Payload estimate (NVIDIA-cap guard)                                 */
/* ------------------------------------------------------------------ */

/**
 * Count incremental text/output growth once per part key and emit a
 * `session.payload` estimate (throttled). Cheap: only string lengths.
 */
function trackPayload(sessionId, key, len) {
  if (!sessionId || !key || len <= 0) return;
  if (state.payloadKeys.has(key)) return;
  state.payloadKeys.add(key);
  prune(state.payloadKeys);

  const est = (state.payloadBySession.get(sessionId) || 0) + len;
  state.payloadBySession.set(sessionId, est);

  const now = Date.now();
  if (now - (state.lastPayloadAt.get(sessionId) || 0) < PAYLOAD_MIN_GAP_MS) return;
  state.lastPayloadAt.set(sessionId, now);
  prune(state.lastPayloadAt);
  post(
    baseEvent(sessionId, 'session.payload', {
      payloadBytes: Math.round(est * PAYLOAD_OVERHEAD + PAYLOAD_PART_FIXED),
    }),
  );
}

/** Approximate the byte weight of a tool result content array. */
function contentLength(content) {
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.text === 'string') total += item.text.length;
    else if (typeof item.content === 'string') total += item.content.length;
    else if (typeof item.path === 'string') total += item.path.length;
  }
  return total;
}

/* ------------------------------------------------------------------ */
/* Event mapping (V2 event stream -> Brain Interface wire protocol)    */
/* ------------------------------------------------------------------ */

function handleEvent(event) {
  if (!event || typeof event !== 'object') return;
  const data = event.data || {};
  const sessionId = typeof data.sessionID === 'string' ? data.sessionID : undefined;
  const at = Number.isFinite(event.created) ? event.created : Date.now();

  switch (event.type) {
    /* ---------------- session lifecycle ---------------- */
    case 'session.created': {
      if (!sessionId) return;
      if (typeof data.title === 'string' && data.title) {
        state.titles.set(sessionId, data.title.slice(0, 200));
      }
      if (typeof data.agent === 'string' && data.agent) {
        state.agents.set(sessionId, data.agent.slice(0, 120));
      }
      rememberModel(sessionId, data.model);
      prune(state.titles);
      prune(state.models);
      prune(state.agents);
      post(baseEvent(sessionId, 'session.start'));
      return;
    }

    // Agent switched mid-session — update the map; the next posted event
    // carries it (no synthetic event, so live counters stay honest).
    case 'session.agent.selected': {
      if (!sessionId) return;
      if (typeof data.agent === 'string' && data.agent) {
        state.agents.set(sessionId, data.agent.slice(0, 120));
        prune(state.agents);
      }
      return;
    }

    case 'session.renamed': {
      if (!sessionId) return;
      if (typeof data.title === 'string' && data.title) {
        state.titles.set(sessionId, data.title.slice(0, 200));
        prune(state.titles);
      }
      return;
    }

    case 'session.step.started': {
      if (!sessionId) return;
      rememberModel(sessionId, data.model);
      return;
    }

    case 'session.execution.started': {
      if (!sessionId) return;
      // A new prompt turn began — make sure the deck has this session.
      post(baseEvent(sessionId, 'session.start'));
      return;
    }

    case 'session.status': {
      if (!sessionId) return;
      if (data.status && data.status.type === 'idle') postIdle(sessionId, at);
      return;
    }

    case 'session.idle': {
      if (!sessionId) return;
      postIdle(sessionId, at);
      return;
    }

    case 'session.execution.failed': {
      if (!sessionId) return;
      const err = data.error;
      post(baseEvent(sessionId, 'session.error', {
        error: textSnippet(typeof err === 'string' ? err : err?.message || 'session error'),
      }));
      return;
    }

    /* ---------------- tools ---------------- */
    case 'session.tool.input.started': {
      if (!sessionId || !data.id) return;
      state.toolCalls.set(String(data.id), {
        name: String(data.name || 'tool').slice(0, 60),
        startedAt: at,
      });
      prune(state.toolCalls);
      return;
    }

    case 'session.tool.input.ended': {
      if (!sessionId || !data.id) return;
      const callId = String(data.id);
      const meta = state.toolCalls.get(callId) || {};
      const args = typeof data.text === 'string' ? data.text : '';
      trackPayload(sessionId, `tin:${callId}`, args.length);
      post(baseEvent(sessionId, 'tool.call', {
        tool: String(meta.name || 'tool').slice(0, 60),
        argsSummary: textSnippet(args),
      }));
      return;
    }

    case 'session.tool.success':
    case 'session.tool.failed': {
      if (!sessionId || !data.id) return;
      const callId = String(data.id);
      const meta = state.toolCalls.get(callId) || {};
      const ok = event.type === 'session.tool.success';
      const started = meta.startedAt;
      if (ok) trackPayload(sessionId, `tout:${callId}`, contentLength(data.content));
      post(baseEvent(sessionId, 'tool.result', {
        tool: String(meta.name || 'tool').slice(0, 60),
        ok,
        durationMs: started ? Math.max(0, at - started) : undefined,
        error: ok ? undefined : textSnippet(data.error?.message || 'tool error'),
      }));
      state.toolCalls.delete(callId);
      return;
    }

    /* ---------------- text + usage ---------------- */
    case 'session.text.ended': {
      if (!sessionId) return;
      const text = typeof data.text === 'string' ? data.text : '';
      trackPayload(sessionId, `txt:${data.assistantMessageID}:${data.ordinal}`, text.length);
      const last = state.lastActivityAt.get(sessionId) || 0;
      if (Date.now() - last < ACTIVITY_MIN_GAP_MS) return;
      state.lastActivityAt.set(sessionId, Date.now());
      prune(state.lastActivityAt);
      post(baseEvent(sessionId, 'session.activity', { text: textSnippet(text) }));
      return;
    }

    case 'session.usage.updated': {
      if (!sessionId) return;
      const t = data.tokens || {};
      post(baseEvent(sessionId, 'session.tokens', {
        tokens: {
          input: t.input || 0,
          output: t.output || 0,
          reasoning: t.reasoning || 0,
          cacheRead: t.cache?.read || 0,
          cacheWrite: t.cache?.write || 0,
        },
        cost: typeof data.cost === 'number' ? Math.round(data.cost * 100000) / 100000 : 0,
      }));
      return;
    }

    default:
      return;
  }
}

/** Status and idle arrive together — emit `session.idle` once. */
function postIdle(sessionId, at) {
  const last = state.lastIdleAt.get(sessionId) || 0;
  if (at - last < IDLE_DEDUPE_MS) return;
  state.lastIdleAt.set(sessionId, at);
  prune(state.lastIdleAt);
  post(baseEvent(sessionId, 'session.idle'));
}

/* ------------------------------------------------------------------ */
/* Process-level lifecycle (one subscription for every location)       */
/* ------------------------------------------------------------------ */

function lifecycle() {
  const g = globalThis;
  if (!g.__brainInterface) {
    g.__brainInterface = {
      // A new server process = a new opencode run (live deck reset).
      runId: `${process.pid.toString(36)}-${Date.now().toString(36)}`,
      refs: 0,
      started: false,
      controller: null,
    };
  }
  return g.__brainInterface;
}

async function consume(ctx, signal) {
  // Supervisor: if the event stream ever ENDS (server event-bus hiccup,
  // idle timeout) resubscribe after a short delay instead of silently
  // going deaf forever. Abort = real unload → stop.
  while (!signal.aborted) {
    try {
      for await (const event of ctx.event.subscribe({ signal })) {
        try {
          handleEvent(event);
          void ensureTitle(ctx, event);
        } catch {
          // Fail silent — one bad event must never break the stream.
        }
      }
    } catch (err) {
      if (signal.aborted) return; // aborted on unload
    }
    if (signal.aborted) return;
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 5_000);
      if (typeof t.unref === 'function') t.unref();
      signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
    });
  }
}

/* v2.x streams no titles (session.created rarely carries one and usually
 * never fires for pre-existing sessions), so fetch each session's title
 * once through the plugin client and re-announce it to the server. */
const titlePending = new Set();
async function ensureTitle(ctx, event) {
  const data = (event && event.data) || {};
  const id = typeof data.sessionID === 'string' ? data.sessionID : undefined;
  if (!id || titlePending.has(id) || state.titles.has(id)) return;
  if (!ctx || typeof ctx.session?.get !== 'function') return;
  titlePending.add(id);
  try {
    // V2 client shapes: { sessionID } at top level; older builds use path.
    let r = null;
    let lastErr = null;
    for (const arg of [{ sessionID: id }, { path: { sessionID: id } }, { path: { id } }]) {
      try { r = await ctx.session.get(arg); break; } catch (e) { lastErr = e; }
    }
    if (!r) throw lastErr || new Error('session.get unavailable');
    const info = r && typeof r === 'object' && r.data ? r.data : r;
    const title = info && typeof info.title === 'string' ? info.title : '';
    if (title) {
      state.titles.set(id, title.slice(0, 200));
      post(baseEvent(id, 'session.start'));   // re-announce carrying the title
    }
  } catch {
    // cosmetic only — the deck works with "Live session"
  } finally {
    titlePending.delete(id);
  }
}

/* ------------------------------------------------------------------ */
/* Plugin                                                              */
/* ------------------------------------------------------------------ */

export default {
  id: 'brain-interface',

  async setup(ctx) {
    const life = lifecycle();
    life.refs += 1;

    // Vault discovery is a sanity check only — the server owns its own vault.
    const vault = findVault(ctx?.location?.directory);
    void vault;

    if (!life.started) {
      life.started = true;
      // Handshake: tells the server a fresh opencode run began, so the live
      // deck shows only this run's sessions (previous ones stay replayable).
      post({ type: 'runtime.start', sessionId: 'runtime', runId: life.runId, at: Date.now() });
      life.controller = new AbortController();
      void consume(ctx, life.controller.signal);
    }

    return () => {
      life.refs = Math.max(0, life.refs - 1);
      if (life.refs === 0) {
        life.controller?.abort();
        life.controller = null;
        life.started = false;
      }
    };
  },
};
