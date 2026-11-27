/**
 * SessionLogger — automatic, low-judgment capture layer for the second brain.
 *
 * When an opencode session goes idle (finished a response), this plugin:
 *   1. Fetches the session + full message transcript via the SDK client.
 *   2. Appends any NEW messages (count-based dedup) to an append-only
 *      transcript at <vault>/sessions/<date>-<title>.md — a descriptive,
 *      human-readable filename (never overwrites, so compactions and edits
 *      can't destroy history).
 *   3. Appends one factual line to <vault>/sessions/index.md
 *      (date, title, files touched, topic tag).
 *
 * App-proof trigger strategy (opencode 2.x / V2 plugin API):
 *   capture is driven primarily by `session.idle` (data.sessionID), with
 *   `session.status` (idle) and `session.execution.failed/interrupted` for
 *   error endings, plus a debounced fallback on activity events
 *   (session.step.ended / session.execution.succeeded) so a session is never
 *   lost even if no idle event ever fires. Captures only append *complete*
 *   messages: an assistant message still streaming (finish == null) is
 *   deferred until it finishes, so the append-only transcript never records
 *   partial text.
 *
 * V2 message fetch: the plugin context exposes `session.context` (projected
 * active context, post-compaction window) and, probed defensively, the full
 * client's `message.list` (durable transcript, paginated). Flat V2 message
 * records are converted to the V1 { info, parts } wrapper inside makeV2Client,
 * so rendering/dedup/payload code below is shape-agnostic.
 *
 * It does NOT synthesize anything. Synthesis/judgment stays in the `compile`
 * skill, which reads the index and offers to distill captured sessions.
 *
 * Fails safe: if the event shape, client methods, or vault path differ from
 * expectations, it logs to the app and does nothing to the vault.
 *
 * Dedup state lives in state.json next to this plugin, scoped per vault:
 *   { "<vaultPath>": { "<sessionId>": { "lastCount": n, "logged": bool } } }
 */

import path from 'path';
import fs from 'fs';
import { execSync } from 'child_process';

// Config dir: prefer the env opencode sets, else the per-OS default.
const CONFIG_DIR =
  process.env.OPENCODE_CONFIG_DIR ||
  (process.platform === 'win32'
    ? path.join(process.env.USERPROFILE || 'C:\\Users\\danhe', '.config', 'opencode')
    : path.join(process.env.HOME || '', '.config', 'opencode'));
const STATE_FILE = path.join(CONFIG_DIR, 'plugins', 'session-logger', 'state.json');
const STATE_DIR = path.dirname(STATE_FILE);

// Default vault path, used when the working directory isn't inside a vault.
const DEFAULT_VAULT = 'D:/documents/personal/main_vault';

// Activity triggers wait this long after the last event before capturing.
const ACTIVITY_DEBOUNCE_MS = 20_000;

// BEAM live sessions (v0.3): every opencode session gets a CHILD channel
// under the parent #Sessions, containing a live-updating status card
// ("⚙️ working · 12 msgs") plus, on first index write, a digest message.
// Children auto-archive after 2h without activity (swept lazily on every
// capture). Fails silent: missing token file / relay down never breaks
// capture. Edits are throttled to >=45s per session.
const BEAM_RELAY = process.env.BEAM_RELAY || 'http://100.71.157.83:8420';
const BEAM_TOKEN_FILE =
  process.env.BEAM_TOKEN_FILE || 'D:/projects/42-beam/.project-meta/beam-token.txt';
const BEAM_PARENT_CHANNEL = 'Sessions';   // parent group for session children
const BEAM_EDIT_THROTTLE_MS = 45_000;
const BEAM_STALE_MS = 2 * 60 * 60_000;    // auto-archive after 2h idle
let beamTokenCache; // undefined = not read yet, null = unavailable

// Session threshold for batch compile and archive
const SESSION_THRESHOLD = 20;
const SESSIONS_PER_BATCH = 20;

// Payload auto-trim (NVIDIA NIM 25 MiB request-cap guard): when a session's
// stored parts near NVIDIA's 26,214,400-byte cap, every message fails —
// including the auto-compaction that would shrink it. After each idle, if the
// payload exceeds the threshold, delegate to scripts/trim-session.py (images
// -> 1x1 PNG, giant outputs -> head+tail, row backups kept, recent messages
// protected). The context window stays at the model's advertised size; bytes
// are bounded instead.
const AUTO_TRIM_THRESHOLD_BYTES = 18 * 1024 * 1024; // ~7 MB margin under the cap
const AUTO_TRIM_PROTECT_MESSAGES = 20;              // never trim the last N messages
const AUTO_TRIM_SCRIPT = path.join(CONFIG_DIR, 'scripts', 'trim-session.py');

// Activity-driven captures (debounced message.updated / message.part.updated
// events) re-fetch the ENTIRE transcript through the SDK. On big sessions
// that is the single most expensive thing this plugin does, so activity
// refetches are throttled; idle/status/error triggers — the ones that
// guarantee capture completeness — always pass through.
const MIN_ACTIVITY_REFETCH_MS = 60_000;
// Do not re-run trim-session.py for the same session within this window.
const TRIM_COOLDOWN_MS = 10 * 60_000;

/* ------------------------------------------------------------------ */
/* State                                                                */
/* ------------------------------------------------------------------ */

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    }
  } catch (err) {
    console.error('[session-logger] state load failed:', err.message);
  }
  return {};
}

function saveState(state) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    console.error('[session-logger] state save failed:', err.message);
  }
}



/* ------------------------------------------------------------------ */
/* Vault discovery                                                      */
/* ------------------------------------------------------------------ */

// A vault root looks like the second brain: Home.md + log.md at the top.
function looksLikeVault(dir) {
  try {
    return fs.existsSync(path.join(dir, 'Home.md')) && fs.existsSync(path.join(dir, 'log.md'));
  } catch {
    return false;
  }
}

function findVault(directory) {
  let dir = directory;
  if (!dir) return DEFAULT_VAULT;
  while (true) {
    if (looksLikeVault(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return DEFAULT_VAULT;
}

/* ------------------------------------------------------------------ */
/* Rendering                                                            */
/* ------------------------------------------------------------------ */

function safeTitle(title) {
  if (!title || typeof title !== 'string') return 'Untitled session';
  const trimmed = title.trim();
  return trimmed || 'Untitled session';
}

function stripFrontmatter(md) {
  if (!md) return '';
  return md.replace(/^---\n[\s\S]*?\n---\n?/, '');
}

function renderPart(part, index) {
  if (!part || typeof part !== 'object') return '';
  switch (part.type) {
    case 'text':
      if (part.text == null) return '';
      return stripFrontmatter(String(part.text)).trim();
    case 'tool':
      return '';
    case 'tool-invocation': {
      if (part.toolInvocation?.state === 'result') {
        const input = part.toolInvocation.input || {};
        const args = input.argString != null ? String(input.argString) : input;
        let argsText;
        try {
          argsText = truncate(
            typeof args === 'string' ? args : JSON.stringify(args, null, 2),
            2000
          );
        } catch {
          argsText = truncate(String(args), 2000);
        }
        const result = part.toolInvocation.result;
        let resultText;
        try {
          resultText = truncate(
            typeof result === 'string' ? result : JSON.stringify(result, null, 2),
            4000
          );
        } catch {
          resultText = truncate(String(result), 4000);
        }
        const toolName = part.toolInvocation.toolName || 'tool';
        return [
          `> **${toolName}**(${safeTitle(input.title)})`,
          '```json',
          argsText,
          '```',
          '<details><summary>result</summary>',
          '```json',
          resultText,
          '```',
          '</details>',
        ].join('\n');
      }
      return '';
    }
    case 'reasoning':
      // Internal deliberation is ~85% of transcript size and adds no durable
      // knowledge — compile synthesizes from text + tool calls, so drop it.
      return '';
    case 'file': {
      const lines = part.file?.content?.split('\n') || [];
      const snippet = lines.slice(0, 200).join('\n');
      return `> **file:** ${part.file?.path || ''}\n\n\`\`\`\n${snippet}\`\`\``;
    }
    case 'snapshot': {
      const files = (part.snapshot?.fileStates || []).map((f) => f?.path).filter(Boolean);
      return files.length ? `> **snapshot files:** ${files.join(', ')}` : '';
    }
    case 'step-start':
      return `> _step start (${safeTitle(part.stepStart?.messageId || '')})_`;
    case 'reasoning-summary':
      return '';
    default:
      return '';
  }
}

function renderMessage(msg, index) {
  const { info, parts } = msg;
  const role = info?.role || 'unknown';
  const ts = new Date(info?.time?.start || Date.now()).toISOString().slice(0, 19).replace('T', ' ');
  const header = `### [${index}] ${role} — ${ts}`;
  const body = (parts || [])
    .map((p, i) => renderPart(p, i))
    .filter((s) => s && s.length > 0)
    .join('\n\n');
  return `\n\n${header}\n\n${body}`;
}

// Extract file paths from tool invocations (bash `workdir` + command, edits, etc.)
function extractFiles(messages) {
  const files = new Set();
  for (const msg of messages) {
    for (const part of msg.parts || []) {
      if (part.type === 'tool-invocation') {
        const input = part.toolInvocation?.input || {};
        if (typeof input.filePath === 'string') files.add(input.filePath);
        if (typeof input.path === 'string') files.add(input.path);
        if (typeof input.directory === 'string') files.add(input.directory);
        const argString = input.argString;
        if (typeof argString === 'string') {
          const matches = argString.matchAll(/(?:filePath|file|path|workdir)[:=\s]+["']?([^"'\s]+\.\w{1,5})["']?/g);
          for (const m of matches) files.add(m[1]);
        }
      } else if (part.type === 'file' && part.file?.path) {
        files.add(part.file.path);
      }
    }
  }
  return [...files].slice(0, 20);
}

// Cheap topic tag from the title; the compile step does real synthesis.
function topicTag(title) {
  const words = (title || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !['and', 'the', 'for', 'with', 'from'].includes(w));
  return words.slice(0, 3).join('-') || 'general';
}

// Auto-titled sessions come back as "New session" / "New session <timestamp>" —
// a useless name. Fall back to the first real user message for something descriptive.
function meaningfulTitle(title, messages) {
  const t = (title || '').trim();
  const isDefault = !t || /^new\s+session/i.test(t);
  if (!isDefault) return t;
  for (const m of messages) {
    if (m?.info?.role !== 'user') continue;
    const text = (m.parts || [])
      .filter((p) => p?.type === 'text' && p.text)
      .map((p) => p.text)
      .join(' ')
      .trim();
    if (text) return text.slice(0, 80);
  }
  return t;
}

function dateKey() {
  return new Date().toISOString().slice(0, 10);
}

function slugifySessionId(id) {
  return (id || 'session').replace(/[^a-zA-Z0-9_-]/g, '');
}

// Cut long strings (tool args/results) so transcripts stay lean.
function truncate(s, maxChars) {
  if (typeof s !== 'string' || s.length <= maxChars) return s;
  return s.slice(0, maxChars) + `\n… [truncated ${s.length - maxChars} chars]`;
}

// Payload metering for the NVIDIA-cap guard. JSON.stringify is paid only for
// the parts of NEWLY captured messages (and once as a baseline when state is
// missing); the running total lives in state.json as `bytes`, so a capture
// never re-serializes the whole session again.
function partsBytes(messages) {
  let sum = 0;
  for (const m of messages) {
    for (const p of m?.parts || []) {
      try {
        sum += JSON.stringify(p).length;
      } catch {
        sum += 1024;
      }
    }
  }
  return sum;
}

// "Second brain vault move" -> "second-brain-vault-move"
function slugifyTitle(title) {
  return (title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
}

// Avoid clobbering an existing transcript of a same-named session.
function uniqueName(vault, base) {
  const dir = path.join(vault, 'sessions');
  let name = `${base}.md`;
  let counter = 1;
  // Find existing files with pattern base-###.md
  const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const existingNumbers = files
    .filter(f => f.startsWith(`${base}-`) && f.endsWith('.md'))
    .map(f => {
      const match = f.match(`${base}-(\\d+)\\.md`);
      return match ? parseInt(match[1], 10) : null;
    })
    .filter(n => n !== null && !isNaN(n));
  
  let nextNum = 1;
  if (existingNumbers.length > 0) {
    nextNum = Math.max(...existingNumbers) + 1;
  }
  
  return `${base}-${String(nextNum).padStart(3, '0')}.md`;
}

// Transcripts are named with session count and topic: "YYYYMMDD-###-project-topic.md"
function descriptiveFileName(title, sessionId, vault) {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, ''); // YYYYMMDD
  const cleanTitle = title || '';
  
  // Extract potential project name from title or use 'unknown'
  const projectMatch = cleanTitle.match(/^([^-]+?)[\s\-:]/i);
  const projectName = projectMatch ? projectMatch[1].toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 20) : 'unknown';
  
  // Create topic from title (first 3 meaningful words)
  const topic = topicTag(title).slice(0, 20);
  
  // Get session count from index
  const indexFile = path.join(vault, 'sessions', 'index.md');
  let sessionCount = 0;
  try {
    if (fs.existsSync(indexFile)) {
      const content = fs.readFileSync(indexFile, 'utf8');
      const match = content.match(/session_count:\s*(\d+)/);
      if (match) {
        sessionCount = parseInt(match[1], 10);
      }
    }
  } catch (e) {
    // Ignore errors, start at 0
  }
  
  const sessionNumber = String(sessionCount + 1).padStart(3, '0');
  
  // Format: YYYYMMDD-###-project-topic.md
  return `${date}-${sessionNumber}-${projectName}-${topic}.md`.replace(/--/g, '-').replace(/-$/g, '');
}

/* ------------------------------------------------------------------ */
/* Logging (visible in the app's own logs)                              */
/* ------------------------------------------------------------------ */

// V2 diagnostic file log. The V2 plugin context has no app.log endpoint and
// console output from the server process is not visible in opencode.log, so
// capture evidence also goes to a small local file (tail-capped at ~400 lines).
const DIAG_LOG = path.join(CONFIG_DIR, 'plugins', 'session-logger', 'log.txt');
function diag(level, message, extra = {}) {
  try {
    let lines = [];
    try {
      lines = fs.readFileSync(DIAG_LOG, 'utf8').split('\n').filter(Boolean);
    } catch {
      // first write
    }
    if (lines.length > 380) lines = lines.slice(-300);
    const extraText = extra && Object.keys(extra).length
      ? ' ' + JSON.stringify(extra).slice(0, 600)
      : '';
    lines.push(`${new Date().toISOString()} ${level} ${message}${extraText}`);
    fs.writeFileSync(DIAG_LOG, lines.join('\n') + '\n', 'utf8');
  } catch {
    // diagnostics must never throw
  }
}

async function appLog(client, level, message, extra = {}) {
  diag(level, message, extra);
  try {
    await client?.app?.log({ body: { service: 'session-logger', level, message, extra } });
  } catch (err) {
    try {
      console.log(`[session-logger] ${level}: ${message}`, extra);
    } catch {
      // last-resort silence; never throw into the plugin runtime
    }
  }
}

// Read (and cache) the laptop-ai token for the BEAM relay. null when absent.
function beamToken() {
  if (beamTokenCache !== undefined) return beamTokenCache;
  try {
    const text = fs.readFileSync(BEAM_TOKEN_FILE, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*laptop-ai\s*=\s*(\S+)\s*$/);
      if (m) {
        beamTokenCache = m[1];
        return beamTokenCache;
      }
    }
  } catch {
    // fall through
  }
  beamTokenCache = null;
  return null;
}

// --- BEAM helpers ------------------------------------------------------------

// One relay call with a hard timeout. Returns parsed JSON or null. Never throws.
async function beamCall(token, method, path, body) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    if (typeof timer.unref === 'function') timer.unref();
    const res = await fetch(`${BEAM_RELAY}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Beam-Token': token },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok && res.status !== 409) return null;
    return await res.json();
  } catch {
    return null; // relay unreachable / aborted — silent by design
  }
}

// Ensure the session's child channel exists under #Sessions + its status card.
async function beamEnsureSession(client, prev, sessionId, title) {
  const token = beamToken();
  if (!token || !prev) return false;
  if (prev.beamChannelId && prev.beamMsgId) return true;

  const shortId = String(sessionId).replace(/[^a-zA-Z0-9]/g, '').slice(0, 6) || 'x';
  const name = `${safeTitle(title).slice(0, 36)} · ${shortId}`;
  const created = await beamCall(token, 'POST', '/channels', {
    name, icon: '⚙️', color: 'magenta', parent: BEAM_PARENT_CHANNEL,
  });
  if (!created || !created.id) return false;
  prev.beamChannelId = created.id;

  const status = await beamCall(token, 'POST', `/channels/${created.id}/messages`, {
    type: 'text',
    text: `🟢 ${safeTitle(title).slice(0, 70)}\nlive session card — updates as it works`,
    client_uuid: `session-card-${sessionId}`,
  });
  if (status && status.id) prev.beamMsgId = status.id;
  return Boolean(prev.beamMsgId);
}

// Throttled live edit of the status card. Never throws.
async function beamTouchSession(client, prev, messageCount, files) {
  const token = beamToken();
  if (!token || !prev || !prev.beamMsgId) return;
  const now = Date.now();
  if (prev.lastBeamEditAt && now - prev.lastBeamEditAt < BEAM_EDIT_THROTTLE_MS) return;
  prev.lastBeamEditAt = now;
  const fileBits = files.slice(0, 2).map((f) => String(f).split(/[\\/]/).pop()).filter(Boolean).join(', ');
  await beamCall(token, 'PATCH', `/messages/${prev.beamMsgId}`, {
    text: `⚙️ working · ${messageCount} msgs${fileBits ? ` · ${fileBits}` : ''}\nlast update ${new Date().toTimeString().slice(0, 5)}`,
  });
}

// One digest message into the CHILD channel (idempotent via client_uuid).
async function beamPostSessionDigest(client, prev, sessionId, title, messageCount, files) {
  const token = beamToken();
  if (!token || !prev || !prev.beamChannelId) return;
  const fileBits = files
    .slice(0, 3)
    .map((f) => String(f).split(/[\\/]/).pop())
    .filter(Boolean)
    .join(', ');
  await beamCall(token, 'POST', `/channels/${prev.beamChannelId}/messages`, {
    type: 'text',
    text: [
      `🤖 ${safeTitle(title).slice(0, 90)}`,
      `${messageCount} messages${fileBits ? ` · files: ${fileBits}` : ''} · session ${String(sessionId).slice(0, 8)}`,
    ].join('\n'),
    client_uuid: `session-${sessionId}`,
  });
}

// Lazy stale sweep: archive children of sessions idle > 2h (runs on captures).
async function beamSweepStale(scoped) {
  const token = beamToken();
  if (!token) return;
  const now = Date.now();
  for (const [sid, s] of Object.entries(scoped)) {
    if (!s || !s.beamChannelId || s.beamArchived) continue;
    if (!s.lastSeen || now - s.lastSeen < BEAM_STALE_MS) continue;
    s.beamArchived = true;
    if (s.beamMsgId) {
      await beamCall(token, 'PATCH', `/messages/${s.beamMsgId}`, {
        text: `✅ done · ${s.lastCount || 0} msgs`,
      });
    }
    await beamCall(token, 'PATCH', `/channels/${s.beamChannelId}`, { archived: true });
  }
}

// Pull a session id out of an event payload. Different events use different
// names (sessionID / sessionId / id) and sometimes nest it (part.sessionID).
function extractSessionId(props) {
  if (!props || typeof props !== 'object') return undefined;
  for (const key of ['sessionID', 'sessionId', 'session_id', 'id']) {
    if (typeof props[key] === 'string' && props[key]) return props[key];
  }
  for (const key of ['info', 'session', 'status', 'part', 'message']) {
    const nested = props[key];
    if (!nested || typeof nested !== 'object') continue;
    for (const sub of ['sessionID', 'sessionId', 'session_id', 'id']) {
      if (typeof nested[sub] === 'string' && nested[sub]) return nested[sub];
    }
  }
  return undefined;
}

// The session.get response shape differs across SDK versions (the object is
// sometimes nested under `.data` or `.session`). Flatten to a plain object so
// `.title` / `.id` reads work regardless.
function normalizeSession(res) {
  if (!res || typeof res !== 'object') return {};
  const direct = res.data && typeof res.data === 'object' ? res.data : res;
  const nested = direct.session && typeof direct.session === 'object' ? direct.session : direct;
  return nested && typeof nested === 'object' ? nested : {};
}

/* ------------------------------------------------------------------ */
// Archive functions
/* ------------------------------------------------------------------ */

function archiveProcessedSessions(vault, countToKeep) {
  const sessionsDir = path.join(vault, 'sessions');
  const archiveDir = path.join(vault, 'sessions', 'archive');
  
  // Create archive directory if it doesn't exist
  fs.mkdirSync(archiveDir, { recursive: true });
  
  // Read index to get list of session files
  const indexFile = path.join(sessionsDir, 'index.md');
  let indexContent = '';
  try {
    if (fs.existsSync(indexFile)) {
      indexContent = fs.readFileSync(indexFile, 'utf8');
    }
  } catch (e) {
    return; // No index, nothing to archive
  }
  
  // Extract session filenames from index (lines that look like "- Transcript: [[sessions/filename|filename.md]]")
  const sessionLines = indexContent.match(/- Transcript: \[\[sessions\/([^\]]+)\|([^\]]+)\.md\]\]/g) || [];
  const sessionFiles = sessionLines.map(line => {
    const match = line.match(/- Transcript: \[\[sessions\/([^\]]+)\|([^\]]+)\.md\]\]/);
    return match ? match[2] : null;
  }).filter(Boolean);
  
  // Sort by date (assuming filename format YYYYMMDD-###-*.md)
  const datedFiles = sessionFiles
    .filter(f => /^\d{8}-\d{3}-/.test(f))
    .map(f => {
      const datePart = f.substring(0, 8); // YYYYMMDD
      return { file: f, date: parseInt(datePart, 10) };
    })
    .sort((a, b) => b.date - a.date) // Newest first
    .map(item => item.file);
  
  // Determine which files to archive (oldest ones beyond what we want to keep)
  const filesToKeep = Math.min(countToKeep, sessionFiles.length);
  const filesToArchive = datedFiles.slice(filesToKeep);
  
  // Archive each file
  for (const fileName of filesToArchive) {
    const sourcePath = path.join(sessionsDir, fileName);
    const destPath = path.join(archiveDir, fileName);
    
    // Also need to archive any related files? For now just the main transcript
    if (fs.existsSync(sourcePath)) {
      try {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.copyFileSync(sourcePath, destPath);
        fs.unlinkSync(sourcePath); // Remove original
        console.log(`[session-logger] Archived session: ${fileName}`);
      } catch (err) {
        console.error(`[session-logger] Failed to archive ${fileName}:`, err.message);
      }
    }
  }
  
  // Update index to remove archived entries (keep only recent ones)
  // We'll rebuild the index with non-archived sessions
  const recentSessionFiles = datedFiles.slice(0, filesToKeep);
  
  // Rebuild index content
  const headerMatch = indexContent.match(/^(---\n[\s\S]*?---\n)/);
  const header = headerMatch ? headerMatch[1] : '---\nsession_count: 0\nlast_compile: ${new Date().toISOString()}\ntags: [sessions, capture-log]\nstatus: active\n---\n\n';
  
  let newIndex = header;
  
  // For simplicity in this implementation, we'll keep the existing index structure
  // but update the count. A more sophisticated approach would rebuild all entries.
  // The session count will be updated on the next append.
  
  // Update the count in header
  const updatedHeader = header.replace(
    /session_count:\s*\d+/,
    `session_count: ${sessionFiles.length - filesToArchive.length}`
  ).replace(
    /last_compile:\s*[^\n]+/,
    `last_compile: ${new Date().toISOString()}`
  );
  
  // For now, just update the count - a full rebuild would be more complex
  // but is doable if needed
  fs.writeFileSync(indexFile, updatedHeader + indexContent.slice(headerMatch ? headerMatch[0].length : 0), 'utf8');
}

/* ------------------------------------------------------------------ */
// Plugin
/* ------------------------------------------------------------------ */
/* Writing                                                              */
/* ------------------------------------------------------------------ */

function appendTranscript(vault, fileName, messages, startIndex) {
  const file = path.join(vault, 'sessions', fileName);
  const body = messages
    .map((m, i) => renderMessage(m, startIndex + i))
    .join('\n');
  fs.appendFileSync(file, body + '\n', 'utf8');
  return file;
}

function ensureIndexHeader(vault) {
  const indexFile = path.join(vault, 'sessions', 'index.md');
  if (!fs.existsSync(indexFile)) {
    fs.mkdirSync(path.dirname(indexFile), { recursive: true });
    fs.writeFileSync(
      indexFile,
      [
        '---',
        'tags: [sessions, capture-log]',
        'status: active',
        '---',
        '',
        '# Session Log',
        '',
        'Automatic capture log from the `session-logger` opencode plugin. One line per',
        'session, appended when the session goes idle. Raw transcripts live next to this',
        'file as `<session-id>.md`. The `compile` skill reads this index to decide what to distill.',
        '',
      ].join('\n'),
      'utf8'
    );
  }
  return indexFile;
}

function appendIndex(vault, sessionId, title, fileName, messages, files, state) {
  const indexFile = path.join(vault, 'sessions', 'index.md');
  
  // Read current index to get session count
  let sessionCount = 0;
  let indexContent = '';
  try {
    if (fs.existsSync(indexFile)) {
      indexContent = fs.readFileSync(indexFile, 'utf8');
      const match = indexContent.match(/session_count:\s*(\d+)/);
      if (match) {
        sessionCount = parseInt(match[1], 10);
      }
    }
  } catch (e) {
    // If error reading, start fresh
  }
  
  // Increment count
  sessionCount++;
  
  // Update index with frontmatter if not present
  let finalIndex = indexContent;
  if (!indexContent.startsWith('---')) {
    finalIndex = `---\nsession_count: ${sessionCount}\nlast_compile: ${new Date().toISOString()}\ntags: [sessions, capture-log]\nstatus: active\n---\n\n` + indexContent;
  } else {
    // Update existing frontmatter
    finalIndex = indexContent.replace(
      /session_count:\s*\d+/,
      `session_count: ${sessionCount}`
    ).replace(
      /last_compile:\s*[^\n]+/,
      `last_compile: ${new Date().toISOString()}`
    );
  }
  
  // Ensure index file exists with proper format
  fs.mkdirSync(path.dirname(indexFile), { recursive: true });
  fs.writeFileSync(indexFile, finalIndex, 'utf8');
  
    // Append session entry
    const link = path.basename(fileName, '.md');
    const entry = [
      `- ${dateKey()} — ${safeTitle(title)}`,
      `  - Session: \`${sessionId}\``,
      `  - Messages: ${messages.length}`,
      `  - Files: ${files.length ? files.slice(0, 5).join(', ') : '—'}`,
      `  - Tag: \`${topicTag(title)}\``,
      `  - Transcript: [[sessions/${link}|${fileName}]]`,
      '',
    ].join('\n');
    
    fs.appendFileSync(indexFile, entry + '\n', 'utf8');
    
    // Check if we've reached threshold for batch compile and archive
    if (sessionCount >= SESSION_THRESHOLD) {
      // Create a flag file to signal compile skill to run batch
      const flagFile = path.join(vault, 'sessions', '.compile-batch-flag');
      fs.writeFileSync(flagFile, `threshold_reached:${sessionCount}\ntimestamp:${new Date().toISOString()}\n`, 'utf8');
      
      // Archive processed sessions (keep only the most recent SESSIONS_PER_BATCH)
      archiveProcessedSessions(vault, SESSIONS_PER_BATCH);
    }
}

/* ------------------------------------------------------------------ */
/* Plugin                                                               */
/* ------------------------------------------------------------------ */

async function sessionLoggerSetup({ client, directory, $ }) {
  const vault = findVault(directory);
  fs.mkdirSync(path.join(vault, 'sessions'), { recursive: true });
  ensureIndexHeader(vault);

  let state = loadState();

  // State is scoped per vault, so the same session ID in two vaults can't collide.
  if (!state[vault] || typeof state[vault] !== 'object') state[vault] = {};
  const scoped = state[vault];

  const timers = new Map(); // sessionId -> pending debounce timer
  const inflight = new Set(); // sessionIds currently being captured

  function clearTimer(sessionId) {
    const t = timers.get(sessionId);
    if (t) {
      clearTimeout(t);
      timers.delete(sessionId);
    }
  }

  function armActivityCapture(sessionId, source) {
    if (!sessionId) return;
    clearTimer(sessionId);
    const t = setTimeout(async () => {
      timers.delete(sessionId);
      try {
        await handleSessionIdle(sessionId, `debounce:${source}`);
      } catch (err) {
        appLog(client, 'error', 'debounced capture failed', {
          sessionId,
          source,
          error: String(err?.message || err),
        });
      }
    }, ACTIVITY_DEBOUNCE_MS);
    if (typeof t.unref === 'function') t.unref();
    timers.set(sessionId, t);
  }

  // A message is "complete" when it should be included in a snapshot.
  // Assistant messages mid-stream (info.finish == null) are deferred so the
  // append-only transcript never records partial text.
  function isComplete(msg) {
    const info = msg?.info;
    if (!info || typeof info !== 'object') return true;
    if (info.role === 'assistant') return info.finish != null;
    return true;
  }

  async function handleSessionIdle(sessionId, source = 'session.idle') {
    if (!sessionId || typeof sessionId !== 'string') return;
    if (inflight.has(sessionId)) return;
    inflight.add(sessionId);
    try {
      const prev = scoped[sessionId] || { lastCount: 0, logged: false };

      // Throttle activity-driven refetches (each one re-reads the whole
      // session); idle/status/error triggers always pass. After repeated
      // fetch failures, back off hard so a dead session cannot thrash.
      const isIdleSource =
        source === 'session.status' || source === 'session.idle' || source === 'session.error';
      if (
        !isIdleSource &&
        prev.lastFetchAt &&
        Date.now() - prev.lastFetchAt < MIN_ACTIVITY_REFETCH_MS
      ) {
        return;
      }
      if (
        (prev.failCount || 0) >= 3 &&
        prev.lastFetchAt &&
        Date.now() - prev.lastFetchAt < 5 * 60_000
      ) {
        return;
      }

      let session;
      let messages;
      try {
        session = normalizeSession(await client.session.get({ path: { id: sessionId } }));
        const res = await client.session.messages({ path: { id: sessionId } });
        messages = (Array.isArray(res) ? res : res.data || []).filter((m) => m?.info && m?.parts);
      } catch (err) {
        prev.failCount = (prev.failCount || 0) + 1;
        prev.lastFetchAt = Date.now();
        scoped[sessionId] = prev;
        saveState(state);
        appLog(client, 'error', 'fetch failed', {
          sessionId,
          source,
          error: String(err?.message || err),
          failCount: prev.failCount,
        });
        return;
      }
      prev.failCount = 0;
      prev.lastFetchAt = Date.now();

      if (!Array.isArray(messages) || messages.length === 0) return;

      // Complete-tail only: append messages up to the last complete one.
      let lastComplete = -1;
      for (let i = 0; i < messages.length; i++) {
        if (isComplete(messages[i])) lastComplete = i;
      }

      // If the app trimmed/deleted messages, the stored counter can exceed
      // the live list — heal it without re-appending (transcripts are
      // append-only) and force a payload-baseline recompute.
      if (prev.lastCount > messages.length) {
        prev.lastCount = messages.length;
        prev.bytes = null;
      }

      // Title drives the descriptive filename; the name is computed once and
      // stored in state so later captures of this session append to the same file.
      const title = meaningfulTitle(
        session?.title || session?.sessionTitle || session?.name || '',
        messages
      );
      const fileName = prev.fileName || descriptiveFileName(title, sessionId, vault);
      prev.fileName = fileName;

      let appended = 0;
      if (lastComplete + 1 > prev.lastCount) {
        const fresh = messages.slice(prev.lastCount, lastComplete + 1);
        appendTranscript(vault, fileName, fresh, prev.lastCount);
        appended = fresh.length;
        // Running payload total: stringify only the new parts. The baseline
        // is computed once (legacy state or right after a trim rewrote parts).
        if (prev.bytes == null) {
          prev.bytes = partsBytes(messages);
        } else {
          prev.bytes += partsBytes(fresh);
        }
        prev.lastCount = lastComplete + 1;
      } else if (prev.bytes == null) {
        prev.bytes = partsBytes(messages);
      }

      // BEAM live session card: ensure child channel + status, throttled edits,
      // digest on first index write, stale sweep. Fire-and-forget, fail-silent.
      const filesAll = extractFiles(messages);
      try {
        const ensured = await beamEnsureSession(client, prev, sessionId, title);
        if (ensured) await beamTouchSession(client, prev, messages.length, filesAll);
      } catch {}
      beamSweepStale(scoped).catch(() => {});

      // Index line: write once per session (not on every capture).
      if (!prev.logged) {
        appendIndex(vault, sessionId, title, fileName, messages, filesAll, state);
        prev.logged = true;
        beamPostSessionDigest(client, prev, sessionId, title, messages.length, filesAll).catch(() => {});
      }

      prev.lastSeen = Date.now();
      scoped[sessionId] = prev;
      saveState(state);

      appLog(client, 'info', 'captured', {
        sessionId,
        source,
        total: messages.length,
        appended,
        logged: prev.logged,
      });

      // Payload auto-trim guard: if this session's stored parts near NVIDIA's
      // 25 MiB request cap, delegate to trim-session.py before the next turn
      // bricks the session. Uses the running `prev.bytes` total — no full
      // re-serialization here. Fails safe — trim errors never break capture.
      try {
        const payloadBytes = prev.bytes ?? partsBytes(messages);
        const onCooldown =
          prev.lastTrimAt && Date.now() - prev.lastTrimAt < TRIM_COOLDOWN_MS;
        if (payloadBytes >= AUTO_TRIM_THRESHOLD_BYTES && !onCooldown) {
          const proc = await $`python ${AUTO_TRIM_SCRIPT} ${sessionId} --apply --protect ${AUTO_TRIM_PROTECT_MESSAGES}`;
          prev.lastTrimAt = Date.now();
          prev.bytes = null; // trim rewrote stored parts — the baseline is stale
          await appLog(client, 'warn', 'auto-trim ran', {
            sessionId,
            payloadBytes,
            threshold: AUTO_TRIM_THRESHOLD_BYTES,
            output: String(proc?.stdout ?? '').slice(-400),
          });
        }
      } catch (err) {
        await appLog(client, 'error', 'auto-trim failed', {
          sessionId,
          error: String(err?.message || err),
        });
      }
    } finally {
      inflight.delete(sessionId);
    }
  }

  appLog(client, 'info', 'active', { vault });

  return {
    event: async ({ event }) => {
      if (!event || typeof event !== 'object') return;
      const props = event.properties || {};
      switch (event.type) {
        case 'session.status':
          // V2 session.status events carry no payload — try both shapes.
          if (props.status && typeof props.status === 'object' && props.status.type === 'idle') {
            const sid = extractSessionId(props);
            if (sid) {
              clearTimer(sid);
              await handleSessionIdle(sid, 'session.status');
            }
          }
          break;
        case 'session.idle': {
          const sid = extractSessionId(props);
          if (sid) {
            clearTimer(sid);
            await handleSessionIdle(sid, 'session.idle');
          }
          break;
        }
        // V2 has no `session.error` event — failed/interrupted executions are
        // the error endings. Capture immediately: nothing more will arrive.
        case 'session.execution.failed':
        case 'session.execution.interrupted': {
          const sid = extractSessionId(props);
          if (sid) {
            clearTimer(sid);
            await handleSessionIdle(sid, event.type);
          }
          break;
        }
        case 'session.updated':
        case 'message.updated':
        case 'message.part.updated': {
          const sid = extractSessionId(props);
          if (sid) armActivityCapture(sid, event.type);
          break;
        }
        // opencode 2.x streams granular events instead of message.part.*.
        // A finished step or execution means the turn's work is over, so
        // capture then — debounced, and the per-session refetch throttle
        // still applies.
        case 'session.step.ended':
        case 'session.execution.succeeded': {
          const sid = extractSessionId(props);
          if (sid) armActivityCapture(sid, event.type);
          break;
        }
        default:
          break;
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* V2 entrypoint (opencode 2.x)                                        */
/*                                                                     */
/* V2 plugins default-export { id, setup }. The capture logic above is */
/* unchanged — setup() adapts the V2 context to the small surface the  */
/* V1 code used (client + $) and feeds it the V2 event stream.         */
/* ------------------------------------------------------------------ */

/** Map the V2 plugin context onto the V1-ish client calls this file uses. */
function makeV2Client(ctx) {
  const tryAll = async (fns) => {
    let lastErr;
    for (const fn of fns) {
      try {
        const r = await fn();
        if (r !== undefined && r !== null) return r;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error('client method unavailable in V2 context');
  };

  /* V2 messages are FLAT records ({ id, type, text|content, time, finish })
     while the capture logic above expects the V1 wrapper shape
     ({ info: { id, role, time, finish }, parts: [...] }). Convert here so the
     V1 rendering/dedup/byte code stays untouched. */
  const v2ToLoggerMessage = (m) => {
    if (!m || typeof m !== 'object') return null;
    const type = m.type || m.info?.role || 'system';
    const created = m.time?.created ?? m.time?.start;

    if (type === 'user') {
      const parts = [];
      if (typeof m.text === 'string' && m.text) parts.push({ type: 'text', text: m.text });
      for (const f of Array.isArray(m.files) ? m.files : []) {
        const p = f?.path || f?.filename || f?.url;
        if (p) parts.push({ type: 'file', file: { path: p, content: '' } });
      }
      return { info: { id: m.id, role: 'user', time: { start: created } }, parts };
    }

    if (type === 'assistant') {
      const parts = [];
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (!c || typeof c !== 'object') continue;
        if (c.type === 'text' && typeof c.text === 'string') {
          parts.push({ type: 'text', text: c.text });
        } else if (c.type === 'reasoning') {
          // Kept for payload metering; renderPart drops it.
          parts.push({ type: 'reasoning', text: typeof c.text === 'string' ? c.text : '' });
        } else if (c.type === 'tool') {
          const input = c.state?.input && typeof c.state?.input === 'object' ? c.state?.input : {};
          const ok = c.state?.status === 'completed';
          // Result text: join text items of the tool content array.
          let result = '';
          for (const item of Array.isArray(c.state?.content) ? c.state.content : []) {
            if (typeof item?.text === 'string') result += (result ? '\n' : '') + item.text;
          }
          const titleSnippet = String(
            input.command || input.filePath || input.path || input.pattern || '',
          ).slice(0, 60);
          parts.push({
            type: 'tool-invocation',
            toolInvocation: {
              toolName: c.name || 'tool',
              state: ok ? 'result' : 'error',
              input: { ...input, title: titleSnippet || input.title },
              // bash commands are scanned for paths by extractFiles
              argString: typeof input.command === 'string' ? input.command : undefined,
              result,
              error: ok ? undefined : String(c.state?.error || ''),
            },
          });
        }
      }
      return {
        info: {
          id: m.id,
          role: 'assistant',
          finish: m.finish ?? (m.error ? 'error' : undefined),
          time: { start: created, end: m.time?.completed },
          model: m.model ? [m.model.providerID, m.model.id].filter(Boolean).join('/') : undefined,
          cost: m.cost,
        },
        parts,
      };
    }

    // system / synthetic / skill / shell / compaction / idle / switches —
    // count in the dedup timeline, render nothing.
    return { info: { id: m.id, role: type, time: { start: created } }, parts: [] };
  };

  /** Fetch the durable message list through whatever the runtime ctx exposes.
   *  Preference order: message.list (FULL transcript, paginated) →
   *  session.context (projected active context — post-compaction window).
   *  Returns { data: [logger-shaped messages] }. */
  const fetchMessages = async (sessionId) => {
    let res;

    // 1) Full durable list. The V2 plugin Context type doesn't declare a
    //    top-level `message` domain, but the runtime ctx is built from the
    //    full client — probe defensively.
    const messageDomains = [ctx.message, ctx.client?.message, ctx.api?.message].filter(Boolean);
    for (const domain of messageDomains) {
      if (typeof domain?.list !== 'function') continue;
      try {
        res = await tryAll([
          () => domain.list({ sessionID: sessionId }),
          () => domain.list({ path: { sessionID: sessionId } }),
          () => domain.list({ path: { id: sessionId } }),
          () => domain.list({ id: sessionId }),
        ]);
        if (res) break;
      } catch {
        res = null;
      }
    }

    // 2) Projected active context (declared on the plugin ctx; post-compaction
    //    only, but always present).
    if (!res && typeof ctx.session?.context === 'function') {
      res = await tryAll([
        () => ctx.session.context({ sessionID: sessionId }),
        () => ctx.session.context({ path: { sessionID: sessionId } }),
        () => ctx.session.context({ id: sessionId }),
      ]);
    }

    const raw = Array.isArray(res) ? res : res?.data ?? res?.messages ?? [];
    return { data: raw.map(v2ToLoggerMessage).filter(Boolean) };
  };

  return {
    app: {
      log: async (args) => {
        // No app.log endpoint on the V2 context — appLog's diag() file has it.
        try {
          console.log('[session-logger]', args?.body?.message || '');
        } catch {
          /* logging must never throw */
        }
      },
    },
    session: {
      // opencode 2.x: session.get takes { path: { sessionID } } (older shapes
      // tried as fallback) and returns { data } envelopes or plain objects.
      get: async (args) => {
        const id = args?.path?.sessionID || args?.path?.id || args?.id;
        const r = await tryAll([
          () => ctx.session.get({ path: { sessionID: id } }),
          () => ctx.session.get({ sessionID: id }),
          () => ctx.session.get({ path: { id } }),
          () => ctx.session.get({ id }),
        ]);
        return r && typeof r === 'object' && r.data ? r.data : r;
      },
      messages: async (args) => {
        const id = args?.path?.sessionID || args?.path?.id || args?.id;
        return fetchMessages(id);
      },
    },
  };
}

/** Bun-style `$` tagged template on Node, for the auto-trim call. */
function makeShell() {
  return async (strings, ...values) => {
    const cmd = strings.reduce(
      (acc, s, i) => acc + s + (i < values.length ? String(values[i]) : ''),
      '',
    );
    try {
      const stdout = execSync(cmd, { encoding: 'utf8', timeout: 120_000 });
      return { stdout, stderr: '', exitCode: 0 };
    } catch (e) {
      return {
        stdout: String(e?.stdout || ''),
        stderr: String(e?.stderr || ''),
        exitCode: typeof e?.status === 'number' ? e.status : 1,
      };
    }
  };
}

export default {
  id: 'session-logger',
  async setup(ctx) {
    // Process singleton: V2 loads a plugin instance per location (project).
    // Two instances would each subscribe AND each capture on idle — racing
    // appends into the same transcript (duplicate messages). Keep ONE capture
    // engine per server process; later setups only bump the refcount.
    const g = globalThis;
    const life = g.__sessionLogger || (g.__sessionLogger = {
      refs: 0,
      started: false,
      controller: null,
    });

    if (!life.started) {
      life.started = true;
      const directory = ctx?.location?.directory || process.cwd();
      diag('info', 'plugin setup (V2)', { directory, app: ctx?.app?.version });
      const hooks = await sessionLoggerSetup({
        client: makeV2Client(ctx),
        directory,
        $: makeShell(),
      });
      life.controller = new AbortController();
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({ signal: life.controller.signal })) {
            try {
              // Some V2 events carry their payload in `data` (durable shape)
              // rather than `properties` — normalize so the hook body, which
              // reads only `properties`, sees the session id either way.
              const ev = event && !event.properties && event.data
                ? { ...event, properties: event.data }
                : event;
              await hooks.event({ event: ev });
            } catch {
              // capture must never break the session
            }
          }
        } catch {
          // subscription aborted on unload
        }
      })();
    }

    life.refs += 1;
    return () => {
      life.refs = Math.max(0, life.refs - 1);
      if (life.refs === 0) {
        life.controller?.abort();
        life.controller = null;
        life.started = false;
      }
    };
  },
};
