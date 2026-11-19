/**
 * agentsPanel.ts — the AGENTS roster: every agent grouped by team, with
 * role, mode, model and a live-session badge. Visible only in agents mode
 * (CSS-scoped: #hud.mode-agents #panel-agents). Clicking a row selects the
 * agent in the 3D constellation.
 */
import { animate } from 'animejs';
import { addDockToggle } from './hud.js';
import type { AgentInfo } from '@shared/protocol.js';

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  parent?: HTMLElement,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (parent) parent.appendChild(node);
  return node;
}

function modelLeaf(model: string | null): string {
  if (!model) return 'inherit';
  const parts = model.split('/');
  return parts[parts.length - 1] || model;
}

const MODE_BADGE: Record<AgentInfo['mode'], string> = {
  primary: 'P',
  subagent: 'S',
  all: 'A',
};

export class AgentsPanel {
  readonly root: HTMLElement;
  private subEl: HTMLElement;
  private body: HTMLElement;
  private lastSignature = '';
  private rows = new Map<string, HTMLElement>();

  /** Set by main.ts: fired when an agent row is clicked. */
  onPick: ((agentId: string) => void) | null = null;

  constructor(parent: HTMLElement) {
    this.root = el('div', 'panel', parent);
    this.root.id = 'panel-agents';

    const head = el('div', 'panel-head', this.root);
    el('div', 'panel-title', head).textContent = 'agent teams';
    this.subEl = el('div', 'agents-sub', head);
    addDockToggle(this.root, head); // mobile dock chevron (hidden on desktop)

    this.body = el('div', 'agents-body', this.root);
  }

  /**
   * Re-render the roster. Cheap: early-returns unless the agent list or the
   * live-session map actually changed (live events fire often).
   */
  render(details: AgentInfo[], liveByAgent: Map<string, string[]>): void {
    const liveCounts = [...liveByAgent.entries()]
      .map(([id, sessions]) => `${id}:${sessions.length}`)
      .sort()
      .join('|');
    const signature = `${details.map((a) => a.id).join(',')}#${liveCounts}`;
    if (signature === this.lastSignature) return;
    const firstRender = this.lastSignature === '';
    this.lastSignature = signature;

    const teams = new Map<string, AgentInfo[]>();
    for (const agent of details) {
      const list = teams.get(agent.team) || [];
      list.push(agent);
      teams.set(agent.team, list);
    }
    const liveTotal = liveByAgent.size;

    this.subEl.textContent = `${details.length} agents · ${teams.size} teams${liveTotal ? ` · ${liveTotal} live` : ''}`;

    this.body.replaceChildren();
    this.rows.clear();

    for (const [team, members] of teams) {
      const group = el('div', 'agents-team', this.body);
      const headRow = el('div', 'agents-team-head', group);
      const teamLive = members.filter((m) => liveByAgent.has(m.id)).length;
      el('span', 'agents-team-name', headRow).textContent =
        team === 'builtin' ? 'built-in' : team;
      if (teamLive) {
        const badge = el('span', 'agents-live-badge', headRow);
        badge.textContent = `● ${teamLive} live`;
      }

      for (const agent of members) {
        const live = liveByAgent.get(agent.id) ?? [];
        const row = el('button', 'agents-row', group);
        row.type = 'button';
        row.dataset.agentId = agent.id;

        const dot = el('span', 'agents-dot', row);
        const color = agent.color || '#b84aff';
        dot.style.background = color;
        dot.style.boxShadow = `0 0 8px ${color}`;

        const main = el('span', 'agents-main', row);
        const nameRow = el('span', 'agents-name-row', main);
        el('span', 'agents-name', nameRow).textContent = agent.name;
        const mode = el('span', 'agents-mode-chip', nameRow);
        mode.textContent = MODE_BADGE[agent.mode] ?? 'S';
        mode.title = agent.mode;
        if (live.length) {
          const liveBadge = el('span', 'agents-row-live', nameRow);
          liveBadge.textContent = `● ${live.length}`;
          liveBadge.title = `live: ${live.map((s) => s).join(' · ')}`;
        }
        el('span', 'agents-desc', main).textContent =
          agent.description || 'no description';

        el('span', 'agents-model', row).textContent = modelLeaf(agent.model);
        el('span', 'agents-model', row).title = agent.model ?? 'inherits the session model';

        row.addEventListener('click', () => this.onPick?.(agent.id));
        this.rows.set(agent.id, row);

        if (!firstRender) continue;
        // Enter animation on first paint only (re-renders stay still).
        animate(row, { opacity: [0, 1], translateX: [-10, 0], duration: 260, ease: 'out(3)' });
      }
    }
  }

  /** Highlight the selected agent's row (null clears). */
  setSelected(agentId: string | null): void {
    for (const [id, row] of this.rows) {
      row.classList.toggle('selected', id === agentId);
    }
  }
}
