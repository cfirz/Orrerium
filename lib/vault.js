// Pure vault parser: scan a markdown vault -> notes[] with frontmatter and links.
// No http, no fs.watch - this module is the reusable, agent-facing core.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

// [[slug]], plus the Obsidian forms [[slug|shown text]] and [[slug#heading]]:
// the link target is always the part before any # or |
const WIKILINK_RE = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
// relative .md links like [x](projects/orbit-tracker.md) - used by the vault's root docs
const MDLINK_RE = /\]\((?!https?:\/\/)([^)#\s]+\.md)\)/g;

// folder name -> note type; config.json's folderTypes replaces this map, but
// the values must stay within these five types - the UI's rings, colours and
// boards are keyed on them
export const DEFAULT_FOLDER_TYPES = {
  projects: 'project',
  lessons: 'lesson',
  machine: 'machine',
  ideas: 'idea',
  templates: 'template',
};

export function parseVault(vaultPath, opts = {}) {
  const excludeDirs = new Set(opts.excludeDirs ?? ['.obsidian', '.claude', '.git']);
  const notes = [];
  const warnings = [];
  for (const relPath of listMarkdownFiles(vaultPath, excludeDirs)) {
    try {
      notes.push(parseNote(vaultPath, relPath, opts));
    } catch (err) {
      // a file mid-write may fail to read; the next watch event heals it
      warnings.push(`failed to parse ${relPath}: ${err.message}`);
    }
  }
  return { notes, warnings };
}

function* listMarkdownFiles(root, excludeDirs, rel = '') {
  let entries;
  try {
    entries = readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch (err) {
    // a folder renamed or deleted mid-walk: skip it, the watch event that
    // follows triggers a fresh walk. A missing vault root is a real error.
    if (rel === '') throw err;
    return;
  }
  for (const entry of entries) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!excludeDirs.has(entry.name)) yield* listMarkdownFiles(root, excludeDirs, relPath);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      yield relPath;
    }
  }
}

export function parseNote(vaultPath, relPath, opts = {}) {
  const text = readFileSync(path.join(vaultPath, relPath), 'utf8');
  const { fields, markdown } = parseFrontmatter(text);
  const stem = path.basename(relPath, '.md');
  const folder = relPath.includes('/') ? relPath.split('/')[0] : null;
  const stripped = stripCode(markdown);
  return {
    id: stem,
    path: relPath,
    folder,
    type: typeOf(fields, folder, opts.folderTypes),
    name: str(fields.name) ?? stem,
    description: str(fields.description),
    tags: list(fields.tags),
    updated: str(fields.updated),
    status: str(fields.status),
    dir: str(fields.dir),
    projectLinks: list(fields.projects).flatMap(extractWikilinks),
    bodyLinks: extractWikilinks(stripped),
    // markdown links (root docs) may point at excluded files; they only become
    // edges when the target resolves to a note - never ghosts
    docLinks: extractMarkdownLinks(stripped),
    rawBody: markdown, // kept for mention scans (skill paths live in code spans)
  };
}

// .claude/skills/*/SKILL.md -> routine nodes. A different frontmatter dialect
// (unquoted multi-line description), scanned explicitly - excludeDirs keeps
// these out of the regular note walk.
export function parseSkills(vaultPath) {
  const skillsDir = path.join(vaultPath, '.claude', 'skills');
  const skills = [];
  const warnings = [];
  let entries;
  try {
    entries = readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    return { skills, warnings }; // vault has no skills - fine
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const relPath = `.claude/skills/${entry.name}/SKILL.md`;
    try {
      const text = readFileSync(path.join(vaultPath, relPath), 'utf8');
      const { fields, markdown } = parseFrontmatter(text);
      const stripped = stripCode(markdown);
      skills.push({
        id: str(fields.name) ?? entry.name,
        path: relPath,
        folder: '.claude/skills',
        type: 'routine',
        name: str(fields.name) ?? entry.name,
        description: str(fields.description),
        tags: [],
        updated: null,
        status: null,
        dir: null,
        projectLinks: [],
        bodyLinks: extractWikilinks(stripped),
        docLinks: extractMarkdownLinks(stripped),
        rawBody: markdown,
      });
    } catch (err) {
      warnings.push(`failed to parse ${relPath}: ${err.message}`);
    }
  }
  return { skills, warnings };
}

// --- frontmatter ---------------------------------------------------------
// Hand-rolled (zero dependencies) for the YAML subset vaults actually use: flat
// key: value pairs, single- or double-quoted strings, inline flow lists, the
// block lists Obsidian writes for its properties (`tags:` then `  - item`
// lines), and folded/literal block scalars (`>`, `|`), read as one line. No
// nested maps.

export function parseFrontmatter(text) {
  const lines = text.split(/\r?\n/);
  if (!/^---\s*$/.test(lines[0] ?? '')) return { fields: {}, markdown: text };
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^---\s*$/.test(lines[i])) { end = i; break; }
  }
  if (end === -1) return { fields: {}, markdown: text };
  const fields = {};
  let lastKey = null;
  let listKey = null; // a key with an empty value, or already collecting `- item` lines
  for (let i = 1; i < end; i++) {
    const m = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(lines[i]);
    const item = m ? null : /^\s*-(?:\s+(.*))?$/.exec(lines[i]);
    if (m) {
      const scalar = BLOCK_SCALAR_RE.test(m[2].trim());
      fields[m[1]] = scalar ? '' : parseValue(m[2]);
      lastKey = m[1];
      listKey = !scalar && fields[m[1]] === '' ? m[1] : null;
    } else if (item && listKey) {
      // block list: the form Obsidian's property editor writes
      if (!Array.isArray(fields[listKey])) fields[listKey] = [];
      const v = parseValue(item[1] ?? '');
      if (typeof v === 'string' && v !== '') fields[listKey].push(v);
    } else if (lastKey && /^\s+\S/.test(lines[i]) && typeof fields[lastKey] === 'string') {
      listKey = null; // plain text under the key: a multi-line value, not a list
      // indented continuation of a plain multi-line value (skill manifests use these)
      fields[lastKey] = `${fields[lastKey]} ${lines[i].trim()}`.trim();
    }
  }
  return { fields, markdown: lines.slice(end + 1).join('\n') };
}

// `description: >` / `|`, with optional chomping (+/-) - the text follows on
// indented lines, which the continuation branch joins with spaces
const BLOCK_SCALAR_RE = /^[>|][+-]?$/;

function parseValue(raw) {
  const v = raw.trim();
  if (v === '') return '';
  if (v.startsWith('"')) return parseQuoted(v);
  if (v.startsWith("'")) return parseSingleQuoted(v);
  if (v.startsWith('[')) return parseFlowList(v);
  return stripInlineComment(v).trim();
}

function parseQuoted(v) {
  let out = '';
  for (let i = 1; i < v.length; i++) {
    const c = v[i];
    if (c === '\\' && v[i + 1] === '"') { out += '"'; i++; }
    else if (c === '"') return out;
    else out += c;
  }
  return out; // unterminated - take what we have rather than throw
}

// YAML single quotes: no backslash escapes, '' is a literal quote
function parseSingleQuoted(v) {
  let out = '';
  for (let i = 1; i < v.length; i++) {
    if (v[i] === "'" && v[i + 1] === "'") { out += "'"; i++; }
    else if (v[i] === "'") return out;
    else out += v[i];
  }
  return out; // unterminated - take what we have rather than throw
}

function parseFlowList(v) {
  const close = v.lastIndexOf(']');
  const inner = v.slice(1, close === -1 ? v.length : close);
  const items = [];
  let cur = '';
  let inQuote = null; // the quote character we are inside, if any
  for (const c of inner) {
    if ((c === '"' || c === "'") && (!inQuote || inQuote === c)) { inQuote = inQuote ? null : c; cur += c; }
    else if (c === ',' && !inQuote) { items.push(cur); cur = ''; }
    else cur += c;
  }
  items.push(cur);
  return items
    .map((s) => {
      s = s.trim();
      if (s.length >= 2 && (s[0] === '"' || s[0] === "'") && s.endsWith(s[0])) s = s.slice(1, -1);
      return s;
    })
    .filter((s) => s !== '');
}

// templates carry trailing comments: `type: template   # set to: project`
function stripInlineComment(v) {
  const idx = v.search(/\s#/);
  return idx === -1 ? v : v.slice(0, idx);
}

// --- links ---------------------------------------------------------------

// remove fenced blocks (dataview queries live in them) and inline code
export function stripCode(body) {
  return body.replace(/```[\s\S]*?(```|$)/g, ' ').replace(/`[^`\n]*`/g, ' ');
}

export function extractWikilinks(text) {
  const out = [];
  for (const m of text.matchAll(WIKILINK_RE)) {
    const slug = m[1].trim();
    if (slug) out.push(slug);
  }
  return out;
}

// returns vault-root-normalized target paths ("projects/orbit-tracker.md"); the graph
// builder resolves them by path first, then by basename stem
export function extractMarkdownLinks(text) {
  const out = [];
  for (const m of text.matchAll(MDLINK_RE)) {
    out.push(normalizeLinkPath(m[1].trim()));
  }
  return out;
}

export function normalizeLinkPath(target) {
  return target
    .replaceAll('\\', '/')
    .split('/')
    .filter((seg) => seg !== '' && seg !== '.' && seg !== '..')
    .join('/');
}

// --- helpers -------------------------------------------------------------

function str(v) {
  return typeof v === 'string' && v !== '' ? v : null;
}

function list(v) {
  return Array.isArray(v) ? v : [];
}

function typeOf(fields, folder, folderTypes = DEFAULT_FOLDER_TYPES) {
  const t = str(fields.type);
  if (t) return t;
  return folder ? (folderTypes[folder] ?? 'root') : 'root';
}
