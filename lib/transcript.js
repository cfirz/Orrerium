// Token usage, read from Claude Code's own session transcripts. Hook payloads
// carry no token counts, but each names the session's transcript file
// (`transcript_path`), and every assistant line in that JSONL holds the API's
// `usage` block. This reads only the bytes appended since the last look and
// keeps four numbers - nothing else from the transcript is copied anywhere.
//
// Subagents write their own files beside the session's
// (<session>/subagents/agent-*.jsonl); their usage is the parent's, so they are
// read too. State is per session id: one byte offset per file, so the caller can
// log the offsets with the event and hand them back after a restart (restore).
import { closeSync, fstatSync, openSync, readSync, readdirSync } from 'node:fs';
import path from 'node:path';

export const ZERO_TOKENS = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
export const TOKEN_KEYS = Object.keys(ZERO_TOKENS);

const CHUNK = 1 << 20;
const NEWLINE = 0x0a;
// one API message is written as several lines (one per content block), each
// repeating the message's usage: count a message once. Its lines sit close
// together, so a bounded memory of recent ids is enough.
const SEEN_MAX = 500;

const count = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

// usage block (the API's field names) -> the four counters, or null
export function usageOf(line) {
  // cheap reject before parsing: most lines are tool results, some of them huge
  if (!line.includes('"usage"')) return null;
  let o;
  try {
    o = JSON.parse(line);
  } catch {
    return null; // a torn line - the bytes after it are still good
  }
  const msg = o?.message;
  const u = msg?.usage;
  // `<synthetic>` marks messages Claude Code made up locally (no API call)
  if (o?.type !== 'assistant' || !u || typeof u !== 'object' || msg.model === '<synthetic>') return null;
  return {
    id: typeof msg.id === 'string' ? msg.id : (typeof o.uuid === 'string' ? o.uuid : null),
    tokens: {
      input: count(u.input_tokens),
      output: count(u.output_tokens),
      cacheRead: count(u.cache_read_input_tokens),
      cacheWrite: count(u.cache_creation_input_tokens),
    },
  };
}

// Reads `file` from byte `offset` to its last complete line. -> { offset, tokens }
// where tokens is what those lines added (all zero when nothing new). `seen`
// maps message id -> the usage already counted for it; a later line of the same
// message adds only what grew. Never throws: a missing file reads as nothing.
export function readUsage(file, offset = 0, seen = new Map()) {
  const tokens = { ...ZERO_TOKENS };
  let fd;
  try {
    fd = openSync(file, 'r');
  } catch {
    return { offset, tokens };
  }
  try {
    const { size } = fstatSync(fd);
    if (size < offset) offset = 0; // truncated or replaced - start over
    let pos = offset;
    let done = offset; // end of the last complete line
    let carry = null; // a line split across chunks
    const buf = Buffer.allocUnsafe(CHUNK);
    while (pos < size) {
      const n = readSync(fd, buf, 0, Math.min(CHUNK, size - pos), pos);
      if (n <= 0) break;
      let start = 0;
      for (let i = buf.indexOf(NEWLINE); i !== -1 && i < n; i = buf.indexOf(NEWLINE, start)) {
        const piece = buf.subarray(start, i);
        const line = (carry ? Buffer.concat([carry, piece]) : piece).toString('utf8');
        carry = null;
        start = i + 1;
        done = pos + start;
        const hit = usageOf(line);
        if (hit) addUsage(tokens, hit, seen);
      }
      if (start < n) {
        const rest = Buffer.from(buf.subarray(start, n)); // copy: buf is reused
        carry = carry ? Buffer.concat([carry, rest]) : rest;
      }
      pos += n;
    }
    return { offset: done, tokens };
  } catch {
    return { offset, tokens: { ...ZERO_TOKENS } };
  } finally {
    closeSync(fd);
  }
}

function addUsage(total, { id, tokens }, seen) {
  const prior = (id && seen.get(id)) || ZERO_TOKENS;
  const next = {};
  for (const k of TOKEN_KEYS) {
    next[k] = Math.max(prior[k], tokens[k]);
    total[k] += next[k] - prior[k];
  }
  if (!id) return;
  seen.delete(id); // re-insert: Map order is the eviction order
  seen.set(id, next);
  if (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value);
}

export const hasTokens = (t) => !!t && TOKEN_KEYS.some((k) => t[k] > 0);

// a hook that fires inside a subagent may name the subagent's own file; the
// session's transcript is the .jsonl beside the directory that holds it
function sessionFile(p) {
  const dir = path.dirname(p);
  return path.basename(dir) === 'subagents' ? `${path.dirname(dir)}.jsonl` : p;
}

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * The stateful reader the agent tracker calls on each Claude Code hook event.
 * `roots` are the only directories a transcript may live under: the path
 * arrives in a POST body, so it is never trusted to point just anywhere.
 */
export function createTranscriptReader({ roots = [] } = {}) {
  const allowed = roots.filter(Boolean).map((r) => path.resolve(r));
  const sessions = new Map(); // sessionId -> { offsets: { name -> bytes }, seen: Map }

  const state = (sessionId) => {
    let s = sessions.get(sessionId);
    if (!s) sessions.set(sessionId, s = { offsets: {}, seen: new Map() });
    return s;
  };

  return {
    // -> null when there is nothing to report, else { tokens, tx } where tx is
    // the offsets that moved ('' is the session's own file, the rest subagents)
    read(sessionId, transcriptPath) {
      if (typeof transcriptPath !== 'string' || !path.isAbsolute(transcriptPath)) return null;
      const main = sessionFile(path.resolve(transcriptPath));
      if (!main.toLowerCase().endsWith('.jsonl') || !allowed.some((r) => inside(r, main))) return null;

      const s = state(sessionId);
      const files = [['', main]];
      const subDir = path.join(main.slice(0, -'.jsonl'.length), 'subagents');
      try {
        for (const name of readdirSync(subDir)) {
          if (name.endsWith('.jsonl')) files.push([name.slice(0, -'.jsonl'.length), path.join(subDir, name)]);
        }
      } catch {
        // no subagents yet
      }

      const tokens = { ...ZERO_TOKENS };
      const tx = {};
      for (const [name, file] of files) {
        const from = s.offsets[name] ?? 0;
        const got = readUsage(file, from, s.seen);
        if (got.offset === from) continue;
        s.offsets[name] = tx[name] = got.offset;
        for (const k of TOKEN_KEYS) tokens[k] += got.tokens[k];
      }
      if (Object.keys(tx).length === 0) return null;
      return { tokens: hasTokens(tokens) ? tokens : null, tx };
    },
    // offsets logged with an earlier event: what a restart resumes from, so
    // the transcript is not counted a second time
    restore(sessionId, tx) {
      if (!tx || typeof tx !== 'object') return;
      const s = state(sessionId);
      for (const [name, off] of Object.entries(tx)) {
        if (Number.isFinite(off) && off >= 0) s.offsets[name] = off;
      }
    },
    forget(sessionId) {
      sessions.delete(sessionId);
    },
  };
}
