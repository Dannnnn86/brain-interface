/**
 * main.ts — boot sequence + the brain/map mode manager.
 *
 * Modes:
 *   brain — the neural cloud (default): live impulses, region orbs, labels
 *   map   — the architecture constellation: providers/models/agents/skills/
 *           MCP/plugins rings with click-to-inspect
 *
 * Interactions: click region orbs (raycast) · click map nodes (CPU picking) ·
 * click session cards (focus + highlight) · keys 1-6 regions, Space pause,
 * Esc clear, M for map toggle · ?mode=map deep-links straight to the map.
 */
import './styles/main.css';
import * as THREE from 'three/webgpu';
import { animate } from 'animejs';
import { createEngine } from './engine/engine.js';
import { createBrain } from './engine/brain.js';
import { createRegions } from './engine/regions.js';
import type { RegionName } from './engine/regions.js';
import { ImpulseSystem } from './engine/impulses.js';
import { store } from './state/store.js';
import { connect, rpc } from './net/client.js';
import { Hud } from './ui/hud.js';
import { ArchitectureMap } from './modules/architectureMap.js';
import { AgentConstellation } from './modules/agentConstellation.js';
import { ReplayEngine } from './modules/replayEngine.js';
import { ReplayPicker, TimelineBar, ReplayLog, frameToLogEntry } from './ui/replayUi.js';
import { AnalyticsPanel } from './ui/analyticsPanel.js';
import { AgentsPanel } from './ui/agentsPanel.js';
import { PAYLOAD_TRIM_BYTES } from '@shared/protocol.js';
import type { AnalyticsResponse, ReplayTimeline, SessionSummary, SystemEvent, TimelineFrame } from '@shared/protocol.js';

type Mode = 'brain' | 'map' | 'agents' | 'replay';

const REGION_ORDER: RegionName[] = ['frontal', 'temporal', 'parietal', 'occipital', 'cerebellum', 'brainstem'];

const REGION_TITLES: Record<RegionName, string> = {
  frontal: 'frontal lobe · agents',
  temporal: 'temporal lobe · sessions',
  parietal: 'parietal lobe · mcp bridge',
  occipital: 'occipital lobe · output',
  cerebellum: 'cerebellum · skills',
  brainstem: 'brainstem · runtime',
};

async function boot(): Promise<void> {
  const canvas = document.getElementById('scene') as HTMLCanvasElement;
  const labelsRoot = document.getElementById('labels') as HTMLElement;

  const engine = await createEngine(canvas);
  console.info(`[brain] renderer backend: ${engine.backend}`);

  const brain = createBrain(engine.scene);
  const regions = createRegions(engine.scene, labelsRoot);
  const impulses = new ImpulseSystem(engine.scene, regions.anchors, regions);
  const map = new ArchitectureMap(labelsRoot);
  engine.scene.add(map.group);
  const agents3d = new AgentConstellation(labelsRoot);
  engine.scene.add(agents3d.group);

  /* ---------------------------- replay stack ---------------------------- */

  const replay = new ReplayEngine();
  let replayActive = false; // a timeline is loaded
  let replayId: string | null = null;

  // Live events feed impulses only when no replay owns the scene.
  store.onFeedItem.push((event) => {
    if (!replayActive) impulses.onEvent(event);
  });

  replay.setClearSink(() => impulses.clearAll());
  replay.setFrameSink((frame: TimelineFrame) => {
    impulses.onEvent(frameToSystemEvent(frame));
    const entry = frameToLogEntry(frame);
    replayLog.push(entry);
  });
  replay.setStateSink((state) => timelineBar.setState(state));

  const hud = new Hud(engine);
  const picker = new ReplayPicker(hud.root);
  const timelineBar = new TimelineBar(hud.root);
  const replayLog = new ReplayLog(hud.root);
  const analyticsPanel = new AnalyticsPanel(hud.root);
  const agentsPanel = new AgentsPanel(hud.root);

  function frameToSystemEvent(frame: TimelineFrame): SystemEvent {
    return {
      type: frame.type,
      sessionId: replayId ?? 'replay',
      at: Date.now(),
      tool: frame.tool,
      argsSummary: frame.argsSummary,
      ok: frame.ok,
      durationMs: frame.durationMs,
      text: frame.text,
      error: frame.error,
    };
  }

  /* ------------------------- mode management ------------------------- */

  let mode: Mode = 'brain';
  let selectedSessionId: string | null = null;
  let lastBuiltAt = 0;
  let lastAgentsBuiltAt = 0;

  const fades = { brain: 1, regions: 1, impulses: 1, map: 0, agents: 0 };
  const BRAIN_VIEW = { pos: new THREE.Vector3(40, 130, 420), target: new THREE.Vector3(0, -10, 0) };
  const MAP_VIEW = { pos: new THREE.Vector3(0, 430, 470), target: new THREE.Vector3(0, 0, 0) };
  // The constellation floats in front of the frontal lobe — camera looks
  // down at the tilted team ring with the brain glowing behind it.
  const AGENTS_VIEW = {
    pos: new THREE.Vector3(0, 420, 700),
    target: new THREE.Vector3(0, 20, 250),
  };
  // Portrait phones: the desktop vectors crop a ~0.46-aspect frame, so use
  // steeper, farther compositions (rings read as circles, not clipped arcs).
  const NARROW_VIEWS: Partial<Record<Mode, { pos: THREE.Vector3; target: THREE.Vector3 }>> = {
    brain: { pos: new THREE.Vector3(60, 150, 660), target: new THREE.Vector3(0, -10, 0) },
    map: { pos: new THREE.Vector3(0, 660, 430), target: new THREE.Vector3(0, 0, 0) },
    agents: { pos: new THREE.Vector3(0, 600, 540), target: new THREE.Vector3(0, 20, 240) },
  };

  /**
   * Camera view for a mode, fitted to the current aspect. Desktop (aspect
   * ≥ ~0.9) gets the exact tuned vectors; portrait stretches the camera
   * offset by 0.9/aspect (≤2×) so the mode's content spans the width.
   */
  function modeView(m: Mode): { pos: THREE.Vector3; target: THREE.Vector3 } {
    const base =
      (engine.size.w < 760 && NARROW_VIEWS[m]) ||
      (m === 'map' ? MAP_VIEW : m === 'agents' ? AGENTS_VIEW : BRAIN_VIEW);
    const aspect = engine.size.w / Math.max(1, engine.size.h);
    const f = THREE.MathUtils.clamp(0.9 / aspect, 1, 2);
    const dir = base.pos.clone().sub(base.target).multiplyScalar(f);
    return { pos: base.target.clone().add(dir), target: base.target.clone() };
  }

  function applyFades(): void {
    brain.setFade(fades.brain);
    regions.setFade(fades.regions);
    impulses.setFade(fades.impulses);
    map.setFade(fades.map);
    agents3d.setFade(fades.agents);
    brain.setVisible(fades.brain > 0.01);
    regions.setVisible(fades.regions > 0.01);
    map.setVisible(fades.map > 0.01);
    agents3d.setVisible(fades.agents > 0.01);
  }

  function fadeTo(targets: Partial<typeof fades>, ms = 480): void {
    animate(fades, {
      ...targets,
      duration: ms,
      ease: 'inOut(2)',
      onUpdate: applyFades,
      onComplete: applyFades,
    });
  }

  function applyMapData(force = false): void {
    const st = store.systemState;
    if (!st) return;
    if (!force && st.generatedAt === lastBuiltAt) return;
    lastBuiltAt = st.generatedAt;
    map.build(st);
  }

  /** Agent id → live session titles (from the left-deck sessions). */
  function liveByAgent(): Map<string, string[]> {
    const live = new Map<string, string[]>();
    for (const s of store.sessions) {
      if (s.status !== 'live' || !s.agent) continue;
      const list = live.get(s.agent) || [];
      list.push(s.title);
      live.set(s.agent, list);
    }
    return live;
  }

  /** Rebuild the constellation + roster from the latest system state. */
  function applyAgentsData(force = false): void {
    const st = store.systemState;
    if (!st) return;
    if (!force && st.generatedAt === lastAgentsBuiltAt) return;
    lastAgentsBuiltAt = st.generatedAt;
    agents3d.build(st.agentDetails ?? []);
    agentsPanel.render(st.agentDetails ?? [], liveByAgent());
  }

  /** Live-only refresh (session deck changed): pulse + badges, no rebuild. */
  function refreshAgentsLive(): void {
    agents3d.setLive(liveByAgent());
    const st = store.systemState;
    if (st) agentsPanel.render(st.agentDetails ?? [], liveByAgent());
  }

  /** Resolve once the WebSocket is live (URL deep-links race the connect). */
  function whenConnected(timeoutMs = 8000): Promise<boolean> {
    if (store.connection === 'live') return Promise.resolve(true);
    return new Promise((resolve) => {
      const started = Date.now();
      const unsub = store.subscribe(() => {
        if (store.connection === 'live') {
          unsub();
          resolve(true);
        } else if (Date.now() - started > timeoutMs) {
          unsub();
          resolve(false);
        }
      });
    });
  }

  function exitReplay(): void {
    replay.pause();
    replay.unload();
    replayActive = false;
    replayId = null;
    picker.hide();
    timelineBar.hide();
    replayLog.hide();
    replayLog.clear();
    impulses.setAmbient(true);
  }

  async function loadReplay(id: string): Promise<boolean> {
    try {
      if (!(await whenConnected())) throw new Error('no connection');
      const timeline = (await rpc('getTimeline', { id })) as ReplayTimeline;
      replayActive = true;
      replayId = id;
      replay.load(timeline);
      timelineBar.setTimeline(timeline);
      picker.hide();
      timelineBar.show();
      replayLog.show();
      replayLog.clear();
      return true;
    } catch (err) {
      console.warn('[brain] timeline load failed:', err);
      if (mode === 'replay') void showPicker();
      return false;
    }
  }

  async function setMode(next: Mode): Promise<void> {
    if (next === mode) return;
    const wasReplay = mode === 'replay';
    mode = next;
    hud.setMode(next);
    hud.hideDetail();
    if (next === 'map') {
      if (wasReplay) exitReplay();
      applyMapData();
      // Refresh system state in the background; rebuild if it changed.
      rpc('getState')
        .then((res) => {
          const st = (res as { state?: import('@shared/protocol.js').SystemState })?.state;
          if (st) {
            store.applyState(st);
            if (mode === 'map') applyMapData(true);
          }
        })
        .catch(() => {});
      fadeTo({ brain: 0, regions: 0, impulses: 0, map: 1, agents: 0 });
      const v = modeView('map');
      engine.flyTo(v.pos, v.target);
    } else if (next === 'agents') {
      if (wasReplay) exitReplay();
      map.setSelected(null);
      map.setHover(null);
      applyAgentsData();
      // Refresh system state in the background; rebuild if it changed.
      rpc('getState')
        .then((res) => {
          const st = (res as { state?: import('@shared/protocol.js').SystemState })?.state;
          if (st) {
            store.applyState(st);
            if (mode === 'agents') applyAgentsData(true);
          }
        })
        .catch(() => {});
      // The brain stays faint behind the constellation — the agents live in
      // the frontal lobe, not in a void.
      fadeTo({ brain: 0.22, regions: 0.18, impulses: 0.3, map: 0, agents: 1 });
      const v = modeView('agents');
      engine.flyTo(v.pos, v.target);
    } else if (next === 'replay') {
      map.setSelected(null);
      map.setHover(null);
      agents3d.setSelected(null);
      agents3d.setHover(null);
      agentsPanel.setSelected(null);
      fadeTo({ brain: 1, regions: 1, impulses: 1, map: 0, agents: 0 });
      const v = modeView('brain');
      engine.flyTo(v.pos, v.target);
      impulses.setAmbient(false);
      if (replayActive && replay.timeline) {
        timelineBar.setTimeline(replay.timeline);
        timelineBar.show();
        replayLog.show();
      } else {
        void showPicker();
      }
    } else {
      if (wasReplay) exitReplay();
      map.setSelected(null);
      map.setHover(null);
      agents3d.setSelected(null);
      agents3d.setHover(null);
      agentsPanel.setSelected(null);
      fadeTo({ brain: 1, regions: 1, impulses: 1, map: 0, agents: 0 });
      const v = modeView('brain');
      engine.flyTo(v.pos, v.target);
    }
  }

  /* --------------------------- hud wiring --------------------------- */

  hud.onModeChange = (m) => void setMode(m as Mode);
  hud.onSessionSelect = (id) => focusSession(id);
  hud.setMode(mode); // mark the default mode button active at boot

  /* --------------------- phone layout + camera fit --------------------- */

  // Snap the boot camera to the aspect-fitted view (no animation — the boot
  // overlay is still up), then track the narrow/wide breakpoint: on a flip
  // (rotate, resize across 760px) re-seat the mobile classes and re-frame
  // the current mode. Ordinary resizes never yank the camera.
  let narrowLayout = window.innerWidth < 760;
  hud.setMobile(narrowLayout);
  {
    const v = modeView(mode);
    engine.camera.position.copy(v.pos);
    engine.controls.target.copy(v.target);
    engine.controls.update();
  }
  window.addEventListener('resize', () => {
    const narrow = window.innerWidth < 760;
    if (narrow === narrowLayout) return;
    narrowLayout = narrow;
    hud.setMobile(narrow);
    if (mode !== 'replay') {
      const v = modeView(mode);
      engine.flyTo(v.pos, v.target, 700);
    }
  });

  agentsPanel.onPick = (agentId) => {
    if (mode !== 'agents') return;
    const node = agents3d.nodeById(agentId);
    if (!node) return;
    agentsPanel.setSelected(agentId);
    agents3d.setSelected(node);
    hud.showDetail(agents3d.infoFor(node), { belowSystem: true });
    const fly = agents3d.flyTargetFor(node);
    engine.flyTo(fly.position, fly.target);
  };

  picker.onPick = (id) => void loadReplay(id);
  picker.onClose = () => void setMode('brain');
  timelineBar.onPlayToggle = () => replay.toggle();
  timelineBar.onSpeed = (s) => replay.setSpeed(s);
  timelineBar.onSeek = (t) => replay.seek(t);
  timelineBar.onStep = (dir) => replay.step(dir);
  timelineBar.onClose = () => void setMode('brain');

  /* --------------------------- analytics --------------------------- */

  let analyticsData: AnalyticsResponse | null = null;

  async function loadAnalytics(scope: 'all' | 'real', force = false): Promise<void> {
    if (
      !force &&
      analyticsData &&
      analyticsData.scope === scope &&
      Date.now() - analyticsData.generatedAt < 60_000
    ) {
      analyticsPanel.render(analyticsData);
      return;
    }
    try {
      if (!(await whenConnected())) throw new Error('no connection');
      const data = (await rpc('getAnalytics', { scope })) as AnalyticsResponse;
      analyticsData = data;
      analyticsPanel.render(data);
      applyBrainHeat(data);
      map.setSkillUsage(new Map(data.skillUsage.map((u) => [u.skill, u.calls])));
    } catch (err) {
      console.warn('[brain] analytics failed:', err);
    }
  }

  function openAnalytics(): void {
    analyticsPanel.show();
    hud.setAnalyticsOpen(true);
    void loadAnalytics(analyticsPanel.scope);
  }

  function closeAnalytics(): void {
    analyticsPanel.hide();
    hud.setAnalyticsOpen(false);
  }

  function applyBrainHeat(data: AnalyticsResponse): void {
    const t = data.byType;
    const raw: Array<[RegionName, number]> = [
      ['frontal', t['session.activity'] ?? 0],
      ['temporal', data.counts.sessions],
      ['parietal', t['tool.call'] ?? 0],
      ['cerebellum', data.skillUsage.reduce((a, s) => a + s.calls, 0)],
      ['brainstem', t['session.error'] ?? 0],
      ['occipital', 0],
    ];
    const max = Math.max(1, ...raw.map(([, v]) => v));
    const share: Partial<Record<RegionName, number>> = {};
    for (const [name, v] of raw) share[name] = Math.sqrt(v / max);
    regions.setActivityShare(share);
  }

  hud.onAnalyticsToggle = () => {
    if (analyticsPanel.isOpen) closeAnalytics();
    else openAnalytics();
  };
  analyticsPanel.onClose = () => closeAnalytics();
  analyticsPanel.onScope = (scope) => void loadAnalytics(scope, true);
  analyticsPanel.onSessionOpen = (id) => {
    closeAnalytics();
    void setMode('replay').then(() => loadReplay(id));
  };

  /* The left deck carries THIS run's sessions only; the picker needs the
     full catalog — fetch it on open (falling back to the live list). */
  async function showPicker(): Promise<void> {
    let list: SessionSummary[] = store.sessions;
    try {
      if (await whenConnected()) {
        const res = (await rpc('getSessions')) as { sessions?: SessionSummary[] };
        if (Array.isArray(res?.sessions) && res.sessions.length > 0) list = res.sessions;
      }
    } catch {
      /* fall back to the live list */
    }
    picker.show(list);
  }

  hud.render(engine);
  store.subscribe(() => {
    hud.render(engine);
    if (mode === 'map' && store.systemState && store.systemState.generatedAt !== lastBuiltAt) {
      applyMapData();
    }
    if (mode === 'agents') refreshAgentsLive();
  });

  /* --------------------------- selection --------------------------- */

  function clearSelection(): void {
    selectedSessionId = null;
    impulses.setHighlight(null);
    map.setSelected(null);
    agents3d.setSelected(null);
    agentsPanel.setSelected(null);
    hud.hideDetail();
  }

  function focusSession(id: string): void {
    if (mode === 'map') void setMode('brain');
    selectedSessionId = id;
    impulses.setHighlight(id);
    const t = regions.anchors.temporal;
    engine.flyTo(new THREE.Vector3(t.x + 80, t.y + 90, t.z + 240), new THREE.Vector3(0, -10, 0));
    const s = store.sessions.find((x) => x.id === id);
    if (s) {
      hud.showDetail(
        {
          title: s.title,
          kind: 'region',
          rows: [
            ['session', s.id],
            ['status', s.status],
            ['messages', String(s.messages)],
            ['tools', String(s.tools)],
            ['model', s.model || '—'],
            ['date', s.date || '—'],
            ['tag', s.tag || '—'],
          ],
        },
        { belowSystem: true },
      );
    }
  }

  function regionRows(name: RegionName): Array<[string, string]> {
    const st = store.systemState;
    switch (name) {
      case 'frontal': {
        const details = st?.agentDetails ?? [];
        const teams = new Set(details.map((a) => a.team));
        return [
          ['agents', String(details.length)],
          ['teams', String(teams.size)],
          ['open', 'click again or press G for the AGENTS section'],
        ];
      }
      case 'temporal': {
        const live = store.sessions.filter((s) => s.status === 'live');
        const recent = store.sessions.slice(0, 5).map((s) => s.title.slice(0, 28));
        return [['live now', String(live.length)], ['tracked', String(store.sessions.length)], ['recent', recent.join(' · ')]];
      }
      case 'parietal': {
        const mcps = st?.mcpServers ?? [];
        const on = mcps.filter((m) => m.enabled);
        return [['servers', `${on.length}/${mcps.length} enabled`], ['bridged', mcps.map((m) => m.name).slice(0, 12).join(', ')]];
      }
      case 'occipital':
        return [['note', 'visual output — renders & artifacts arrive in M3/M4']];
      case 'cerebellum': {
        const skills = st?.skills;
        return [['skills', String(skills?.count ?? 0)], ['sample', (skills?.names ?? []).slice(0, 12).join(', ')]];
      }
      case 'brainstem': {
        const providers = st?.providers ?? [];
        return [
          ['providers', String(providers.length)],
          ['models', String(providers.reduce((a, p) => a + p.models.length, 0))],
          ['plugins', String(st?.plugins.length ?? 0)],
          ['renderer', engine.backend.toUpperCase()],
          ['vault', st?.vault ?? store.systemState?.vault ?? '—'],
        ];
      }
      default:
        return [];
    }
  }

  function focusRegion(name: RegionName): void {
    if (mode === 'map') void setMode('brain');
    // The frontal lobe IS the agents section — clicking it opens AGENTS mode.
    if (name === 'frontal') {
      void setMode('agents');
      return;
    }
    const t = regions.anchors[name];
    engine.flyTo(new THREE.Vector3(t.x + 50, t.y + 80, t.z + 250), t.clone());
    regions.flashRegion(name, 0x00d4ff, 1000);
    hud.showDetail({ title: REGION_TITLES[name], kind: 'region', rows: regionRows(name) }, { belowSystem: true });
  }

  /* ------------------------- pointer picking ------------------------- */

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let downAt: { x: number; y: number } | null = null;
  let lastHoverPick = 0;
  // Touch has no hover — skip the 60ms pick loop entirely on phones.
  const finePointer =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(hover: hover) and (pointer: fine)').matches;

  canvas.addEventListener('pointerdown', (e) => {
    downAt = { x: e.clientX, y: e.clientY };
  });

  canvas.addEventListener('pointerup', (e) => {
    if (!downAt) return;
    const moved = Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y);
    downAt = null;
    if (moved > 6) return; // was an orbit drag

    if (mode === 'map') {
      const hit = map.pick(e.clientX, e.clientY, engine.camera, engine.size);
      if (hit) {
        map.setSelected(hit.node);
        hud.showDetail(map.infoFor(hit.node), { belowSystem: true });
        const fly = map.flyTargetFor(hit.node);
        engine.flyTo(fly.position, fly.target);
      } else {
        map.setSelected(null);
        hud.hideDetail();
      }
      return;
    }

    if (mode === 'agents') {
      const hit = agents3d.pick(e.clientX, e.clientY, engine.camera, engine.size);
      if (hit) {
        agents3d.setSelected(hit.node);
        agentsPanel.setSelected(hit.node.kind === 'agent' ? hit.node.id : null);
        hud.showDetail(agents3d.infoFor(hit.node), { belowSystem: true });
        const fly = agents3d.flyTargetFor(hit.node);
        engine.flyTo(fly.position, fly.target);
      } else {
        agents3d.setSelected(null);
        agentsPanel.setSelected(null);
        hud.hideDetail();
      }
      return;
    }

    // Brain mode: raycast region orbs (they are plain sprites — raycastable).
    pointer.x = (e.clientX / engine.size.w) * 2 - 1;
    pointer.y = -(e.clientY / engine.size.h) * 2 + 1;
    raycaster.setFromCamera(pointer, engine.camera);
    const hits = raycaster.intersectObjects(regions.pickables, false);
    if (hits.length > 0) {
      const idx = regions.pickables.indexOf(hits[0].object as THREE.Sprite);
      if (idx >= 0) focusRegion(REGION_ORDER[idx]);
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!finePointer || (mode !== 'map' && mode !== 'agents')) {
      canvas.style.cursor = '';
      return;
    }
    const now = performance.now();
    if (now - lastHoverPick < 60) return;
    lastHoverPick = now;
    if (mode === 'map') {
      const hit = map.pick(e.clientX, e.clientY, engine.camera, engine.size);
      map.setHover(hit?.node ?? null);
      canvas.style.cursor = hit ? 'pointer' : '';
    } else {
      const hit = agents3d.pick(e.clientX, e.clientY, engine.camera, engine.size);
      agents3d.setHover(hit?.node ?? null);
      canvas.style.cursor = hit ? 'pointer' : '';
    }
  });

  /* ----------------------------- keyboard ----------------------------- */

  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;

    if (e.key === 'a' || e.key === 'A') {
      if (analyticsPanel.isOpen) closeAnalytics();
      else openAnalytics();
      return;
    }

    if (mode === 'replay') {
      switch (e.key) {
        case ' ':
          e.preventDefault();
          replay.toggle();
          return;
        case 'ArrowRight':
          e.preventDefault();
          replay.step(1);
          return;
        case 'ArrowLeft':
          e.preventDefault();
          replay.step(-1);
          return;
        case 'Escape':
          if (analyticsPanel.isOpen) closeAnalytics();
          else void setMode('brain');
          return;
        case 'm':
        case 'M':
          void setMode('map');
          return;
        case 'g':
        case 'G':
          void setMode('agents');
          return;
        default:
          return;
      }
    }

    const num = Number(e.key);
    if (num >= 1 && num <= 6) {
      focusRegion(REGION_ORDER[num - 1]);
      return;
    }
    switch (e.key) {
      case 'Escape':
        if (analyticsPanel.isOpen) closeAnalytics();
        else if (mode === 'agents') void setMode('brain');
        else clearSelection();
        break;
      case ' ':
        e.preventDefault();
        impulses.setPaused(!impulses.isPaused);
        hud.setPaused(impulses.isPaused);
        break;
      case 'm':
      case 'M':
        void setMode(mode === 'map' ? 'brain' : 'map');
        break;
      case 'g':
      case 'G':
        void setMode(mode === 'agents' ? 'brain' : 'agents');
        break;
      case 'r':
      case 'R':
        void setMode('replay');
        break;
      default:
        break;
    }
  });

  /* ------------------------------ frame ------------------------------ */

  let activitySmooth = 1;
  let lastPressureCheck = 0;

  engine.onFrame((dt, t) => {
    brain.update(dt, t);
    regions.update(dt, t, engine.camera, engine.size);
    impulses.update(dt, t);
    map.update(dt, t, engine.camera, engine.size);
    agents3d.update(dt, t, engine.camera, engine.size);
    replay.update(dt);

    // Data-driven brain: cloud brightness follows the live event rate.
    const target = 1 + Math.min(1, store.eventsPerMin / 30) * 0.45;
    activitySmooth += (target - activitySmooth) * Math.min(1, dt * 1.5);
    brain.setActivity(activitySmooth);

    // Payload pressure ring at the temporal anchor (worst live session).
    const now = performance.now();
    if (now - lastPressureCheck > 500) {
      lastPressureCheck = now;
      let worst = 0;
      for (const s of store.sessions) {
        const ratio = (s.payloadBytes ?? 0) / PAYLOAD_TRIM_BYTES;
        if (ratio > worst) worst = ratio;
      }
      regions.setPressure(worst > 0.4 ? { ratio: worst } : null);
    }
  });

  engine.start();
  connect();

  // Debug/QA hook — used by scripts/qa-shot.js (and the console).
  (window as unknown as Record<string, unknown>).__brain = {
    engine,
    store,
    map,
    agents3d,
    agentsPanel,
    impulses,
    hud,
    replay,
    analytics: analyticsPanel,
    loadReplay,
    loadAnalytics,
    openAnalytics,
    closeAnalytics,
    analyticsOpen: () => analyticsPanel.isOpen,
    replayState: () => ({ active: replayActive, id: replayId, ...replay.state }),
    mode: () => mode,
    setMode,
    focusRegion,
    focusSession,
    liveByAgent,
  };

  // Deep-link: ?mode=map | agents | replay; &session=<id> loads a replay or focuses.
  const params = new URLSearchParams(window.location.search);
  const urlMode = params.get('mode');
  const urlSession = params.get('session');
  if (urlMode === 'map') void setMode('map');
  if (urlMode === 'agents') void whenConnected().then(() => setMode('agents'));
  if (urlMode === 'replay') {
    void setMode('replay').then(() => {
      if (urlSession) void loadReplay(urlSession);
    });
  } else if (urlSession) {
    focusSession(urlSession);
  }
  if (params.get('analytics') === '1') void whenConnected().then(() => openAnalytics());

  // Dismiss the boot overlay after a beat so the first frames land smoothly.
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      document.getElementById('boot')?.classList.add('done');
    }),
  );
}

boot().catch((err) => {
  console.error('[brain] boot failed:', err);
  const bootEl = document.getElementById('boot');
  if (bootEl) {
    bootEl.innerHTML =
      '<div class="boot-glyph" style="color:#ff0044">▲</div>' +
      '<div class="boot-text">renderer failed — check the console</div>';
  }
});
