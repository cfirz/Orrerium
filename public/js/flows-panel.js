// Flows: replayable timeline of a session's multi-agent run. Lane 0 is the
// orchestrator (tool ticks, prompt marks); subagent spans stack above it.
// Playback advances via setInterval, never rAF - a hidden pane pauses rAF
// and the scrubber must stay verifiable headlessly.
// The lib pre-segments idle gaps; makeScale collapses each break to BREAK_PX
// so activity stays readable and the scrubber runs in active time, meaning
// replay and scrubbing skip idle stretches instantly.
/* global d3 */
import { escapeHtml } from './md.js';
import { fmtDur, fmtTokens } from './fmt.js';

const LANE_H = 34;
const MARGIN = { top: 26, right: 24, bottom: 26, left: 110 };
const PLAY_TICK_MS = 100;
const PLAY_SECONDS = 8; // a full replay takes ~8s regardless of session length
const BREAK_PX = 28; // collapsed width of one idle gap
const MIN_BAR = 6;
// round durations the axis may tick at, in ms: 1s..30s, 1m..30m, 1h..24h
const TICK_STEPS = [
  1, 2, 5, 10, 15, 30,
  60, 120, 300, 600, 900, 1800,
  3600, 7200, 10800, 21600, 43200, 86400,
].map((s) => s * 1000);

// stable per-type colour without a palette dependency
function typeColor(type) {
  let h = 0;
  for (const c of type) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `hsl(${h} 55% 62%)`;
}

// Tool calls colour by what kind of work they are, not by tool name: a
// session uses dozens of tools but only a handful of kinds, and the kinds are
// what make the orchestrator lane readable at a glance. First match wins; the
// patterns are loose because other sources name their tools differently.
const TOOL_KINDS = [
  { key: 'mcp', color: 'var(--c-command)', test: /^mcp__/ },
  { key: 'web', color: 'var(--c-live)', test: /^web/i },
  { key: 'edit', color: 'var(--c-idea)', test: /^(edit|write|multiedit|notebookedit|replace|patch)/i },
  { key: 'read', color: 'var(--c-machine)', test: /^(read|grep|glob|ls$|list|search|find)/i },
  { key: 'shell', color: 'var(--c-routine)', test: /^(bash|powershell|shell|run_|exec)/i },
  { key: 'other', color: 'var(--text-dim)', test: /^/ },
];
const ERROR_COLOR = 'var(--c-lesson)';

function kindOf(tool) {
  return TOOL_KINDS.find((k) => k.test.test(tool ?? ''));
}

// spans carry `start`, ticks and prompts `ts`
const timeOf = (d) => d.start ?? d.ts;
// identity that survives a live reload, where every datum is a new object
const keyOf = (d) => `${timeOf(d)}:${d.tool ?? d.type ?? 'prompt'}`;

function fmtTook(ms) {
  return ms < 1000 ? '<1s' : fmtDur(ms);
}

// piecewise-linear time -> pixel mapping over the flow's active segments,
// each break collapsed to BREAK_PX. Strictly monotonic, so a span straddling
// a gap still draws with a sane (compressed) width across the break marker.
function makeScale(flow, x0, x1) {
  const { segments, breaks } = flow;
  const activeMs = Math.max(1, flow.activeMs);
  const drawable = Math.max(1, (x1 - x0) - BREAK_PX * breaks.length);
  const pxPerMs = drawable / activeMs;
  const px0 = segments.map((seg, i) => x0 + seg.vStart * pxPerMs + BREAK_PX * i);

  function x(t) {
    const c = Math.min(Math.max(t, flow.start), flow.end);
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (c > seg.end) continue;
      if (c >= seg.start) return px0[i] + (c - seg.start) * pxPerMs;
      // inside the gap before this segment: interpolate across the break
      const gap = breaks[i - 1];
      return px0[i] - BREAK_PX + ((c - gap.at) / gap.skippedMs) * BREAK_PX;
    }
    const last = segments.length - 1;
    return px0[last] + (segments[last].end - segments[last].start) * pxPerMs;
  }

  // scrub fraction <-> timestamp, in active-time space
  function fracToTime(f) {
    const a = Math.min(Math.max(f, 0), 1) * flow.activeMs;
    for (const seg of segments) {
      if (a <= seg.vEnd) return seg.start + Math.max(0, a - seg.vStart);
    }
    return flow.end;
  }

  function timeToFrac(t) {
    const c = Math.min(Math.max(t, flow.start), flow.end);
    for (const seg of segments) {
      if (c > seg.end) continue;
      // gap interiors snap back to the preceding segment's end
      const a = c >= seg.start ? seg.vStart + (c - seg.start) : seg.vStart;
      return Math.min(1, a / activeMs);
    }
    return 1;
  }

  return { x, fracToTime, timeToFrac };
}

export function createFlowsPanel() {
  const head = document.getElementById('flows-head');
  const select = document.getElementById('flows-select');
  const playBtn = document.getElementById('flows-play');
  const scrubEl = document.getElementById('flows-scrub');
  const svgEl = document.getElementById('flows-svg');
  const logEl = document.getElementById('flows-log');
  const legend = document.getElementById('flows-legend');

  let sessions = [];
  let entries = []; // the log's rows: prompts, ticks and spans in time order
  let selectedKey = null;
  let focusKind = null; // legend chip in focus: other tool calls dim
  let current = null; // sessionId
  let flow = null;
  let scale = null; // set by draw(), read by applyScrub()/load()
  let loadSeq = 0; // stale-response guard: only the latest load may land
  let playTimer = null;
  let liveTimer = null;

  select.addEventListener('change', () => load(select.value));
  scrubEl.addEventListener('input', () => { stopPlay(); applyScrub(true); });
  playBtn.addEventListener('click', () => (playTimer ? stopPlay() : startPlay()));
  legend.addEventListener('click', (ev) => {
    const chip = ev.target.closest('[data-kind]');
    if (!chip) return;
    focusKind = focusKind === chip.dataset.kind ? null : chip.dataset.kind;
    drawLegend();
    applyFocus();
  });
  logEl.addEventListener('click', (ev) => {
    const row = ev.target.closest('.flow-log-row');
    if (row) pick(entries[Number(row.dataset.i)], { scroll: false });
  });

  function scrubT() {
    return Number(scrubEl.value) / Number(scrubEl.max);
  }

  function startPlay() {
    if (!flow) return;
    if (scrubT() >= 1) scrubEl.value = 0;
    playBtn.textContent = '⏸';
    playBtn.setAttribute('aria-label', 'Pause');
    const step = Number(scrubEl.max) / ((PLAY_SECONDS * 1000) / PLAY_TICK_MS);
    playTimer = setInterval(() => {
      scrubEl.value = Math.min(Number(scrubEl.max), Number(scrubEl.value) + step);
      applyScrub(true);
      if (scrubT() >= 1) stopPlay();
    }, PLAY_TICK_MS);
  }

  function stopPlay() {
    clearInterval(playTimer);
    playTimer = null;
    playBtn.textContent = '▶';
    playBtn.setAttribute('aria-label', 'Replay');
  }

  async function refresh() {
    const res = await fetch('/api/flows');
    if (!res.ok) return;
    const json = await res.json();
    sessions = json.sessions;
    head.innerHTML = `
      <h1>FLOWS</h1>
      <div class="board-sub">${sessions.length} session${sessions.length === 1 ? '' : 's'} in the last fortnight${json.demo ? ' · demo data' : ''}</div>
      <div class="board-hint">Pick a session. Subagent spans stack above the orchestrator lane; the log below lists every prompt, tool call and subagent in order.</div>`;
    // runs with subagents or errors are the ones worth opening, so they lead
    // the picker and one of them is the default; both groups stay newest-first
    const notable = sessions.filter((s) => s.agentCount > 0 || s.errorCount > 0);
    const routine = sessions.filter((s) => !notable.includes(s));
    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
    const option = (s) => {
      const parts = [escapeHtml(s.project ?? 'unknown'), new Date(s.start).toLocaleString()];
      if (s.agentCount) parts.push(plural(s.agentCount, 'agent'));
      parts.push(plural(s.toolCount, 'tool call'));
      if (s.errorCount) parts.push(plural(s.errorCount, 'error'));
      if (s.tokens?.output) parts.push(`${fmtTokens(s.tokens.output)} tokens out`);
      return `<option value="${escapeHtml(s.sessionId)}">${parts.join(' · ')}</option>`;
    };
    const group = (label, list) => (list.length
      ? `<optgroup label="${label} (${list.length})">${list.map(option).join('')}</optgroup>` : '');
    select.innerHTML = group('Subagents or errors', notable) + group('Plain runs', routine);
    if (sessions.length === 0) {
      svgEl.replaceChildren();
      legend.replaceChildren();
      entries = [];
      logEl.innerHTML = '<p class="agents-empty">Nothing to replay yet - flows draw from the same hook event log as the Agents board.</p>';
      current = null;
      flow = null;
      return;
    }
    if (!current || !sessions.some((s) => s.sessionId === current)) {
      current = (notable[0] ?? sessions[0]).sessionId;
    }
    select.value = current;
    await load(current);
  }

  // preserve: a live reload of the session already on screen - keep playback
  // running and the scrubber where it is (by absolute timestamp: new events
  // change activeMs, so the fraction must be re-derived against new segments)
  async function load(sessionId, { preserve = false } = {}) {
    const seq = ++loadSeq;
    const sameSession = preserve && sessionId === current && flow !== null;
    if (!sameSession) {
      stopPlay();
      clearTimeout(liveTimer);
    }
    current = sessionId;
    // capture the view against the OLD flow/scale before anything async
    const wasAtEnd = scrubT() >= 0.999;
    const tBefore = sameSession && scale ? scale.fracToTime(scrubT()) : null;
    const res = await fetch(`/api/flows/${encodeURIComponent(sessionId)}`);
    if (seq !== loadSeq || !res.ok) return;
    const json = await res.json();
    if (seq !== loadSeq) return; // a newer load superseded us mid-flight
    flow = json.flow;
    if (!sameSession) {
      scrubEl.value = scrubEl.max; // land showing the whole run
      logEl.replaceChildren();
      selectedKey = null;
      focusKind = null;
    }
    draw();
    if (sameSession && !wasAtEnd && tBefore != null && scale) {
      scrubEl.value = Math.round(scale.timeToFrac(tBefore) * Number(scrubEl.max));
      applyScrub();
    }
    // sameSession at the end: scrub stays at max and follows the live edge
  }

  function draw() {
    const svg = d3.select(svgEl);
    svg.selectAll('*').remove();
    scale = null;
    drawLegend();
    drawLog();
    if (!flow || !flow.segments?.length) return;

    // clamp: a container narrower than the margins would invert the range
    const width = Math.max(MARGIN.left + MARGIN.right + 120, svgEl.parentElement.clientWidth || 900);
    const height = MARGIN.top + flow.lanes * LANE_H + MARGIN.bottom;
    svg.attr('viewBox', `0 0 ${width} ${height}`).attr('width', width).attr('height', height);

    scale = makeScale(flow, MARGIN.left, width - MARGIN.right);
    const x = scale.x;
    const laneY = (lane) => MARGIN.top + lane * LANE_H;
    const yTop = MARGIN.top - 8;
    const yBottom = height - MARGIN.bottom + 4;

    // lane guides + labels: orchestrator at 0, one row per packed lane above
    for (let i = 0; i < flow.lanes; i++) {
      svg.append('line').attr('class', 'flow-lane-guide')
        .attr('x1', MARGIN.left).attr('x2', width - MARGIN.right)
        .attr('y1', laneY(i) + LANE_H / 2).attr('y2', laneY(i) + LANE_H / 2);
      svg.append('text').attr('class', 'flow-lane-label')
        .attr('x', MARGIN.left - 10).attr('y', laneY(i) + LANE_H / 2 + 4)
        .attr('text-anchor', 'end')
        .text(i === 0 ? 'orchestrator' : '');
    }

    // idle-gap break markers
    for (const b of flow.breaks) {
      const bx = x(b.at);
      svg.append('rect').attr('class', 'flow-break')
        .attr('x', bx).attr('y', yTop)
        .attr('width', BREAK_PX).attr('height', yBottom - yTop);
      for (const edge of [bx, bx + BREAK_PX]) {
        svg.append('line').attr('class', 'flow-break-edge')
          .attr('x1', edge).attr('x2', edge).attr('y1', yTop).attr('y2', yBottom);
      }
      svg.append('text').attr('class', 'flow-break-label')
        .attr('x', bx + BREAK_PX / 2).attr('y', height - 8)
        .text(`+${fmtDur(b.skippedMs)}`);
    }

    // time axis: round elapsed-time ticks, laid per active segment
    const axisTicks = [];
    for (const seg of flow.segments) {
      const segPx = x(seg.end) - x(seg.start);
      const want = (seg.end - seg.start) / Math.max(1, Math.round(segPx / 90));
      const step = TICK_STEPS.find((s) => s >= want) ?? TICK_STEPS[TICK_STEPS.length - 1];
      let added = false;
      for (let off = Math.ceil((seg.start - flow.start) / step) * step; off <= seg.end - flow.start; off += step) {
        axisTicks.push(flow.start + off);
        added = true;
      }
      if (!added) axisTicks.push(seg.start); // 1-event segments still get a tick
    }
    const breakCenters = flow.breaks.map((b) => x(b.at) + BREAK_PX / 2);
    for (const t of axisTicks) {
      const tx = x(t);
      if (breakCenters.some((c) => Math.abs(tx - c) < 40)) continue; // room for the gap label
      svg.append('text').attr('class', 'flow-axis')
        .attr('x', tx).attr('y', height - 8).attr('text-anchor', 'middle')
        .text(fmtDur(t - flow.start));
    }

    // subagent spans (known start) and start-unknown finish markers
    const realSpans = flow.spans.filter((d) => !d.startUnknown);
    const markers = flow.spans.filter((d) => d.startUnknown);

    const spanSel = svg.selectAll('g.flow-span').data(realSpans).join('g')
      .attr('class', 'flow-span flow-item');
    spanSel.append('rect')
      .attr('x', (d) => x(d.start))
      .attr('y', (d) => laneY(d.lane) + 5)
      .attr('width', (d) => Math.max(MIN_BAR, x(d.end ?? flow.end) - x(d.start)))
      .attr('height', LANE_H - 10)
      .attr('rx', 4)
      .attr('fill', (d) => typeColor(d.type))
      .attr('fill-opacity', 0.75)
      .attr('stroke', (d) => (d.live ? 'var(--accent)' : 'none'))
      .on('click', (ev, d) => pick(d));
    // label sits inside the bar only when it fits; otherwise beside it in a
    // light fill - dark-on-dark text overflowing a sliver bar is unreadable
    spanSel.append('text')
      .attr('y', (d) => laneY(d.lane) + LANE_H / 2 + 4)
      .each(function label(d) {
        const estW = d.type.length * 6.5 + 10; // ~11px semibold
        const from = x(d.start);
        const to = from + Math.max(MIN_BAR, x(d.end ?? flow.end) - from);
        const sel = d3.select(this).text(d.type);
        if (to - from >= estW) {
          sel.attr('class', 'flow-span-label').attr('x', from + 5);
        } else if (to + 5 + estW <= width - MARGIN.right) {
          sel.attr('class', 'flow-span-label outside').attr('x', to + 5);
        } else {
          sel.attr('class', 'flow-span-label outside').attr('x', from - 5).attr('text-anchor', 'end');
        }
      });
    spanSel.append('title')
      .text((d) => `${d.type}${d.description ? ` — ${d.description}` : ''}\n${fmtDur(d.start - flow.start)} → ${d.end ? fmtDur(d.end - flow.start) : 'live'}`);

    const markSel = svg.selectAll('g.flow-stop').data(markers).join('g')
      .attr('class', 'flow-stop flow-item');
    markSel.append('path')
      .attr('class', 'flow-stop-unmatched')
      .attr('transform', (d) => `translate(${x(d.start)},${laneY(d.lane) + LANE_H / 2})`)
      .attr('d', 'M0,-7L7,0L0,7L-7,0Z')
      .on('click', (ev, d) => pick(d));
    markSel.append('title')
      .text((d) => `subagent finished at ${fmtDur(d.start - flow.start)} (start unknown)`);

    // orchestrator tool ticks + prompt marks on lane 0
    // A tick is a bar as long as the call ran (a sliver when it was instant or
    // its PostToolUse never came), coloured by kind; errors stand taller in red.
    // The transparent hit rect makes a 2px sliver clickable.
    const tickW = (d) => Math.max(2, x(d.end ?? d.ts) - x(d.ts));
    const tickSel = svg.selectAll('g.flow-tick').data(flow.ticks).join('g')
      .attr('class', (d) => `flow-tick flow-item${d.isError ? ' error' : ''}`)
      .on('click', (ev, d) => pick(d));
    tickSel.append('rect').attr('class', 'flow-tick-bar')
      .attr('x', (d) => x(d.ts))
      .attr('y', (d) => laneY(0) + (d.isError ? 4 : 8))
      .attr('width', tickW)
      .attr('height', (d) => LANE_H - (d.isError ? 8 : 16))
      .attr('fill', (d) => (d.isError ? ERROR_COLOR : kindOf(d.tool).color));
    tickSel.append('rect').attr('class', 'flow-tick-hit')
      .attr('x', (d) => x(d.ts) - 3).attr('y', laneY(0))
      .attr('width', (d) => tickW(d) + 6).attr('height', LANE_H);
    tickSel.append('title')
      .text((d) => `${d.tool}${d.isError ? ' (error)' : ''} at ${fmtDur(d.ts - flow.start)}${d.detail ? `\n${d.detail}` : ''}`);
    svg.selectAll('path.flow-prompt').data(flow.prompts).join('path')
      .attr('class', 'flow-prompt flow-item')
      .attr('transform', (d) => `translate(${x(d.ts)},${laneY(0) + LANE_H / 2})`)
      .attr('d', 'M0,-7L6,0L0,7L-6,0Z')
      .on('click', (ev, d) => pick(d))
      .append('title').text((d) => d.text);
    applyFocus();

    // scrub line, driven by applyScrub
    svg.append('line').attr('class', 'flow-scrubline').attr('id', 'flow-scrubline')
      .attr('y1', yTop).attr('y2', yBottom);

    applyScrub();
  }

  function applyScrub(follow = false) {
    if (!flow || !scale) return;
    const t = scale.fracToTime(scrubT());
    d3.select(svgEl).select('#flow-scrubline').attr('x1', scale.x(t)).attr('x2', scale.x(t));
    // future items fade; spans re-clip so a mid-span scrub shows partial progress
    d3.select(svgEl).selectAll('.flow-item')
      .classed('future', (d) => timeOf(d) > t);
    // the log dims in step; scrubbing or replaying keeps its newest row in view
    let last = null;
    for (const row of logEl.querySelectorAll('.flow-log-row')) {
      const future = timeOf(entries[Number(row.dataset.i)]) > t;
      row.classList.toggle('future', future);
      if (!future && !row.hidden) last = row;
    }
    if (follow && last) reveal(last);
    d3.select(svgEl).selectAll('g.flow-span rect')
      .attr('width', (d) => {
        const from = scale.x(d.start);
        const to = scale.x(Math.min(d.end ?? flow.end, Math.max(d.start, t)));
        return d.start > t ? Math.max(MIN_BAR, scale.x(d.end ?? flow.end) - from) : Math.max(MIN_BAR, to - from);
      });
  }

  // per-kind counts for the open flow; errors are their own chip because an
  // errored call is drawn red whatever its kind
  function drawLegend() {
    const ticks = flow?.ticks ?? [];
    if (ticks.length === 0) {
      legend.replaceChildren();
      return;
    }
    const counts = new Map();
    let errors = 0;
    for (const t of ticks) {
      const key = kindOf(t.tool).key;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      if (t.isError) errors += 1;
    }
    const chip = (key, color, n) => `
      <button class="flow-chip${focusKind === key ? ' on' : ''}" data-kind="${key}" aria-pressed="${focusKind === key}">
        <span class="flow-swatch" style="background:${color}"></span>${key}<span class="chip-count">${n}</span>
      </button>`;
    legend.innerHTML = TOOL_KINDS.filter((k) => counts.has(k.key))
      .map((k) => chip(k.key, k.color, counts.get(k.key))).join('')
      + (errors ? chip('error', ERROR_COLOR, errors) : '')
      + `<span class="flow-legend-note"><span class="flow-prompt-mark">◆</span> prompt</span>`;
  }

  const dimmed = (d) => {
    if (!focusKind || !d.tool) return false;
    return focusKind === 'error' ? !d.isError : kindOf(d.tool).key !== focusKind;
  };

  // the legend filter dims the timeline but hides log rows: a filtered log
  // should read as a short list, not a long one with holes
  function applyFocus() {
    d3.select(svgEl).selectAll('g.flow-tick').classed('muted', dimmed);
    for (const row of logEl.querySelectorAll('.flow-log-row')) {
      row.hidden = dimmed(entries[Number(row.dataset.i)]);
    }
  }

  // The log: every prompt, tool call and subagent of the run, in order - the
  // timeline's marks as readable rows. Rebuilt on each draw; a live redraw
  // keeps the scroll position, or follows the newest row when at the bottom.
  function drawLog() {
    const had = logEl.querySelector('.flow-log-row') !== null;
    const top = logEl.scrollTop;
    const atBottom = had && top + logEl.clientHeight >= logEl.scrollHeight - 4;
    entries = flow
      ? [...flow.prompts, ...flow.ticks, ...flow.spans].sort((a, b) => timeOf(a) - timeOf(b))
      : [];
    logEl.innerHTML = entries.map(logRow).join('');
    logEl.scrollTop = atBottom ? logEl.scrollHeight : had ? top : 0;
    applySelection(false);
  }

  function logRow(d, i) {
    let mark;
    let name;
    let body;
    let took = '';
    if (d.tool) {
      const color = d.isError ? ERROR_COLOR : kindOf(d.tool).color;
      mark = `<span class="flow-swatch" style="background:${color}"></span>`;
      // mcp__server__tool: the tool is the readable part, the server fills
      // the body when the call logged no target of its own
      const [, server, mcpTool] = /^mcp__(.+?)__(.+)$/.exec(d.tool) ?? [];
      name = `<span class="flow-log-name" style="color:${color}" title="${escapeHtml(d.tool)}">${escapeHtml(mcpTool ?? d.tool)}</span>`;
      body = d.detail ?? server;
      took = d.isError ? 'failed' : d.end != null ? fmtTook(d.end - d.ts) : '';
    } else if (d.type) {
      mark = `<span class="flow-swatch" style="background:${typeColor(d.type)}"></span>`;
      name = `<span class="flow-log-name subagent-type">${escapeHtml(d.type)}</span>`;
      body = d.description;
      took = d.startUnknown ? 'finished' : d.end ? fmtDur(d.end - d.start) : 'running';
    } else {
      mark = '<span class="flow-prompt-mark">◆</span>';
      name = '<span class="flow-log-name">Prompt</span>';
      body = d.text;
    }
    return `
      <div class="flow-log-row${d.isError ? ' error' : ''}" data-i="${i}">
        <span class="flow-log-time">${fmtDur(timeOf(d) - flow.start)}</span>
        ${mark}${name}
        <span class="flow-log-body">${escapeHtml(body ?? '')}</span>
        <span class="flow-log-took">${took}</span>
      </div>`;
  }

  // the timeline mark and its log row select together, whichever was clicked;
  // a click on the timeline also brings the row into view
  function pick(d, { scroll = true } = {}) {
    selectedKey = keyOf(d);
    applySelection(scroll);
  }

  function applySelection(scroll) {
    d3.select(svgEl).selectAll('.flow-item').classed('selected', (d) => keyOf(d) === selectedKey);
    for (const row of logEl.querySelectorAll('.flow-log-row')) {
      const on = keyOf(entries[Number(row.dataset.i)]) === selectedKey;
      row.classList.toggle('selected', on);
      if (on && scroll) reveal(row);
    }
  }

  // scroll the log, and only the log, until the row shows: scrollIntoView
  // would drag the whole page along with it
  function reveal(row) {
    const box = logEl.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    if (r.top < box.top) logEl.scrollTop -= box.top - r.top;
    else if (r.bottom > box.bottom) logEl.scrollTop += r.bottom - box.bottom;
  }

  // live sessions: refresh the open flow when new hook events arrive
  // (debounced, and view-preserving - it must not fight the user's scrub)
  function onAgents() {
    if (!current) return;
    const active = sessions.find((s) => s.sessionId === current && !s.ended);
    if (!active) return;
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => load(current, { preserve: true }), 1000);
  }

  return { refresh, onAgents };
}
