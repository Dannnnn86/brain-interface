---
tags: [log]
status: active
created: 2026-11-15
---

# Log

## 2026-11-15 — Initialized
Project scaffolded at `D:\projects\44-brain-interface`. Design spec approved; implementation plan written. Phase 1 (Foundation) starts: opencode plugin with WebSocket server, web app scaffold, 3D scene.

## 2026-11-15 — Milestone 1 (Foundation) complete
- Full stack built and verified: server (REST+WS+vault watcher+simulator), web app
  (WebGPU brain cloud, impulses, HUD), zero-dep reporter plugin (deployed + registered).
- Key finding: WebGPU native points are locked at 1px (point-list topology) — cloud
  rebuilt with the documented Sprite + PointsNodeMaterial + instancedBufferAttribute
  pattern (`sprite.count` drives instancing). Verified via headless screenshot + vision QA.
- Smoke test: 8/8. QA shots: boot OK, 30 session cards, feed flowing, 6 labels, 128-140fps
  (SwiftShader headless; higher on real GPU).
- Committed as `c29f021` (42 files) on Dan's go.
- Roadmap written: [[docs/superpowers/plans/2026-11-15-brain-interface-m2-roadmap]]
  (M2 Explorer: architecture map + focus interactions + event recorder;
  M3 Time Machine: replay; M4 Analyst: analytics + persistence).
- Next: M2-A live plugin verification after opencode restart, then M2-B map.

## 2026-11-15 — Milestone 2 (Explorer) complete
- **Event recorder** (`server/src/recorder.js`): every normalized event appended
  to `server/data/events/YYYYMMDD.jsonl` (fire-and-forget); `GET /api/events`
  serves them; ingest logs first-event-per-session + endings.
- **Architecture Map**: 169-node constellation (providers→models→agents→
  skills→MCP→plugins rings, colored edges, CPU picking, hover/select, fly-to,
  detail panel); BRAIN|MAP pill with anime crossfade; `?mode=map` deep link.
- **Focus layer**: region orbs clickable (+keys 1-6) → info panel + fly-to;
  session card click → highlight (others dim to 22%) + camera + detail;
  Space = pause impulses (PAUSED badge); Esc clears.
- **Impulse upgrades**: per-model color tint (30% lerp), error shockwave rings,
  24-particle bursts, ghosts, global fade.
- **Tests**: smoke 10/10, `scripts/qa-interact.js` 10/10 (new), qa-shot both
  modes + vision QA clean; `scripts/cdp-eval.js` added for debugging.
- Gotcha: Vite dev cache served stale CSS after rapid saves (watcher missed a
  save) — restart Vite; diagnose with cdp-eval rule inspection.

## 2026-11-15 — Milestone 3 (Time Machine) complete
- **Plugin verified LIVE**: real opencode sessions recorded (own M1 session =
  332 frames) — the whole pipeline works with reality, not just the simulator.
- **Timeline API** (`server/src/timeline.js` + REST/WS): recorded jsonl source
  (≥5 events) with transcript fallback; idle-gap compression (60s cap) in both
  — 17h real session → 2.2h replay; LRU-20 cache; `totals` for counters.
- **Replay UI**: REPLAY pill (3-mode), searchable session picker (live
  disabled), timeline bar (transport, 0.5–100×, drag scrub + bookmark ticks,
  counters), replay log panel; live feed/legend hidden in replay mode.
- **ReplayEngine**: frame stream into the same impulse system; backward seek =
  clear + history respawn; stepping; Space/←/→/Esc/r keys; `?mode=replay&
  session=` deep-link (connection-race fixed with whenConnected()).
- **Tests**: smoke 12/12 (marker-fixture timeline + real-session bounds),
  qa-interact 16/16 (full replay flow), vision QA + deterministic CDP checks
  (vision false-positive on feed/legend hidden state — CDP confirmed correct).
- **Durable fix**: Vite `server.watch.usePolling` (Windows watcher reliability;
  stale-CSS bit twice across sessions).
- Deferred: token capture (M4, needs a probe pass over live event shapes).

## 2026-11-15 — Milestone 4 (Analyst) complete — ROADMAP COMPLETE
- **analytics.js**: tool health (per-session call→result pairing), 30-day
  activity, models, 7×24 local-hour heatmap, errors, skill usage, byType;
  scope all|real (simulated excluded); 60s cache. Cross-checked vs raw jsonl:
  exact match (24425 events / 5676 calls, delta 0). Recorder MAX_READ 5k→50k.
- **Analytics overlay**: totals count-ups, tool bars (okRate colors), canvas
  sparkline, model bars, 168-cell heatmap, skills, errors; ALL/REAL toggle;
  open via system-panel link / `a` / `?analytics=1`.
- **Brain heat**: region orbs swell by activity share (sqrt) from analytics.
- **Map**: skill nodes swell by real invocation counts.
- Fixes: sessions panel overlapped feed (max-height cap); vision false-positive
  rate noted again (heatmap "missing" = below fold; 168 cells in DOM).
- Tests: smoke 14/14, qa-interact 20/20. Vite polling: 0 restarts needed.
- Remaining nice-to-haves (parking lot): token capture probe, IndexedDB
  offline boot, agent→skill map edges, WebM export, Telegram digest.

## 2026-11-15 — Milestone 5 (Guardian & Insight) complete
- **Payload pressure**: plugin v2 incremental estimator (+ runtime.start
  handshake, token capture); card gauges, panel strip, temporal pressure ring;
  sim heavy-session spikes (gauge peaked 19.1/18 MB). 18MB trim constant shared.
- **Tokens & cost**: SDK-verified message.updated capture (tokens+cost,
  cumulative per session); analytics tokens card + per-model tokens/cost.
- **Problem sessions**: 10-min error-episode clustering, click → instant
  replay. **Unknown-skill detection** (real `unknown×2` caught).
- **Dead-skill dimming** on map; **bloom** (TSL, WebGPU-only, 59fps headless)
  + activity-driven cloud brightness.
- **Left panel = current opencode run**: runtime.start resets deck; WS live-only;
  picker fetches full catalog (500 cap); empty-state hint card.
- **500-session cutoff**: oldest idle/completed evicted (memory/lists only;
  vault files untouched); evicted ids replay via index.md scan.
- Tests: smoke 17/17, qa-interact 22/22, vision clean. Plugin deployed —
  live payload/tokens verify on next opencode restart.

## 2026-11-15 — Auto-start at logon
- Scheduled task `BrainInterfaceServer` registered (current user, at logon):
  runs scripts/start-server.vbs (invisible wscript) → node server/src/index.js
  --serve-web on :3030, restarts up to 3× on crash, log at
  data/server-autostart.log. Management: npm run autostart:{install,remove,
  start,stop,status}.
- Production URL: http://localhost:3030 (serves built UI; live mode, no sim).
- dev/sim now detect an occupied :3030 and reuse the running server instead of
  failing (dev UI proxies to it).
- Verified live: task started the server (pid 11064), health ok, web 200.

## 2026-11-18 — opencode 2.3.0 V2 plugin port (fix: "no sessions detected")
The 2.3.0 update switched opencode to the V2 plugin API (breaking change): `plugin` →
`plugins` (directories only), default-export `{ id, setup(ctx) }`, events via
`ctx.event.subscribe()`, payloads under `event.data`. The V1 reporter stopped loading,
so the live deck showed zero sessions.

- **Reporter ported** (`plugin/brain-interface/index.js`): V2 event map
  (`session.created/renamed`, `session.status`, `session.idle`,
  `session.execution.failed`, `session.tool.input.started/ended`,
  `session.tool.success/failed`, `session.text.ended`, `session.usage.updated`)
  → existing wire protocol; process-singleton via globalThis (one subscription
  across locations, one `runtime.start` per server run); payload estimator,
  backoff, fail-silence unchanged.
- **session-logger ported** (`plugin/session-logger.index.js`): V2 has NO
  `session.messages` client method — fetch chain probes `message.list` (full
  durable transcript) then `session.context` (post-compaction window); flat V2
  messages adapted to the V1 `{ info, parts }` wrapper so rendering/dedup/bytes
  are untouched; `session.execution.failed/interrupted` replace the removed
  `session.error` trigger; step/execution debounce kept; **process-singleton
  added** — dual instances (one per location) were racing appends into the same
  transcript (duplicate messages). Diag file log at
  `~/.config/opencode/plugins/session-logger/log.txt`.
- **Config**: `plugins` array; dead `mcp-bridge.js` file entry removed (ported
  separately as a directory plugin).
- **Map fix**: `server/src/state.js` reads `cfg.plugins` (fallback `plugin`) and
  `cfg.mcp.servers` (fallback flat) so the Architecture Map keeps plugin/MCP nodes.
- Verified: both plugins `active` in `/api/plugin`; captures land
  (`appended`, `logged: true` in diag); transcripts render headers, tool blocks,
  results; live deck receives impulses.

## 2026-11-18 — M6: Agents Section (AGENTS mode + live agent attribution)

Dan's YouTube channel-management system needs first-class agents in the brain.
The old "agents" was a name list scraped from filenames; now agents are rich
records with a dedicated 3D section.

- **Catalog** (`server/src/state.js`): `collectAgentDetails()` discovers
  built-ins → inline `agents` in opencode.jsonc → global
  `~/.config/opencode/agents/**` (recursive; folder prefix = team, legacy
  `agent/` still read) → project agents under `agentRoots` from
  `data/local.json` (`<root>/<project>/.opencode/agents/**`). Parses
  frontmatter (description, mode, model incl. expanded objects, color, steps;
  BOM-safe) and skips `hidden`/`disabled`. Team comes from the folder prefix
  (`agents/youtube/trend-scout.md` → team youtube). Fixture-tested 15/15.
- **Protocol** (`shared/protocol.js` + `.d.ts`): `AgentInfo` +
  `SystemState.agentDetails` (additive; `agents: string[]` kept), `agent` on
  `SystemEvent`/`SessionSummary`, `normalizeAgentInfo/List`,
  `agentDisplayName`.
- **Live attribution** (`plugin/brain-interface/index.js`, synced to repo):
  captures `data.agent` from `session.created` + `session.agent.selected` and
  stamps it on every event for that session; ingest stores it on the live
  summary. Verified end-to-end via a POSTed event (session summary carries
  `youtube/trend-scout`). Plugin edit goes live on the next opencode restart.
- **AGENTS mode** (`web`): 4th pill (BRAINÂ·MAPÂ·AGENTSÂ·REPLAY), `G` key,
  `?mode=agents`, and the frontal lobe now opens it on click. New
  `agentConstellation.ts` (team hubs + agent orbs in front of the frontal
  lobe, frontmatter colors or deterministic palette, live pulses, CPU picking,
  fly-to) and `agentsPanel.ts` (roster grouped by team: dot, name, mode chip,
  model, live badge, description; click selects). MAP's agent ring and HUD
  session cards now show real agent data/colors and agent tags.
- **QA**: build clean; smoke 17/17; qa-interact 24/24 (agents block added:
  frontal→AGENTS, roster swap, row click detail); qa-shot `?mode=agents`
  screenshots reviewed via vision (team labels GENERAL/BUILTIN visible,
  colored orbs, no collisions; frame-loop update call was missing → fixed).
- Notes: `scripts/qa-interact.js` header arrow bytes were mangled — repaired
  while extending. `data/local.json` now carries `agentRoots: ["D:\\projects"]`.

- 2026-11-18 - v0.5 BEAM BRIDGE: brain exposed to the phone over the tailnet.
  config.js: HOST stays 127.0.0.1 (reporter plugin) + EXTRA_HOSTS via
  BRAIN_EXTRA_HOSTS; index.js binds an extra http server per host (same
  requestHandler, same WS hub) and RETRIES failed extra binds every 60s
  (boot races tailscaled). start-server.vbs sets BRAIN_EXTRA_HOSTS inside
  the cmd line (WScript Environment("PROCESS") unreliable under the task).
  Reporter plugin (deployed to ~/.config/opencode/plugins/brain-interface/):
  ported to the opencode 2.3.0 V2 plugin API (id+setup, ctx.event.subscribe,
  durable data envelope, granular event names, session titles fetched via
  ctx.session.get({sessionID})), consume() resubscribes if the event stream
  ever ends (silently went deaf once), + Windows firewall allow rule for
  node.exe:3030 scoped to 100.64.0.0/10 (auto block-rules removed).
  Verified: gateway -> http://100.65.71.54:3030/api/health 200; live deck
  refills with real titles after every restart. Master plugin copy back at
  plugin/brain-interface.js (a parallel sync had moved it).

## 2026-11-19 — Phone layout: bottom dock + portrait camera framing

Dan watches the 3D brain from his phone (over tailnet); the desktop HUD was
unusable there. Desktop CSS is untouched — every rule below is scoped to
`@media (max-width: 760px)` plus a `#hud.mobile` class set from JS.

- **Diagnosis**: 300px side panels + 460px feed stacked over the 3D on a
  390px screen; detail panel anchored at `top:330px` covered the bottom 60%;
  mode pill (~316px) cramped; fixed 16:9 camera vectors clipped rings at
  aspect 0.46; touch still ran the 60ms hover-pick loop.
- **Layout** (`main.css`): full-width segmented mode pill (4 equal buttons,
  PAUSED badge drops below); sessions deck / agents roster become a **bottom
  dock** — collapsed to a 52px header by default, chevron (`addDockToggle`
  in `hud.ts`, shared with `agentsPanel.ts`) toggles `.dock-open` up to
  `48dvh`; detail panels become full-width bottom sheets and hide the dock
  while open (`has-detail`); feed, legend and replay log hidden; replay bar
  wraps to transport + full-width track; analytics full-bleed with 2-up
  totals; safe-area insets (`viewport-fit=cover`, `env()`, `dvh` fallbacks);
  3D labels a notch smaller.
- **Camera** (`main.ts modeView`): narrow screens get steeper compositions
  (brain 60,150,660 · map 0,660,430 · agents 0,600,540→240) and an aspect
  fit factor `clamp(0.9/aspect, 1, 2)` on the camera offset (portrait
  390x844 → ×1.95, desktop exactly 1.0). Boot snaps to the fitted view;
  re-fit only on a narrow/wide breakpoint flip or orientation change —
  never on ordinary resize, so pinch-zoom is safe. Orbit maxDistance
  1100→1600 so fitted distances are reachable.
- **Touch**: hover picking gated to `(hover: hover) and (pointer: fine)`;
  tap-vs-drag rejection (6px) already existed and works.
- **QA tooling**: `qa-shot.js --size=WxH --dpr=N` (CDP device emulation
  before navigation); new `scripts/qa-mobile.js` — 12 checks incl. pill fit,
  dock collapse/expand, roster tap → in-viewport detail sheet, portrait
  camera distance (1534 vs desktop 637), no horizontal overflow.
- **Evidence**: build clean; qa-mobile **12/12**; qa-interact **24/24**
  (desktop unaffected: pill x=633 w=316, hudMobile false); phone screenshots
  (brain + agents) vision-QA'd — pill readable, dock collapsed, constellation
  framed, brain fills portrait, no overlaps.

## 2026-11-21 — Fix after system-wide V2 config migration (missing sessions + empty providers)

Dan: "we just changed the system earlier" (opencode V1→native V2 config migration +
memory reorg that morning). Two casualties in the 3D brain, both found with evidence
not claims (smoke 16/17 was the tell):

1. **Missing sessions** — `MAX_TRACKED_SESSIONS = 500` evicted the oldest disk
   entries from the catalog; the vault registry had grown to 832 entries, so 337
   sessions (2026-08-08 → 09-17) vanished from the replay picker. Many opencode
   restarts during the migration made the gap obvious (left deck resets on
   runtime.start by design; picker is the full catalog). Fix: cap 500 → 5000
   (`server/src/sessions.js`) — entries are a few hundred bytes, so the full
   registry is ~1 MB; the cap is now a runaway guard, not a working-set limit.
   Verified: /api/sessions serves 820, range 2026-08-08 → today; an evicted Aug
   session replays (detail + transcript + timeline frames all resolve via the
   index.md scan path).

2. **0 providers in SYSTEM/MAP** — `buildSystemState()` read `cfg.provider`
   (V1); the migration renamed the key to `providers`. Fix in
   `server/src/state.js`: `cfg.providers || cfg.provider` (V1 fallback kept for
   the public repo). mcp/plugins keys already handled both shapes; agents and
   disabled_providers unchanged in V2. Verified: 8 providers (anthropic, ollama,
   omniroute, nvidia, google, tokenharbor, omni-route, freellmapi).

Also confirmed working post-migration: live agent attribution now flows (reporter
plugin active after opencode restart — events carry `agent: build/plan/...`).

Server restarted via autostart scripts (stop leaves the node child alive — kill
the port-3030 owner pid, then start). Gates: smoke **17/17**, qa-interact
**24/24**, catalog + replay + provider ring verified against the live server.
