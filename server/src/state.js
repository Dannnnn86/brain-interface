/**
 * state.js — reads the opencode system's own shape for the Architecture Map:
 * providers/models, MCP servers, plugins, skills, agents.
 *
 * Sources:
 *   ~/.config/opencode/opencode.jsonc   (JSONC — comments stripped)
 *   ~/.config/opencode/skills/*\/SKILL.md
 *   ~/.agents/skills/*\/SKILL.md
 *   ~/.config/opencode/node_modules/superpowers/skills/*\/SKILL.md
 *   ~/.config/opencode/agents/<team>/<name>.md   (V2 — nested folders = teams)
 *   ~/.config/opencode/agent/<name>.md           (V1 legacy, top level)
 *   <agentRoot>/<project>/.opencode/agents/...   (project agents, recursive)
 *
 * Cached for 30s; rebuild on demand.
 */
import fs from 'node:fs';
import path from 'node:path';
import { agentRoots, configDir } from './config.js';
import { agentDisplayName, normalizeAgentInfo } from '../../shared/protocol.js';

const CACHE_TTL_MS = 30_000;
let cache = { at: 0, state: null };

/** Strip // and /* comments from JSONC without breaking strings. */
export function stripJsonc(text) {
  let out = '';
  let inString = false;
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inLine) {
      if (ch === '\n') {
        inLine = false;
        out += ch;
      }
      continue;
    }
    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += next ?? '';
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLine = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlock = true;
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

function readJsonc(file) {
  try {
    if (!fs.existsSync(file)) return {};
    return JSON.parse(stripJsonc(fs.readFileSync(file, 'utf8')));
  } catch {
    return {};
  }
}

function listDirs(root) {
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

function collectSkills() {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const roots = [
    path.join(configDir(), 'skills'),
    path.join(home, '.agents', 'skills'),
    path.join(configDir(), 'node_modules', 'superpowers', 'skills'),
    path.join(home, '.opencode', 'skills'),
  ];
  const names = new Set();
  for (const root of roots) {
    for (const dir of listDirs(root)) {
      try {
        if (fs.existsSync(path.join(root, dir, 'SKILL.md'))) names.add(dir);
      } catch {
        /* unreadable dir — skip */
      }
    }
  }
  const all = [...names].sort();
  // Full names list — the Architecture Map renders every skill as a node;
  // `sample` kept as an alias for older clients (only `count` was used there).
  return { count: all.length, names: all, sample: all.slice(0, 40) };
}

/* ------------------------------- agents ------------------------------- */

const BUILTIN_AGENTS = [
  { id: 'build', mode: 'primary', description: 'Default coding agent.' },
  { id: 'plan', mode: 'primary', description: 'Read-only planning agent.' },
  { id: 'general', mode: 'subagent', description: 'General-purpose research and multi-step work.' },
  { id: 'explore', mode: 'subagent', description: 'Fast codebase/web exploration without edits.' },
];

/**
 * Minimal YAML-frontmatter reader for agent markdown: a `key: value` subset
 * with quoted strings, booleans and numbers. Multi-line/nested values are
 * ignored (agent frontmatter is flat by design).
 */
function parseFrontmatter(text) {
  const data = {};
  // Windows editors love adding a BOM — it would break the `---` anchor.
  const match = text.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return data;
  for (const line of match[1].split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (value === 'true') data[key] = true;
    else if (value === 'false') data[key] = false;
    else if (value !== '' && /^-?\d+(\.\d+)?$/.test(value)) data[key] = Number(value);
    else data[key] = value;
  }
  return data;
}

/** Recursively collect *.md files under root (skips VCS/deps dirs). */
function walkMdFiles(root, depth = 0, maxDepth = 4) {
  if (depth > maxDepth) return [];
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.opencode') continue;
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...walkMdFiles(full, depth + 1, maxDepth));
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full);
  }
  return out;
}

/** Model value → 'provider/model' string (accepts string or expanded object). */
function modelToString(model) {
  if (typeof model === 'string' && model.trim()) return model.trim();
  if (model && typeof model === 'object') {
    return [model.providerID, model.model || model.id].filter(Boolean).join('/') || null;
  }
  return null;
}

/** Build one AgentInfo from frontmatter/config fields. Returns null to skip. */
function toAgentInfo(id, fields, source, filePath) {
  if (fields && (fields.disabled === true || fields.hidden === true)) return null;
  const info = normalizeAgentInfo({
    id,
    name: typeof fields?.name === 'string' ? fields.name : agentDisplayName(id),
    description: typeof fields?.description === 'string' ? fields.description : '',
    mode: typeof fields?.mode === 'string' ? fields.mode : 'primary',
    model: modelToString(fields?.model),
    color: typeof fields?.color === 'string' ? fields.color : null,
    steps: Number.isFinite(fields?.steps) ? fields.steps : null,
    source,
    path: filePath,
  });
  return info;
}

/**
 * Discover every visible opencode agent as rich records.
 * Precedence (later wins): builtin < inline config < global files < project.
 * Teams come from the folder prefix: agents/youtube/x.md → team 'youtube'.
 */
function collectAgentDetails() {
  const dir = configDir();
  /** @type {Map<string, any>} id → raw fields (+ __source/__path bookkeeping) */
  const merged = new Map();

  const put = (id, fields, source, filePath) => {
    const info = toAgentInfo(id, fields, source, filePath);
    if (info) merged.set(info.id, info);
    else merged.delete(id);
  };

  // 1) Built-ins (overridable like opencode does).
  for (const b of BUILTIN_AGENTS) put(b.id, b, 'builtin');

  // 2) Inline config: agents = { "<id>": {...} } in opencode.jsonc.
  const cfg = readJsonc(path.join(dir, 'opencode.jsonc'));
  const inline = cfg.agents && typeof cfg.agents === 'object' ? cfg.agents : {};
  for (const [id, fields] of Object.entries(inline)) {
    if (fields && typeof fields === 'object') put(id, fields, 'config');
  }

  // 3) Global markdown: V2 agents/ (recursive — teams) + legacy agent/ (flat).
  const readAgentFields = (file) => {
    try {
      return parseFrontmatter(fs.readFileSync(file, 'utf8'));
    } catch {
      return null; // unreadable file — skip
    }
  };
  for (const file of walkMdFiles(path.join(dir, 'agents'))) {
    const rel = path.relative(path.join(dir, 'agents'), file).replace(/\\/g, '/').replace(/\.md$/, '');
    const fields = readAgentFields(file);
    if (fields) put(rel, fields, 'global', file);
  }
  for (const file of walkMdFiles(path.join(dir, 'agent'), 0, 1)) {
    const fields = readAgentFields(file);
    if (fields) put(path.basename(file, '.md'), fields, 'global', file);
  }

  // 4) Project-level agents under configured roots: <root>/<proj>/.opencode/agents/.
  for (const root of agentRoots()) {
    let projects = [];
    try {
      projects = fs
        .readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory() && e.name !== 'node_modules')
        .map((e) => e.name);
    } catch {
      continue;
    }
    for (const project of projects) {
      const base = path.join(root, project, '.opencode', 'agents');
      for (const file of walkMdFiles(base)) {
        const rel = path.relative(base, file).replace(/\\/g, '/').replace(/\.md$/, '');
        const fields = readAgentFields(file);
        if (fields) put(rel, fields, 'project', file);
      }
    }
  }

  // Sort: teams alphabetical ('builtin' last), primaries first, then name.
  const modeRank = { primary: 0, all: 1, subagent: 2 };
  const details = [...merged.values()].sort((a, b) => {
    const teamA = a.team === 'builtin' ? '\uffff' : a.team;
    const teamB = b.team === 'builtin' ? '\uffff' : b.team;
    if (teamA !== teamB) return teamA.localeCompare(teamB);
    if (modeRank[a.mode] !== modeRank[b.mode]) return modeRank[a.mode] - modeRank[b.mode];
    return a.name.localeCompare(b.name);
  });
  return details;
}

function collectAgents() {
  const details = collectAgentDetails();
  return { names: details.map((a) => a.id), details };
}

/** Build the full SystemState. */
export function buildSystemState() {
  const dir = configDir();
  const cfg = readJsonc(path.join(dir, 'opencode.jsonc'));
  const disabled = new Set(Array.isArray(cfg.disabled_providers) ? cfg.disabled_providers : []);

  // V2 config renamed `provider` → `providers` (2026-11 migration); keep the
  // V1 key as a fallback so older configs still populate the catalog.
  const providers = Object.entries(cfg.providers || cfg.provider || {}).map(([id, def]) => ({
    id,
    name: (def && (def.name || def.npm)) || id,
    models: Object.keys((def && def.models) || {}),
    disabled: disabled.has(id),
  }));

  // V2 config shape: mcp = { servers: { name: def } } (flat `mcp` kept as a
  // fallback for older configs). Plugins moved from `plugin` to `plugins`.
  const mcpConfig = (cfg.mcp && typeof cfg.mcp === 'object' && cfg.mcp.servers) || cfg.mcp || {};
  const mcpServers = Object.entries(mcpConfig).map(([name, def]) => ({
    name,
    type: (def && def.type) || 'local',
    enabled: def?.enabled === true,
  }));

  const pluginList = Array.isArray(cfg.plugins) ? cfg.plugins : Array.isArray(cfg.plugin) ? cfg.plugin : [];
  const plugins = pluginList.map((p) =>
    typeof p === 'string' ? p : Array.isArray(p) ? String(p[0]) : String(p)
  );

  const agents = collectAgents();

  return {
    vault: '', // filled by caller (index.js knows the vault)
    configDir: dir,
    providers,
    mcpServers,
    plugins,
    skills: collectSkills(),
    agents: agents.names,
    agentDetails: agents.details,
    generatedAt: Date.now(),
  };
}

/** Cached accessor. */
export function getSystemState(vault, { force = false } = {}) {
  const now = Date.now();
  if (!force && cache.state && now - cache.at < CACHE_TTL_MS) {
    return { ...cache.state, vault };
  }
  const state = buildSystemState();
  cache = { at: now, state };
  return { ...state, vault };
}
