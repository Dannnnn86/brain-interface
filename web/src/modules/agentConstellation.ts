/**
 * agentConstellation.ts — the AGENTS section: every opencode agent as a
 * glowing orb, clustered by team, floating in front of the frontal lobe.
 *
 * Layout: one hub per team on an outer ring; agent satellites in a small
 * cluster around their hub. Edges read hub → agent. Agents carry their
 * frontmatter color (or a deterministic palette fallback) and pulse when
 * they have live sessions.
 *
 * Same patterns as ArchitectureMap: CPU picking (project + nearest screen
 * point), HTML labels projected per frame, additive sprites, gentle spin.
 */
import * as THREE from 'three/webgpu';
import { makeGlowTexture } from '../engine/engine.js';
import type { AgentInfo } from '@shared/protocol.js';

export type ConstellationNodeKind = 'team' | 'agent';

export interface AgentNode {
  index: number;
  kind: ConstellationNodeKind;
  /** 'team:<team>' or the agent id. */
  id: string;
  team: string;
  label: string;
  color: THREE.Color;
  baseColor: THREE.Color;
  size: number;
  pos: THREE.Vector3;
  agent: AgentInfo | null;
  live: boolean;
}

/** Deterministic palette for agents without a frontmatter color. */
const AGENT_PALETTE = [0xb84aff, 0x5fd7ff, 0xff6b8a, 0x59d98a, 0xf2b84b, 0x9d8cff, 0xff9dc1, 0x7ae0c8];
const TEAM_HUB_COLOR = 0x9db8ff;

function hashColor(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return AGENT_PALETTE[h % AGENT_PALETTE.length];
}

function agentColor(agent: AgentInfo): number {
  if (agent.color && /^#[0-9a-f]{6}$/.test(agent.color)) return parseInt(agent.color.slice(1), 16);
  return hashColor(agent.id);
}

function agentSize(agent: AgentInfo): number {
  if (agent.mode === 'primary') return 15;
  if (agent.mode === 'all') return 13;
  return 11;
}

export interface PickResult {
  node: AgentNode;
  screenX: number;
  screenY: number;
}

export interface FlyTarget {
  position: THREE.Vector3;
  target: THREE.Vector3;
}

/** Where the constellation floats: in front of the frontal lobe anchor. */
export const AGENT_GROUP_CENTER = new THREE.Vector3(0, 40, 290);

export class AgentConstellation {
  readonly group = new THREE.Group();

  private nodes: AgentNode[] = [];
  private teams: AgentNode[] = [];
  private hovered: AgentNode | null = null;
  private selected: AgentNode | null = null;

  private sprites: THREE.Sprite[] = [];
  private edgesMesh: THREE.LineSegments | null = null;
  private fade = 1;

  private labels = new Map<AgentNode, HTMLElement>();
  private labelsRoot: HTMLElement;
  /** agent id → live session titles */
  private liveByAgent = new Map<string, string[]>();

  constructor(labelsRoot: HTMLElement) {
    this.labelsRoot = labelsRoot;
    this.group.position.copy(AGENT_GROUP_CENTER);
    this.group.rotation.x = -0.42; // tilt toward the camera like the map
    this.group.visible = false;
  }

  /* ------------------------------ build ------------------------------ */

  build(details: AgentInfo[]): void {
    this.disposeScene();
    const nodes: AgentNode[] = [];

    // Group agents by team (server pre-sorts: teams alpha, builtins last).
    const teams = new Map<string, AgentInfo[]>();
    for (const agent of details) {
      const list = teams.get(agent.team) || [];
      list.push(agent);
      teams.set(agent.team, list);
    }

    const teamNames = [...teams.keys()];
    const outerRadius = Math.max(120, teamNames.length * 14);

    const addNode = (
      kind: ConstellationNodeKind,
      id: string,
      team: string,
      label: string,
      pos: THREE.Vector3,
      color: number,
      size: number,
      agent: AgentInfo | null,
    ): AgentNode => {
      const node: AgentNode = {
        index: nodes.length,
        kind,
        id,
        team,
        label,
        color: new THREE.Color(color),
        baseColor: new THREE.Color(color),
        size,
        pos,
        agent,
        live: false,
      };
      nodes.push(node);
      return node;
    };

    teamNames.forEach((team, i) => {
      const hubAngle = (i / Math.max(1, teamNames.length)) * Math.PI * 2 - Math.PI / 2;
      const hub = addNode(
        'team',
        `team:${team}`,
        team,
        team,
        new THREE.Vector3(Math.cos(hubAngle) * outerRadius, 0, Math.sin(hubAngle) * outerRadius),
        TEAM_HUB_COLOR,
        22,
        null,
      );

      const members = teams.get(team)!;
      const clusterRadius = Math.min(64, 22 + members.length * 7);
      const spread = Math.min(Math.PI * 1.4, members.length * 0.55);
      members.forEach((agent, j) => {
        const angle = hubAngle + (members.length > 1 ? (j / (members.length - 1) - 0.5) * spread : 0);
        const r = clusterRadius + (j % 2) * 12;
        addNode(
          'agent',
          agent.id,
          team,
          agent.name,
          new THREE.Vector3(
            hub.pos.x + Math.cos(angle) * r,
            ((j % 3) - 1) * 9,
            hub.pos.z + Math.sin(angle) * r,
          ),
          agentColor(agent),
          agentSize(agent),
          agent,
        );
      });
    });

    this.nodes = nodes;
    this.teams = nodes.filter((n) => n.kind === 'team');
    this.buildSprites();
    this.rebuildEdges();
    this.buildLabels();
    this.refreshLive();
  }

  private buildSprites(): void {
    const glow = makeGlowTexture();
    for (const node of this.nodes) {
      const material = new THREE.SpriteMaterial({
        map: glow,
        color: node.baseColor,
        transparent: true,
        opacity: node.kind === 'team' ? 0.42 : 0.6,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const sprite = new THREE.Sprite(material);
      sprite.position.copy(node.pos);
      sprite.scale.setScalar(node.size);
      this.group.add(sprite);
      this.sprites.push(sprite);
    }
  }

  private rebuildEdges(): void {
    if (this.edgesMesh) {
      this.group.remove(this.edgesMesh);
      this.edgesMesh.geometry.dispose();
      this.edgesMesh = null;
    }
    const teamsById = new Map(this.teams.map((t) => [t.team, t]));
    const segments: Array<{ a: AgentNode; b: AgentNode; color: THREE.Color }> = [];
    for (const node of this.nodes) {
      if (node.kind !== 'agent') continue;
      const hub = teamsById.get(node.team);
      if (!hub) continue;
      segments.push({ a: hub, b: node, color: node.baseColor.clone().multiplyScalar(0.3) });
    }
    const positions = new Float32Array(segments.length * 6);
    const colors = new Float32Array(segments.length * 6);
    segments.forEach((s, i) => {
      positions.set([s.a.pos.x, s.a.pos.y, s.a.pos.z, s.b.pos.x, s.b.pos.y, s.b.pos.z], i * 6);
      colors.set([s.color.r, s.color.g, s.color.b, s.color.r, s.color.g, s.color.b], i * 6);
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    const mat = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.7,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const mesh = new THREE.LineSegments(geo, mat);
    mesh.frustumCulled = false;
    this.edgesMesh = mesh;
    this.group.add(mesh);
  }

  private buildLabels(): void {
    for (const el of this.labels.values()) el.remove();
    this.labels.clear();
    for (const node of this.nodes) {
      const el = document.createElement('div');
      el.className = node.kind === 'team' ? 'map-label team-label' : 'map-label';
      el.textContent = node.label;
      el.style.display = 'none';
      this.labelsRoot.appendChild(el);
      this.labels.set(node, el);
    }
  }

  /* ---------------------------- live state ---------------------------- */

  /** Feed live sessions: agent id → session titles. */
  setLive(liveByAgent: Map<string, string[]>): void {
    this.liveByAgent = liveByAgent;
    this.refreshLive();
  }

  private refreshLive(): void {
    for (const node of this.nodes) {
      if (node.kind !== 'agent') continue;
      node.live = this.liveByAgent.has(node.id);
    }
  }

  /** live agent ids (for the roster badge) */
  getLiveAgents(): Set<string> {
    return new Set(this.liveByAgent.keys());
  }

  /* --------------------------- interaction --------------------------- */

  setHover(node: AgentNode | null): void {
    this.hovered = node;
  }

  setSelected(node: AgentNode | null): void {
    this.selected = node;
  }

  get selectedNode(): AgentNode | null {
    return this.selected;
  }

  /** CPU picking: nearest visible node under the pointer (screen space). */
  pick(px: number, py: number, camera: THREE.Camera, size: { w: number; h: number }): PickResult | null {
    const v = new THREE.Vector3();
    let best: PickResult | null = null;
    let bestDist = Infinity;
    for (const node of this.nodes) {
      v.copy(node.pos).applyMatrix4(this.group.matrixWorld).project(camera);
      if (v.z > 1 || v.z < -1) continue;
      const sx = (v.x * 0.5 + 0.5) * size.w;
      const sy = (-v.y * 0.5 + 0.5) * size.h;
      const dist = Math.hypot(px - sx, py - sy);
      const threshold = node.size * 0.9 + 16;
      if (dist < threshold && dist < bestDist) {
        bestDist = dist;
        best = { node, screenX: sx, screenY: sy };
      }
    }
    return best;
  }

  flyTargetFor(node: AgentNode): FlyTarget {
    const world = node.pos.clone().applyMatrix4(this.group.matrixWorld);
    const outward = new THREE.Vector3(world.x - AGENT_GROUP_CENTER.x, 0, world.z - AGENT_GROUP_CENTER.z);
    if (outward.lengthSq() < 1) outward.set(0, 0, 1);
    outward.normalize();
    return {
      position: world.clone().add(outward.multiplyScalar(150)).add(new THREE.Vector3(0, 110, 90)),
      target: world.clone(),
    };
  }

  /** Detail rows for the HUD's detail panel. */
  infoFor(node: AgentNode): { title: string; kind: string; rows: Array<[string, string]> } {
    if (node.kind === 'team') {
      const members = this.nodes.filter((n) => n.kind === 'agent' && n.team === node.team);
      const liveCount = members.filter((m) => m.live).length;
      return {
        title: node.label,
        kind: 'team',
        rows: [
          ['type', 'team'],
          ['agents', String(members.length)],
          ['live', String(liveCount)],
          ['members', members.map((m) => m.label).join(', ')],
        ],
      };
    }
    const agent = node.agent!;
    const live = this.liveByAgent.get(agent.id) ?? [];
    const rows: Array<[string, string]> = [
      ['team', agent.team],
      ['mode', agent.mode],
      ['model', agent.model ?? 'inherit'],
    ];
    if (agent.steps) rows.push(['steps', String(agent.steps)]);
    rows.push(['source', agent.source]);
    if (agent.description) rows.push(['role', agent.description]);
    if (live.length) rows.push(['live', `${live.length} session${live.length > 1 ? 's' : ''}`]);
    return { title: agent.name, kind: 'agent', rows };
  }

  nodeCount(): number {
    return this.nodes.length;
  }

  /** Find an agent node by agent id (roster → 3D selection). */
  nodeById(agentId: string): AgentNode | null {
    return this.nodes.find((n) => n.kind === 'agent' && n.id === agentId) ?? null;
  }

  /* ------------------------------ render ------------------------------ */

  setFade(v: number): void {
    this.fade = THREE.MathUtils.clamp(v, 0, 1);
  }

  setVisible(v: boolean): void {
    this.group.visible = v;
    if (!v) {
      for (const el of this.labels.values()) el.style.display = 'none';
    }
  }

  update(dt: number, t: number, camera: THREE.Camera, size: { w: number; h: number }): void {
    if (!this.group.visible) return;
    this.group.rotation.y += dt * 0.02;

    const now = performance.now();
    for (let i = 0; i < this.nodes.length; i++) {
      const node = this.nodes[i];
      const sprite = this.sprites[i];
      if (!sprite) continue;

      const isHot = node === this.hovered || node === this.selected;
      const phase = node.index * 1.7;
      let scale = node.size * (1 + Math.sin(t * 1.1 + phase) * 0.07);
      let opacity = (node.kind === 'team' ? 0.42 : 0.6) * this.fade;

      if (node.live) {
        scale *= 1.18 + Math.sin(t * 3.1 + phase) * 0.12;
        opacity = Math.min(0.95, opacity + 0.3);
      }
      if (isHot) scale *= 1.4;

      sprite.scale.setScalar(scale);
      sprite.material.opacity = opacity;

      // Color: live agents run hot; selected/hovered brighten.
      if (isHot || node.live) {
        sprite.material.color.copy(node.baseColor).multiplyScalar(node.live ? 1.25 : 1.1);
      } else {
        sprite.material.color.copy(node.baseColor).multiplyScalar(0.9);
      }
    }

    // Labels: team hubs always; agents on hover/selection/live.
    const v = new THREE.Vector3();
    for (const node of this.nodes) {
      const el = this.labels.get(node);
      if (!el) continue;
      const show =
        node.kind === 'team' || node.live || node === this.hovered || node === this.selected;
      if (!show) {
        if (el.style.display !== 'none') el.style.display = 'none';
        continue;
      }
      v.copy(node.pos).applyMatrix4(this.group.matrixWorld).project(camera);
      if (v.z > 1 || v.z < -1) {
        el.style.display = 'none';
        continue;
      }
      const x = (v.x * 0.5 + 0.5) * size.w;
      const y = (-v.y * 0.5 + 0.5) * size.h;
      el.style.display = '';
      el.style.left = `${x.toFixed(1)}px`;
      el.style.top = `${(y + node.size * 0.9 + 14).toFixed(1)}px`;
      const emphasis = node === this.hovered || node === this.selected ? 'strong' : 'dim';
      if (el.dataset.emphasis !== emphasis) el.dataset.emphasis = emphasis;
      if (node.kind === 'agent' && node.live && now) {
        el.classList.add('live');
      } else {
        el.classList.remove('live');
      }
    }
  }

  private disposeScene(): void {
    for (const sprite of this.sprites) {
      this.group.remove(sprite);
      sprite.material.dispose();
    }
    this.sprites = [];
    if (this.edgesMesh) {
      this.group.remove(this.edgesMesh);
      this.edgesMesh.geometry.dispose();
      this.edgesMesh = null;
    }
    for (const el of this.labels.values()) el.remove();
    this.labels.clear();
    this.nodes = [];
    this.teams = [];
    this.hovered = null;
    this.selected = null;
  }
}
