/**
 * config.js — runtime configuration + discovery.
 *
 * Ports come from env with sane defaults; the vault is discovered by walking
 * upward from the working directory looking for the second-brain signature
 * (Home.md + log.md), mirroring the session-logger plugin's logic so the
 * server and plugin always agree on where sessions live.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Bind addresses. Localhost stays primary (the reporter plugin posts to
// 127.0.0.1). BRAIN_EXTRA_HOSTS adds more binds (comma-separated) — the
// launcher sets it to the laptop's Tailscale IP so BEAM on the phone can
// reach the brain. Never 0.0.0.0 (tailnet-only by policy).
export const HOST = process.env.BRAIN_HOST || '127.0.0.1';
export const EXTRA_HOSTS = (process.env.BRAIN_EXTRA_HOSTS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
export const BRAIN_PORT = Number(process.env.BRAIN_PORT || 3030);
export const SIMULATE = process.argv.includes('--simulate');
export const SERVE_WEB = process.argv.includes('--serve-web');

export function configDir() {
  return (
    process.env.OPENCODE_CONFIG_DIR ||
    path.join(os.homedir(), '.config', 'opencode')
  );
}

/** A vault has the second-brain signature AND a sessions/ directory —
 *  project brains (Home.md + log.md only) don't qualify. */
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

/** Walk upward from `start` to find a vault root; null when none. */
export function findVault(start) {
  let dir = start;
  if (!dir) return null;
  while (true) {
    if (looksLikeVault(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** Machine-local overrides live in data/local.json (gitignored). */
function readLocalConfig() {
  try {
    const file = path.resolve(import.meta.dirname, '../../data/local.json');
    // Strip a UTF-8 BOM if present (Windows editors love adding one).
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(text) || {};
  } catch {
    return {};
  }
}

function localVault() {
  const json = readLocalConfig();
  return typeof json.vault === 'string' && json.vault ? json.vault : null;
}

/**
 * Extra roots to scan for project-level agents (<root>/<project>/.opencode/agents/).
 * Resolution order:
 *   1. BRAIN_AGENT_ROOTS env var (comma/semicolon-separated — testable)
 *   2. data/local.json  { "agentRoots": ["…"] }   (gitignored, machine-local)
 * Empty by default — global agents work with zero configuration.
 */
export function agentRoots() {
  const env = process.env.BRAIN_AGENT_ROOTS;
  if (env) {
    return env
      .split(/[,;]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const json = readLocalConfig();
  if (!Array.isArray(json.agentRoots)) return [];
  return json.agentRoots.filter((r) => typeof r === 'string' && r.trim()).map((r) => r.trim());
}

/**
 * Vault resolution order:
 *   1. BRAIN_VAULT env var
 *   2. data/local.json  { "vault": "…" }   (gitignored, machine-local)
 *   3. upward walk from the working directory
 * Result may be null — the server runs fine without a vault (live events +
 * simulator only); vault-backed features (history, transcripts) just stay off.
 */
export function resolveVault() {
  if (process.env.BRAIN_VAULT) return process.env.BRAIN_VAULT;
  return localVault() || findVault(process.cwd());
}

export const VAULT = resolveVault();
export const SESSIONS_DIR = VAULT ? path.join(VAULT, 'sessions') : null;
export const INDEX_FILE = SESSIONS_DIR ? path.join(SESSIONS_DIR, 'index.md') : null;

/** Files sent to the browser as-is. Small map — enough for our own dist. */
export const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};
