/**
 * qa-interact.js — interaction regression test for the brain interface.
 *
 * Drives a real headless Chrome over CDP and exercises the interaction layer:
 *   1. map mode: click near a provider label position → detail panel opens
 *   2. Esc → detail panel closes
 *   3. mode pill button click → back to brain mode
 *   4. keyboard "1" → frontal lobe opens AGENTS mode (roster + pick test)
 *   5. session card click → detail opens with session title
 *   6. Space → PAUSED badge; Space again → badge gone
 *   7-8. replay: picker + timeline playback
 *
 * Usage: node scripts/qa-interact.js [url]
 * Exit 0 = all checks pass.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const URL_ARG = process.argv[2] || 'http://localhost:4200/?mode=map';
const DEBUG_PORT = 9225;

const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
];
const chromePath = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!chromePath) {
  console.error('no Chrome/Edge found');
  process.exit(1);
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const profileDir = path.join(os.tmpdir(), `brain-interact-profile-${Date.now()}`);
const chrome = spawn(
  chromePath,
  [
    '--headless=new',
    '--enable-unsafe-swiftshader',
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--window-size=1600,900',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

let ws;
async function connect() {
  let wsUrl = null;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !wsUrl) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      wsUrl = list.find((t) => t.type === 'page')?.webSocketDebuggerUrl ?? null;
    } catch {
      /* not ready */
    }
    if (!wsUrl) await sleep(200);
  }
  if (!wsUrl) throw new Error('devtools endpoint never came up');
  ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
}

let msgId = 0;
const pending = new Map();
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`${method} timeout`));
      }
    }, 15000);
  });
}

async function evaluate(expression) {
  const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  return res.result?.value;
}

try {
  await connect();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id != null && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  };
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: URL_ARG });

  // Wait for boot.
  let booted = false;
  for (let i = 0; i < 40 && !booted; i++) {
    await sleep(500);
    booted = (await evaluate(`document.getElementById('boot')?.classList.contains('done') ?? false`)) === true;
  }
  check('app boots', booted);
  if (!booted) throw new Error('no boot');
  await sleep(1500);

  /* ---- 1. map click → detail ---- */
  const mode0 = await evaluate(`window.__brain?.mode?.() ?? null`);
  check('starts in map mode', mode0 === 'map', mode0);

  // Scan the central region for any pickable node, then dispatch a real
  // pointer click exactly there. The map spins slowly, so scan wide — the
  // ring phase differs run to run.
  const clicked = await evaluate(`(() => {
    const b = window.__brain;
    for (let y = 220; y < 680; y += 8) {
      for (let x = 360; x < 1240; x += 8) {
        const hit = b.map.pick(x, y, b.engine.camera, b.engine.size);
        if (hit && hit.node.kind !== 'skill') {
          return { x, y, label: hit.node.label, kind: hit.node.kind };
        }
      }
    }
    return null;
  })()`);
  check('CPU picking finds a node', !!clicked, clicked ? `${clicked.kind}:${clicked.label}` : 'null');

  if (clicked) {
    await evaluate(`(async () => {
      const cv = document.getElementById('scene');
      const opts = { clientX: ${clicked.x}, clientY: ${clicked.y}, bubbles: true, pointerId: 1 };
      cv.dispatchEvent(new PointerEvent('pointerdown', opts));
      cv.dispatchEvent(new PointerEvent('pointerup', opts));
      await new Promise((r) => setTimeout(r, 400));
    })()`);
  }
  const detail1 = await evaluate(`({
    open: document.getElementById('panel-detail')?.style.display !== 'none',
    title: document.querySelector('.detail-title')?.textContent ?? null,
    rows: document.querySelectorAll('.detail-row').length,
  })`);
  check('node click opens detail panel', detail1.open === true && detail1.rows > 0, detail1.title);

  /* ---- 2. Esc closes ---- */
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  await sleep(400);
  const detail2 = await evaluate(`document.getElementById('panel-detail')?.style.display !== 'none'`);
  check('Esc closes detail panel', detail2 === false);

  /* ---- 3. mode pill → brain ---- */
  await evaluate(`document.querySelector('.mode-btn[data-mode="brain"]').click()`);
  await sleep(1200);
  const mode1 = await evaluate(`window.__brain?.mode?.() ?? null`);
  check('mode pill switches to brain', mode1 === 'brain', mode1);

  /* ---- 4. keyboard 1 (frontal) opens AGENTS mode ---- */
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: '1' }))`);
  await sleep(1400);
  const frontalMode = await evaluate(`window.__brain?.mode?.() ?? null`);
  check('key "1" (frontal) opens AGENTS mode', frontalMode === 'agents', frontalMode);

  /* ---- 4b. AGENTS roster renders + row click selects ---- */
  await sleep(600);
  const roster = await evaluate(`({
    agents: document.querySelectorAll('#panel-agents .agents-row').length,
    teams: document.querySelectorAll('#panel-agents .agents-team').length,
    panelShown: getComputedStyle(document.getElementById('panel-agents')).display !== 'none',
    sessionsHidden: getComputedStyle(document.getElementById('panel-sessions')).display === 'none',
    teamLabels: Array.from(document.querySelectorAll('#labels .map-label.team-label')).filter((el) => el.style.display !== 'none').length,
  })`);
  check(
    'agents roster shows teams + rows, deck swapped',
    roster.agents > 3 && roster.teams >= 2 && roster.panelShown && roster.sessionsHidden,
    `${roster.teams} teams / ${roster.agents} rows / ${roster.teamLabels} 3d team labels`,
  );

  const picked = await evaluate(`(async () => {
    const row = document.querySelector('#panel-agents .agents-row');
    if (!row) return null;
    row.click();
    await new Promise((r) => setTimeout(r, 900));
    return {
      open: document.getElementById('panel-detail')?.style.display !== 'none',
      title: document.querySelector('.detail-title')?.textContent ?? null,
      selected: !!document.querySelector('#panel-agents .agents-row.selected'),
    };
  })()`);
  check(
    'roster row click opens agent detail',
    picked?.open === true && !!picked.title,
    picked ? `${picked.title} selected=${picked.selected}` : 'no row',
  );

  // Back to brain for the remaining tests (Esc exits AGENTS mode).
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  await sleep(1000);

  /* ---- 5. session card click ---- */
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  await sleep(300);
  const cardInfo = await evaluate(`(async () => {
    const b = window.__brain;
    const card = document.querySelector('.session-card');
    if (!card) {
      // A fresh server legitimately has an empty deck: the live deck carries
      // the current opencode run only, and no turn has started since boot.
      return { deckEmpty: b.store.sessions.length === 0 };
    }
    const title = card.querySelector('.session-title')?.textContent ?? '';
    card.click();
    await new Promise((r) => setTimeout(r, 500));
    return {
      title,
      open: document.getElementById('panel-detail')?.style.display !== 'none',
      panelTitle: document.querySelector('.detail-title')?.textContent ?? null,
    };
  })()`);
  check(
    'session card click opens session detail',
    (cardInfo?.open === true) || cardInfo?.deckEmpty === true,
    cardInfo ? `${cardInfo.title} → ${cardInfo.panelTitle}` : 'no card',
  );

  /* ---- 6. Space pause toggle ---- */
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }))`);
  await sleep(300);
  const paused1 = await evaluate(`Array.from(document.querySelectorAll('#panel-mode .badge')).some(b => b.style.display !== 'none' && b.textContent.includes('PAUSED'))`);
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }))`);
  await sleep(300);
  const paused2 = await evaluate(`Array.from(document.querySelectorAll('#panel-mode .badge')).some(b => b.style.display !== 'none' && b.textContent.includes('PAUSED'))`);
  check('Space toggles PAUSED badge on', paused1 === true);
  check('Space toggles PAUSED badge off', paused2 === false);

  /* ---- 7. REPLAY: pill → picker ---- */
  await evaluate(`document.querySelector('.mode-btn[data-mode="replay"]').click()`);
  await sleep(800);
  const pickerOpen = await evaluate(`({
    mode: window.__brain?.mode?.() ?? null,
    picker: document.getElementById('panel-picker')?.style.display !== 'none',
    rows: document.querySelectorAll('.picker-row').length,
  })`);
  check('replay mode opens session picker', pickerOpen.mode === 'replay' && pickerOpen.picker && pickerOpen.rows > 5, `${pickerOpen.rows} rows`);

  /* ---- 8. REPLAY: load a timeline + play ---- */
  // Pick a catalog session with real substance (the live deck may be empty
  // right after a server restart — the live deck is current-run-only).
  let replayId = null;
  try {
    const catalog = await (await fetch(`${new URL(URL_ARG).origin}/api/sessions`)).json();
    const sessions = catalog.sessions ?? [];
    const pick =
      sessions.find((s) => (s.messages ?? 0) > 10 && s.status !== 'live') ||
      sessions.find((s) => (s.messages ?? 0) > 10) ||
      sessions[0];
    replayId = pick?.id ?? null;
  } catch {
    /* fall through — evaluate handles null */
  }
  const loaded = await evaluate(`(async () => {
    const b = window.__brain;
    const id = ${JSON.stringify(replayId)};
    if (!id) return { ok: false, why: 'no session' };
    const ok = await b.loadReplay(id);
    await new Promise((r) => setTimeout(r, 400));
    const st = b.replayState();
    return { ok, id, duration: st.duration, frames: st.frameCount,
      barVisible: document.getElementById('panel-replay')?.style.display !== 'none',
      logVisible: document.getElementById('panel-replay-log')?.style.display !== 'none' };
  })()`);
  check(
    'timeline loads and timeline bar shows',
    loaded?.ok === true && loaded.barVisible === true && loaded.duration > 0 && loaded.frames > 3,
    loaded ? `${loaded.id}: ${loaded.frames} frames, ${Math.round(loaded.duration)}s` : 'null',
  );


  const played = await evaluate(`(async () => {
    const b = window.__brain;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    await new Promise((r) => setTimeout(r, 1500));
    return b.replayState();
  })()`);
  check('Space starts playback (t advances)', played?.playing === true && played.t > 0.2, played ? `t=${played.t.toFixed(1)}` : 'null');

  const paused3 = await evaluate(`(async () => {
    const b = window.__brain;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    await new Promise((r) => setTimeout(r, 300));
    return b.replayState();
  })()`);
  check('Space pauses playback', paused3?.playing === false);

  const stepped = await evaluate(`(async () => {
    const b = window.__brain;
    const before = b.replayState().index;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    await new Promise((r) => setTimeout(r, 400));
    const after = b.replayState().index;
    return { before, after };
  })()`);
  check('ArrowRight steps a frame', stepped && stepped.after > stepped.before, `${stepped?.before} → ${stepped?.after}`);

  const exited = await evaluate(`(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await new Promise((r) => setTimeout(r, 600));
    const b = window.__brain;
    return { mode: b.mode(), active: b.replayState().active,
      bar: document.getElementById('panel-replay')?.style.display !== 'none' };
  })()`);
  check('Esc exits replay back to brain', exited?.mode === 'brain' && exited.active === false && exited.bar === false);

  /* ---- 9. analytics overlay ---- */
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))`);
  // rpc fetch + render + bar animations — poll for the heatmap instead of a
  // fixed sleep (build time scales with the event catalog).
  for (let i = 0; i < 16; i++) {
    await sleep(500);
    const ready = await evaluate(
      `document.querySelectorAll('.an-heat-cell').length === 168 && document.querySelectorAll('.an-bar-row').length >= 3`,
    );
    if (ready === true) break;
  }
  const anState = await evaluate(`({
    open: window.__brain?.analyticsOpen?.() ?? false,
    visible: document.getElementById('panel-analytics')?.style.display !== 'none',
    cards: document.querySelectorAll('.an-card').length,
    bars: document.querySelectorAll('.an-bar-row').length,
    heatCells: document.querySelectorAll('.an-heat-cell').length,
    totals: Array.from(document.querySelectorAll('.an-total-num')).map((n) => n.textContent).join(','),
    sub: document.querySelector('.an-sub')?.textContent ?? '',
  })`);
  check(
    'analytics overlay opens with cards',
    anState.open === true && anState.visible === true && anState.cards >= 5,
    `${anState.cards} cards · totals [${anState.totals}]`,
  );
  check(
    'heatmap + bars rendered',
    anState.heatCells === 168 && anState.bars >= 3,
    `${anState.heatCells} heat cells · ${anState.bars} bars`,
  );

  const scoped = await evaluate(`(async () => {
    document.querySelector('.an-scope-btn:not(.active)')?.click();
    await new Promise((r) => setTimeout(r, 1800));
    return { sub: document.querySelector('.an-sub')?.textContent ?? '',
      active: document.querySelector('.an-scope-btn.active')?.textContent ?? '' };
  })()`);
  check('scope toggle refetches (real)', scoped.active === 'REAL', scoped.sub.slice(0, 70));

  /* ---- 10. pressure gauges on live cards (M5) ---- */
  const pressure = await evaluate(`({
    gauges: document.querySelectorAll('.pressure').length,
    visibleGauges: Array.from(document.querySelectorAll('.pressure')).filter((n) => n.style.display !== 'none').length,
    strip: document.getElementById('payload-strip')?.style.display !== 'none',
    stripText: document.querySelector('.payload-strip-top')?.textContent ?? '',
    deckEmpty: window.__brain.store.sessions.length === 0,
  })`);
  check(
    'payload gauges render on live cards',
    pressure.visibleGauges > 0 || (pressure.gauges === 0 && pressure.deckEmpty),
    `${pressure.visibleGauges}/${pressure.gauges} gauges · strip=${pressure.strip} "${pressure.stripText.trim()}"`,
  );

  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  await sleep(400);
  const anClosed = await evaluate(`window.__brain?.analyticsOpen?.() ?? true`);
  check('Esc closes analytics', anClosed === false);

  /* ---- 11. problem-session click → replay (M5) ---- */
  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))`);
  await sleep(1800);
  const problemClick = await evaluate(`(async () => {
    // ensure ALL scope so simulated problems (which exist) are included
    const allBtn = Array.from(document.querySelectorAll('.an-scope-btn')).find((b) => b.textContent === 'ALL');
    if (allBtn && !allBtn.classList.contains('active')) {
      allBtn.click();
      await new Promise((r) => setTimeout(r, 1800));
    }
    const row = document.querySelector('.an-error-row.clickable');
    if (!row) return { ok: false, why: 'no problem rows' };
    const label = row.textContent.slice(0, 40);
    row.click();
    const b = window.__brain;
    // Timeline builds can take seconds on big sessions — poll, don't guess.
    let mode = null;
    let replayActive = false;
    for (let i = 0; i < 16; i++) {
      await new Promise((r) => setTimeout(r, 500));
      mode = b.mode();
      replayActive = b.replayState().active;
      if (mode === 'replay' && replayActive) break;
    }
    return { ok: true, label, mode, replayActive };
  })()`);
  check(
    'problem session click opens replay',
    problemClick?.ok === true && problemClick.mode === 'replay' && problemClick.replayActive === true,
    problemClick ? `${problemClick.label}…` : 'no rows',
  );

  await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  await sleep(400);

  ws.close();
  chrome.kill();
} catch (err) {
  check('interaction run completed without exception', false, err?.message || String(err));
  try {
    chrome.kill();
  } catch {
    /* ignore */
  }
} finally {
  await sleep(300);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} interaction checks passed`);
  process.exit(failed ? 1 : 0);
}
