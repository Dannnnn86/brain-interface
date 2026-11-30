#!/usr/bin/env node
/**
 * beam-session-bridge — BEAM ⇄ opencode session remote control (v0.8).
 *
 * Watches the #Sessions child channels in BEAM. When Dan types a message in a
 * session's channel, this bridge injects it into that live opencode session
 * with `opencode run -s <id> --auto`, waits for the turn to finish, and posts
 * the assistant's final answer back into the channel — so the phone becomes a
 * proper remote chat with the laptop agent.
 *
 * Design rules:
 *  - node builtins only (fetch + child_process), no npm deps.
 *  - never injects its own messages (only created_by === "dan-phone").
 *  - one run per session at a time; messages that arrive mid-run are picked up
 *    on the next poll (they stay queued in BEAM).
 *  - cursors + processed ids persist in a small JSON file, so a restart never
 *    replays a prompt.
 *  - fails silent: relay down just means "try again next tick".
 *
 * Usage:
 *   node beam-session-bridge.mjs --token-file beam-token.txt [--server URL]
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';

/* ----------------------------- config ----------------------------- */

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const SERVER = (arg('--server', process.env.BEAM_URL || 'http://100.71.157.83:8420')).replace(/\/+$/, '');
const TOKEN_FILE = arg('--token-file', path.join(os.homedir(), 'beam-token.txt'));
const POLL_MS = Number(arg('--poll-ms', process.env.BEAM_POLL_MS || 3000));
const OPENCODE = arg('--opencode', process.env.OPENCODE_BIN || 'opencode');
const VAULT = arg('--vault', process.env.BEAM_VAULT || 'D:\\documents\\personal\\main_vault');
const CATALOG_LIMIT = Number(arg('--catalog-limit', 20));
const RUN_TIMEOUT_MS = 30 * 60_000;
const STATE_FILE = arg('--state', path.join(os.homedir(), '.beam-session-bridge.json'));
/** --dry-run: log what would be injected, never spawn a run or move cursors. */
const DRY = args.includes('--dry-run');
const LOG_FILE = path.join(os.homedir(), '.beam-session-bridge.log');
const DEVICE = 'laptop-ai'; // posts replies as the AI side

/* ----------------------------- helpers ---------------------------- */

function log(msg) {
  const line = `[${new Date().toISOString().slice(0, 19)}] ${msg}`;
  try { console.log(line); } catch {}
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch {}
  // keep the log small
  try {
    if (fs.statSync(LOG_FILE).size > 1_000_000) fs.writeFileSync(LOG_FILE, '');
  } catch {}
}

function loadToken() {
  const txt = fs.readFileSync(TOKEN_FILE, 'utf8');
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/^([a-z0-9-]+)=(\S+)$/i);
    if (m && m[1] === DEVICE) return m[2].trim();
  }
  throw new Error(`no ${DEVICE}= token in ${TOKEN_FILE}`);
}

const TOKEN = loadToken();

async function api(method, p, body) {
  const res = await fetch(SERVER + p, {
    method,
    headers: {
      'X-Beam-Token': TOKEN,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const txt = await res.text();
  let json = null;
  try { json = JSON.parse(txt); } catch {}
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status} ${txt.slice(0, 120)}`);
  return json;
}

/* ----------------------------- state ------------------------------ */

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { cursors: {}, done: {} };
  }
}
function saveState(s) {
  try {
    // done map only needs recent ids — keep the last 500.
    const ids = Object.keys(s.done).map(Number).sort((a, b) => a - b);
    for (const id of ids.slice(0, Math.max(0, ids.length - 500))) delete s.done[id];
    fs.writeFileSync(STATE_FILE, JSON.stringify(s));
  } catch (e) {
    log(`state save failed: ${e.message}`);
  }
}

const state = loadState();
const busy = new Set(); // channelId currently running a turn

/* --------------------------- opencode ----------------------------- */

/**
 * Live sessions from the relay's brain deck (authoritative: full ids + titles).
 * Cache 15 s so a busy phone poll doesn't hammer the relay.
 */
let deck = { at: 0, live: [] };

async function liveSessions() {
  if (Date.now() - deck.at < 15_000 && deck.live.length) return deck.live;
  try {
    const r = await api('GET', '/brain/sessions');
    if (r && Array.isArray(r.live)) deck = { at: Date.now(), live: r.live };
  } catch {
    /* keep the last deck */
  }
  return deck.live;
}

function shortOf(sessionId) {
  return sessionId.replace(/_/g, '').slice(0, 6); // ses_de7… -> sesde7
}

/** Run one prompt in a live session; resolves with the final text. */
function runPrompt(sessionId, text) {
  return new Promise((resolve) => {
    const child = spawn(OPENCODE, ['run', '-s', sessionId, '--auto', text], {
      shell: true,
      windowsHide: true,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (err += d.toString()));
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
    }, RUN_TIMEOUT_MS);
    child.on('close', (code) => {
      clearTimeout(timer);
      // Strip CLI chrome: ANSI codes, "> build · model" header, retry notices.
      const clean = out
        .replace(/\x1b\[[0-9;]*m/g, '')
        .split(/\r?\n/)
        .filter((l) => {
          const t = l.trim();
          if (!t) return false;
          if (t.startsWith('> ')) return false;
          if (/retrying|Timed out waiting for response headers/i.test(t)) return false;
          return true;
        })
        .join('\n')
        .trim();
      if (code !== 0 && !clean) {
        log(`run failed (${code}): ${err.trim().slice(0, 200)}`);
        resolve(null);
      } else {
        resolve(clean || null);
      }
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      log(`run spawn error: ${e.message}`);
      resolve(null);
    });
  });
}

/* --------------------------- catalog ------------------------------ */

/**
 * Publish the laptop's session catalog (project-scoped, newest first) so the
 * relay can mirror sessions that are open but idle — the live deck is
 * event-driven and empties on brain restarts.
 */
async function publishCatalog() {
  return new Promise((resolve) => {
    const child = spawn(OPENCODE, ['session', 'list'], {
      shell: true,
      cwd: VAULT,
      windowsHide: true,
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', () => {});
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolve([]); }, 25_000);
    child.on('close', async () => {
      clearTimeout(timer);
      const rows = [];
      for (const line of out.split(/\r?\n/)) {
        const m = line.match(/^(ses_[A-Za-z0-9]+)\t(.+)\t(.+)$/);
        if (m) rows.push({ id: m[1], title: m[2].trim(), updated: Date.parse(m[3]) || 0 });
      }
      if (!rows.length) return resolve([]);
      const top = rows.slice(0, CATALOG_LIMIT);
      try {
        await api('POST', '/sessions/catalog', { sessions: top });
        log(`catalog published: ${top.length} sessions`);
      } catch (e) {
        log(`catalog publish failed: ${e.message}`);
      }
      resolve(top);
    });
    child.on('error', () => { clearTimeout(timer); resolve([]); });
  });
}

/* ------------------------------ loop ------------------------------ */

function channelShort(name) {
  const m = (name || '').match(/·\s*(\w{4,8})\s*$/);
  return m ? m[1].toLowerCase() : null;
}

async function tick() {
  let chans;
  try {
    chans = (await api('GET', '/channels')).channels || [];
  } catch {
    return; // relay down / tailnet asleep
  }
  const sessionsRoot = chans.find((c) => c.name === 'Sessions');
  if (!sessionsRoot) return;
  const kids = chans.filter((c) => c.parent === sessionsRoot.id && !c.archived);
  if (!kids.length) return;

  const live = await liveSessions();
  if (!live.length) return;

  // Short6 is NOT unique (ses_de7b… and ses_de7c… both look like "sesde7").
  // Disambiguate by title: channel "cctv · sesde7" -> title "cctv".
  function channelTitle(name) {
    return (name || '').split('·')[0].trim();
  }
  function resolve(ch) {
    const short = channelShort(ch.name);
    if (!short) return null;
    const cands = live.filter((s) => shortOf(s.id) === short);
    if (cands.length === 1) return cands[0].id;
    if (cands.length > 1) {
      const title = channelTitle(ch.name).toLowerCase();
      const exact = cands.find((s) => (s.title || '').toLowerCase() === title);
      if (exact) return exact.id;
      log(`ambiguous session for "${ch.name}" (${cands.map((s) => s.title).join(' / ')}) — skipped`);
      return null;
    }
    return null;
  }

  for (const ch of kids) {
    if (busy.has(ch.id)) continue;
    // v0.9: prefer the relay's exact binding; fall back to title+short6.
    const sessionId = ch.session_id || resolve(ch);
    if (!sessionId) continue;

    const cursor = state.cursors[ch.id] || 0;
    let msgs;
    try {
      const r = await api('GET', `/channels/${ch.id}/messages?after=${cursor}&limit=20`);
      msgs = r.messages || [];
    } catch {
      continue;
    }
    for (const m of msgs) {
      state.cursors[ch.id] = Math.max(cursor, m.id);
      if (m.id <= cursor) continue;
      if (m.created_by !== 'dan-phone') continue;   // never self-trigger
      if (m.type !== 'text') continue;              // prompts are text only
      if (!m.text || m.text.trim().length < 1) continue;

      if (DRY) {
        log(`[dry] would inject into ${sessionId}: ${m.text.slice(0, 60)}`);
        break;
      }
      busy.add(ch.id);
      log(`→ session ${sessionId}: ${m.text.slice(0, 60)}`);
      // v1.0: stamp "agent working" so the phone shows a live indicator.
      api('POST', '/agent/status', { session_id: sessionId, working: true })
        .catch(() => {});
      runPrompt(sessionId, m.text).then(async (reply) => {
        busy.delete(ch.id);
        api('POST', '/agent/status', { session_id: sessionId, working: false })
          .catch(() => {});
        if (reply) {
          try {
            await api('POST', `/channels/${ch.id}/messages`, {
              type: 'text',
              text: reply.slice(0, 4000),
            });
            log(`← session ${sessionId}: ${reply.slice(0, 60)}`);
          } catch (e) {
            log(`reply post failed: ${e.message}`);
          }
        }
        saveState(state);
      });
      break; // one prompt per channel per tick
    }
    saveState(state);
  }
}

async function main() {
  log(`beam-session-bridge up — server=${SERVER} poll=${POLL_MS}ms vault=${VAULT}`);
  let lastCatalog = 0;
  for (;;) {
    try {
      if (Date.now() - lastCatalog > 60_000) {
        lastCatalog = Date.now();
        await publishCatalog();
      }
      await tick();
    } catch (e) {
      log(`tick error: ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

// Long-run reliability: never die on a stray rejection/exception. The
// watchdog restarts us if the process is actually gone; this covers the
// "alive but threw" case.
process.on('unhandledRejection', (e) => {
  try { log(`unhandledRejection: ${e && e.message ? e.message : e}`); } catch {}
});
process.on('uncaughtException', (e) => {
  try { log(`uncaughtException: ${e && e.message ? e.message : e}`); } catch {}
});

main();
