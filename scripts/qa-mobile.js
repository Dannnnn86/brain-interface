/**
 * qa-mobile.js — phone-layout interaction regression test.
 *
 * Emulates a 390x844 @3x touch device over CDP and exercises the mobile
 * layout end to end:
 *   1.  boot: hud.mobile class set, no horizontal overflow
 *   2.  pill: full-width segmented bar inside the viewport
 *   3.  dock: sessions panel collapsed by default (header-only)
 *   4.  dock toggle: chevron expands + collapses the deck
 *   5.  agents mode: roster dock swaps in, team labels present
 *   6.  roster row tap: detail sheet opens inside the viewport, dock hidden
 *   7.  detail close: dock returns
 *   8.  map mode: tap (synthetic touch-style pointer events) selects a node
 *   9.  camera: portrait fit pulled the camera back (distance > desktop's)
 *  10.  feed + legend hidden on phone
 *
 * Usage: node scripts/qa-mobile.js [url]
 * Exit 0 = all checks pass.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const URL_ARG = process.argv[2] || 'http://localhost:3030/?mode=map';
const DEBUG_PORT = 9226;
const OUT_PNG = process.argv[3] || path.join(os.tmpdir(), 'brain-qa-mobile.png');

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

const profileDir = path.join(os.tmpdir(), `brain-qa-mobile-${Date.now()}`);
const chrome = spawn(
  chromePath,
  [
    '--headless=new',
    '--enable-unsafe-swiftshader',
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=390,844',
    '--hide-scrollbars',
    '--disable-extensions',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getTarget() {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {
      /* chrome not ready */
    }
    await sleep(200);
  }
  throw new Error('chrome devtools endpoint never came up');
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id != null && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    };
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`${method} timed out`));
        }
      }, 20_000);
    });
  }
}

/* ----------------------------- test helpers ----------------------------- */

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function evaluate(cdp, expr) {
  const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || 'eval failed');
  return res.result?.value;
}

const rectInside = (r, w, h, pad = 2) =>
  r && r.x >= -pad && r.y >= -pad && r.x + r.w <= w + pad && r.y + r.h <= h + pad;

try {
  const wsUrl = await getTarget();
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  const cdp = new CDP(ws);

  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  // Emulate BEFORE navigation so the app boots into the phone viewport.
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 3,
    mobile: true,
  });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await cdp.send('Page.navigate', { url: URL_ARG });

  // Wait for boot.
  const bootDeadline = Date.now() + 20_000;
  while (Date.now() < bootDeadline) {
    await sleep(400);
    try {
      if ((await evaluate(cdp, `document.getElementById('boot')?.classList.contains('done') ?? false`)) === true) break;
    } catch {
      /* still navigating */
    }
  }
  await sleep(2500); // settle: mode fly-in, deck render

  const W = 390;
  const H = 844;

  /* ---- 1. boot + mobile class + no horizontal overflow ---- */
  const base = await evaluate(cdp, `({
    mobile: document.getElementById('hud')?.classList.contains('mobile') ?? false,
    noHScroll: document.documentElement.scrollWidth <= window.innerWidth + 1,
    vw: window.innerWidth,
    mode: window.__brain?.mode?.() ?? null,
  })`);
  check('app boots at 390x844', !!base && base.vw === 390, base ? `vw=${base.vw}` : 'null');
  check('#hud.mobile class set', base?.mobile === true);
  check('no horizontal overflow', base?.noHScroll === true);

  /* ---- 2. pill fits the viewport ---- */
  const pill = await evaluate(cdp, `(() => {
    const r = document.getElementById('panel-mode')?.getBoundingClientRect();
    if (!r) return null;
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
      btns: Array.from(document.querySelectorAll('.mode-btn')).map((b) => Math.round(b.getBoundingClientRect().width)) };
  })()`);
  check(
    'mode pill is a full-width bar inside the viewport',
    rectInside(pill, W, H) && pill.w >= W - 24 && pill.btns.length === 4,
    pill ? `w=${pill.w} btns=${pill.btns.join(',')}` : 'null',
  );

  /* ---- 3. dock collapsed by default ---- */
  const dock = await evaluate(cdp, `(() => {
    const p = document.getElementById('panel-sessions');
    if (!p) return null;
    const r = p.getBoundingClientRect();
    return { h: Math.round(r.height), open: p.classList.contains('dock-open'),
      toggleVisible: getComputedStyle(p.querySelector('.dock-toggle')).display !== 'none' };
  })()`);
  check(
    'sessions dock starts collapsed (header only)',
    dock && !dock.open && dock.h <= 64 && dock.toggleVisible,
    dock ? `h=${dock.h} toggle=${dock.toggleVisible}` : 'null',
  );

  /* ---- 4. dock toggle expands + collapses ---- */
  const toggled = await evaluate(cdp, `(async () => {
    const p = document.getElementById('panel-sessions');
    p.querySelector('.dock-toggle').click();
    await new Promise((r) => setTimeout(r, 350));
    const openH = Math.round(p.getBoundingClientRect().height);
    const open = p.classList.contains('dock-open');
    p.querySelector('.dock-toggle').click();
    await new Promise((r) => setTimeout(r, 350));
    return { openH, open, closedH: Math.round(p.getBoundingClientRect().height), closed: !p.classList.contains('dock-open') };
  })()`);
  check(
    'dock toggle expands and collapses',
    toggled && toggled.open && toggled.closed && toggled.openH > 120 && toggled.closedH <= 64,
    toggled ? `open=${toggled.openH}px closed=${toggled.closedH}px` : 'null',
  );

  /* ---- 5. agents mode: roster dock + team labels ---- */
  await evaluate(cdp, `window.__brain.setMode('agents')`);
  await sleep(1600);
  const agents = await evaluate(cdp, `({
    mode: window.__brain?.mode?.() ?? null,
    rows: document.querySelectorAll('#panel-agents .agents-row').length,
    panelShown: getComputedStyle(document.getElementById('panel-agents')).display !== 'none',
    sessionsGone: getComputedStyle(document.getElementById('panel-sessions')).display === 'none',
    teamLabels: Array.from(document.querySelectorAll('#labels .map-label.team-label')).filter((el) => el.style.display !== 'none').length,
  })`);
  check(
    'AGENTS mode swaps roster dock in, 3D team labels render',
    agents?.mode === 'agents' && agents.rows > 3 && agents.panelShown && agents.sessionsGone && agents.teamLabels >= 2,
    agents ? `${agents.rows} rows, ${agents.teamLabels} team labels` : 'null',
  );

  /* ---- 6. roster row tap → detail sheet inside viewport, dock hidden ---- */
  const picked = await evaluate(cdp, `(async () => {
    const row = document.querySelector('#panel-agents .agents-row');
    if (!row) return null;
    row.click();
    await new Promise((r) => setTimeout(r, 900));
    const d = document.getElementById('panel-detail');
    const r = d.getBoundingClientRect();
    return {
      open: d.style.display !== 'none',
      rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      dockHidden: getComputedStyle(document.getElementById('panel-agents')).visibility === 'hidden',
    };
  })()`);
  check(
    'roster tap opens the detail sheet inside the viewport',
    picked?.open === true && rectInside(picked.rect, W, H) && picked.dockHidden,
    picked ? `rect=${JSON.stringify(picked.rect)}` : 'null',
  );

  /* ---- 7. detail close → dock returns ---- */
  const closed = await evaluate(cdp, `(async () => {
    document.querySelector('.detail-close')?.click();
    await new Promise((r) => setTimeout(r, 500));
    return {
      gone: document.getElementById('panel-detail').style.display === 'none',
      dockBack: getComputedStyle(document.getElementById('panel-agents')).visibility !== 'hidden',
    };
  })()`);
  check('closing detail restores the dock', closed?.gone === true && closed.dockBack === true);

  /* ---- 8. map mode: portrait camera fit, then tap selects a node ---- */
  await evaluate(cdp, `window.__brain.setMode('map')`);
  await sleep(1800);
  // Measure the fit BEFORE the tap test — tapping a node intentionally flies
  // the camera to that node, which would defeat the measurement.
  const cam = await evaluate(cdp, `(() => {
    const c = window.__brain.engine.camera;
    const t = window.__brain.engine.controls.target;
    return Math.round(c.position.distanceTo(t));
  })()`);
  // Desktop MAP_VIEW distance ≈ 637; the portrait fit factor (~1.9) should
  // put us well beyond 900.
  check('portrait camera fit pulled back (>900)', cam > 900, `distance=${cam}`);

  const tapped = await evaluate(cdp, `(async () => {
    const b = window.__brain;
    let spot = null;
    for (let y = 140; y < 700; y += 10) {
      for (let x = 30; x < 360; x += 10) {
        const hit = b.map.pick(x, y, b.engine.camera, b.engine.size);
        if (hit && hit.node.kind !== 'skill') { spot = { x, y, label: hit.node.label }; break; }
      }
      if (spot) break;
    }
    if (!spot) return null;
    const cv = document.getElementById('scene');
    const opts = { clientX: spot.x, clientY: spot.y, bubbles: true, pointerId: 1 };
    cv.dispatchEvent(new PointerEvent('pointerdown', opts));
    cv.dispatchEvent(new PointerEvent('pointerup', opts));
    await new Promise((r) => setTimeout(r, 500));
    return {
      label: spot.label,
      open: document.getElementById('panel-detail').style.display !== 'none',
      title: document.querySelector('.detail-title')?.textContent ?? null,
    };
  })()`);
  check(
    'tap on the map opens a node detail',
    tapped?.open === true && !!tapped.title,
    tapped ? `${tapped.label} → ${tapped.title}` : 'no pickable node',
  );

  /* ---- 10. feed + legend hidden on phone ---- */
  const hidden = await evaluate(cdp, `({
    feed: getComputedStyle(document.getElementById('panel-feed')).display,
    legend: getComputedStyle(document.getElementById('panel-legend')).display,
  })`);
  check('feed + legend hidden on phone', hidden?.feed === 'none' && hidden?.legend === 'none', JSON.stringify(hidden));

  /* ---- screenshot for vision QA ---- */
  await evaluate(cdp, `window.__brain.setMode('agents')`);
  await sleep(1600);
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(OUT_PNG, Buffer.from(shot.data, 'base64'));

  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} mobile checks passed`);
  console.log(`screenshot: ${OUT_PNG}`);

  ws.close();
  chrome.kill();
  process.exit(passed === results.length ? 0 : 1);
} catch (err) {
  console.error('qa-mobile failed:', err?.message || err);
  chrome.kill();
  process.exit(2);
}
