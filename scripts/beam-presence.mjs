#!/usr/bin/env node
/**
 * beam-presence — exact "open sessions" reporter for the BEAM Sessions mirror
 * (v0.9.2).
 *
 * Reads the OpenCode desktop's own DOM over the Chrome DevTools Protocol and
 * publishes the tabs it is actually showing to the relay (`POST /sessions/open`).
 * The relay then mirrors exactly that set: closing a tab removes it from the
 * phone within seconds.
 *
 * Requires the desktop to be launched with remote debugging:
 *   opencode-desktop --remote-debugging-port=9222
 * (or add that flag to the app shortcut). Until then this script idles and
 * retries every 15 s — harmless, and the relay falls back to the catalog.
 *
 * Zero dependencies: uses Node's global WebSocket (Node >= 22).
 */

import fs from 'fs';
import path from 'path';
import os from 'os';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const SERVER = (arg('--server', process.env.BEAM_URL || 'http://100.71.157.83:8420')).replace(/\/+$/, '');
const TOKEN_FILE = arg('--token-file', path.join(os.homedir(), 'beam-token.txt'));
const CDP_PORT = Number(arg('--port', process.env.CDP_PORT || 9222));
const POLL_MS = Number(arg('--poll-ms', 5000));

function token() {
  const txt = fs.readFileSync(TOKEN_FILE, 'utf8');
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/^([a-z0-9-]+)=(\S+)$/i);
    if (m && m[1] === 'laptop-ai') return m[2].trim();
  }
  throw new Error(`no laptop-ai token in ${TOKEN_FILE}`);
}
const TOKEN = token();

function log(msg) {
  console.log(`[${new Date().toISOString().slice(0, 19)}] ${msg}`);
}

/* ---------------------------- CDP helpers ---------------------------- */

async function targets() {
  const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`, {
    signal: AbortSignal.timeout(3000),
  });
  return res.json();
}

/** Evaluate an expression in a page target; returns the parsed JSON value. */
function evaluate(wsUrl, expression, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      return resolve(null);
    }
    const done = (v) => {
      try { ws.close(); } catch {}
      resolve(v);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    ws.onopen = () => {
      ws.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true, awaitPromise: true },
      }));
    };
    ws.onmessage = (ev) => {
      clearTimeout(timer);
      try {
        const msg = JSON.parse(ev.data);
        const raw = msg?.result?.result?.value;
        done(raw === undefined || raw === null ? null : raw);
      } catch {
        done(null);
      }
    };
    ws.onerror = () => { clearTimeout(timer); done(null); };
  });
}

// Three strategies, most precise first. Each returns [{id,title}].
const EXPR = `(() => {
  const out = [];
  const push = (id, title) => {
    if (!id || !/^ses_[A-Za-z0-9]+$/.test(id)) return;
    if (out.some((o) => o.id === id)) return;
    out.push({ id, title: (title || '').trim().slice(0, 120) });
  };
  // 1) explicit data attributes in the session sidebar
  document.querySelectorAll('[data-session-id]').forEach((el) => {
    push(el.getAttribute('data-session-id'), el.textContent);
  });
  // 2) links / buttons carrying a session id anywhere in the DOM
  if (!out.length) {
    document.querySelectorAll('a[href*="ses_"], [data-id^="ses_"]').forEach((el) => {
      const raw = el.getAttribute('href') || el.getAttribute('data-id') || '';
      const m = raw.match(/ses_[A-Za-z0-9]+/);
      if (m) push(m[0], el.textContent);
    });
  }
  // 3) localStorage values that mention session ids (last resort)
  if (!out.length) {
    try {
      for (const k of Object.keys(localStorage)) {
        const v = localStorage.getItem(k) || '';
        const re = /ses_[A-Za-z0-9]{20,}/g;
        let m;
        while ((m = re.exec(v))) push(m[0], '');
      }
    } catch {}
  }
  return JSON.stringify(out.slice(0, 60));
})()`;

/* ------------------------------ publish ------------------------------ */

async function publish(list) {
  const res = await fetch(SERVER + '/sessions/open', {
    method: 'POST',
    headers: { 'X-Beam-Token': TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessions: list }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

async function tick() {
  let list;
  try {
    list = await targets();
  } catch {
    return false; // CDP not enabled — stay quiet
  }
  const pages = (list || []).filter(
    (t) => t.type === 'page' && /opencode/i.test(t.url || ''),
  );
  for (const page of pages) {
    const raw = await evaluate(page.webSocketDebuggerUrl, EXPR);
    if (typeof raw !== 'string') continue;
    let sessions;
    try { sessions = JSON.parse(raw); } catch { continue; }
    if (Array.isArray(sessions) && sessions.length) {
      await publish(sessions);
      log(`open set: ${sessions.length} sessions (${sessions.slice(0, 3).map((s) => s.title || s.id.slice(-6)).join(', ')}…)`);
      return true;
    }
  }
  return false;
}

async function main() {
  log(`beam-presence up — cdp=:${CDP_PORT} relay=${SERVER}`);
  for (;;) {
    try {
      await tick();
    } catch (e) {
      log(`tick error: ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

main();
