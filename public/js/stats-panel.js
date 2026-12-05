// Stats: usage rollups over everything Orrerium logs, from GET /api/stats.
// Tiles always render (zeros are honest); the chart is skipped only when
// nothing at all has been logged, so a fresh install gets one clear line
// instead of a degenerate all-zero plot.
import { escapeHtml } from './md.js';
import { fmtDur, fmtTokens, tokenTitle } from './fmt.js';

const CHART_W = 820;
const PLOT_H = 110;
const PAD_X = 8;

export function createStatsPanel() {
  const head = document.getElementById('stats-head');
  const tiles = document.getElementById('stats-tiles');
  const daysEl = document.getElementById('stats-days');
  const toolsEl = document.getElementById('stats-tools');
  const tokensEl = document.getElementById('stats-tokens');
  let refreshTimer = null;

  async function refresh() {
    const res = await fetch('/api/stats');
    if (!res.ok) return;
    render(await res.json());
  }

  // every hook event fires an agents SSE broadcast, and each refresh re-reads
  // a fortnight of logs server-side - debounce, and only while visible
  function poke() {
    if (document.body.dataset.panel !== 'stats') return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refresh, 1000);
  }

  function render(stats) {
    head.innerHTML = `<h1>STATS</h1>
      <div class="board-sub">last ${stats.days.length} days of agent activity${stats.demo ? ' · demo data' : ''}</div>`;
    const t = stats.totals;
    tiles.innerHTML = [
      tile(t.sessions, 'sessions'),
      tile(t.toolCalls, 'tool calls'),
      tile(t.errors, 'tool errors'),
      tile(t.subagentSpawns, 'subagents'),
      tile(t.activeMs ? fmtDur(t.activeMs) : '0s', 'active time'),
    ].join('');
    const empty = t.toolCalls === 0 && t.sessions === 0;
    daysEl.innerHTML = empty
      ? '<p class="agents-empty">Stats build up from the Agents-board hooks — nothing logged yet.</p>'
      : chart(stats.days, {
        value: (d) => d.toolCalls,
        overlay: (d) => d.errors,
        legend: ['tool calls', 'errors'],
        aria: 'Tool calls and errors per day',
        title: (d) => `${d.date}: ${d.toolCalls} tool calls, ${d.errors} errors`,
      });
    tokensEl.innerHTML = tokenSection(stats);
    toolsEl.innerHTML = `<div class="stats-h">TOP TOOLS</div>${toolRows(stats.topTools)}`;
  }

  return { refresh, onAgents: poke };
}

const tile = (value, label) =>
  `<div class="stat-tile"><div class="stat-num">${escapeHtml(String(value))}</div><div class="stat-label">${label}</div></div>`;

// rounded top, flat bottom: the data end gets the radius, the baseline stays anchored
function barPath(x, w, h) {
  const r = Math.min(2, h);
  const top = PLOT_H - h;
  return `M${x},${PLOT_H} V${top + r} Q${x},${top} ${x + r},${top} H${x + w - r} Q${x + w},${top} ${x + w},${top + r} V${PLOT_H} Z`;
}

// Tokens over the same fortnight. The chart plots what the model actually
// processed anew - input, cache writes and output; cache reads are an order of
// magnitude larger and would flatten everything else, so they stay in the
// tiles and the tooltip. No cost: prices change, and nothing here goes online
// to fetch them.
const newTokens = (t) => (t?.input ?? 0) + (t?.cacheWrite ?? 0) + (t?.output ?? 0);

function tokenSection(stats) {
  const t = stats.totals.tokens;
  if (!t) return ''; // an older server
  const any = newTokens(t) + (t.cacheRead ?? 0) > 0;
  return `<div class="stats-h">TOKENS</div>
    <div class="stats-tiles">
      ${tokenTile(t.input, 'input')}
      ${tokenTile(t.cacheWrite, 'cache write')}
      ${tokenTile(t.cacheRead, 'cache read')}
      ${tokenTile(t.output, 'output')}
    </div>
    <div class="stats-chart">${any
    ? chart(stats.days, {
      value: (d) => newTokens(d.tokens),
      legend: ['input + cache write + output'],
      aria: 'Tokens per day, cache reads excluded',
      fmt: fmtTokens,
      title: (d) => `${d.date}: ${tokenTitle(d.tokens)}`,
    })
    : '<p class="agents-empty">No token counts yet — they are read from Claude Code transcripts as sessions report, or sent by a generic-shape client.</p>'}</div>`;
}

const tokenTile = (value, label) =>
  `<div class="stat-tile" title="${(value ?? 0).toLocaleString('en-US')} tokens"><div class="stat-num">${fmtTokens(value)}</div><div class="stat-label">${label}</div></div>`;

function chart(days, { value, overlay = null, legend, aria, title, fmt = String }) {
  const max = Math.max(1, ...days.map(value));
  const slot = (CHART_W - PAD_X * 2) / days.length;
  const barW = Math.min(26, Math.max(6, slot - 8));
  const h = (v) => (v / max) * (PLOT_H - 16); // headroom for the max label
  const groups = days.map((d, i) => {
    const cx = PAD_X + slot * i + slot / 2;
    const today = i === days.length - 1;
    return `<g class="stats-day">
      ${value(d) > 0 ? `<path class="stat-bar" d="${barPath(cx - barW / 2, barW, h(value(d)))}"/>` : ''}
      ${overlay && overlay(d) > 0 ? `<path class="stat-bar-err" d="${barPath(cx - 4, 8, h(overlay(d)))}"/>` : ''}
      <text class="stats-tick${today ? ' today' : ''}" x="${cx}" y="${PLOT_H + 14}" text-anchor="middle">${d.date.slice(5)}</text>
      <title>${escapeHtml(title(d))}</title>
    </g>`;
  });
  return `<div class="stats-legend">
      <span><span class="stats-dot" style="background: var(--stat-bar)"></span>${legend[0]}</span>
      ${legend[1] ? `<span><span class="stats-dot" style="background: var(--c-lesson)"></span>${legend[1]}</span>` : ''}
    </div>
    <svg viewBox="0 0 ${CHART_W} ${PLOT_H + 22}" role="img" aria-label="${aria}">
      <text class="stats-max" x="${PAD_X}" y="10">${fmt(max)}</text>
      <line class="stats-axis" x1="0" y1="${PLOT_H}" x2="${CHART_W}" y2="${PLOT_H}"/>
      ${groups.join('')}
    </svg>`;
}

function toolRows(topTools) {
  if (topTools.length === 0) return '<p class="agents-empty">No tool calls logged yet.</p>';
  const max = topTools[0].count;
  return topTools.map(({ tool, count }) => `<div class="tool-row">
      <span class="tool-name" title="${escapeHtml(tool)}">${escapeHtml(tool)}</span>
      <div class="tool-track"><div class="tool-bar" style="width: ${Math.max(2, (count / max) * 100)}%"></div></div>
      <span class="tool-count">${count}</span>
    </div>`).join('');
}
