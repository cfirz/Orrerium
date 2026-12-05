// Usage rollups over the agent hook-event log. Pure - the server hands in
// what it read from data/ and gets the /api/stats payload back. Recomputed per
// request: parsing the fortnight of NDJSON was the expensive part, and
// lib/event-log.js memoizes that per day file; the rollup itself is one pass,
// and a single local user is behind the panel's 1s debounce.
import { groupSessions, buildFlow } from './flows.js';
import { isSubagentTool } from './agents.js';
import { TOKEN_KEYS, ZERO_TOKENS } from './transcript.js';

export const STATS_DAYS = 14; // the window the server reads for Flows and Stats

const DAY_MS = 86_400_000;
const dayOf = (ts) => new Date(ts).toISOString().slice(0, 10);

export function buildStats({
  events = [], days = STATS_DAYS, now = Date.now,
} = {}) {
  // the day scaffold comes first, zero-filled: charts always get a stable
  // domain, and a fresh install renders sane zeros instead of null-guards
  const t = now();
  const byDay = new Map();
  for (let i = days - 1; i >= 0; i--) {
    const date = dayOf(t - i * DAY_MS);
    byDay.set(date, {
      date, sessions: 0, toolCalls: 0, errors: 0, subagentSpawns: 0, activeMs: 0,
      tokens: { ...ZERO_TOKENS },
    });
  }

  const toolTally = new Map();
  for (const sessionEvents of groupSessions(events).values()) {
    let prompts = 0;
    let tools = 0;
    for (const evt of sessionEvents) {
      const evtDay = byDay.get(dayOf(evt.ts)); // tool ticks land on their own day
      if (evt.event === 'UserPromptSubmit') prompts += 1;
      // token deltas land on the day they were read, whatever event carried them
      if (evt.tokens && evtDay) {
        for (const key of TOKEN_KEYS) evtDay.tokens[key] += evt.tokens[key] ?? 0;
      }
      if (evt.event === 'PreToolUse') {
        tools += 1;
        if (evt.tool) toolTally.set(evt.tool, (toolTally.get(evt.tool) ?? 0) + 1);
        if (evtDay) {
          evtDay.toolCalls += 1;
          if (isSubagentTool(evt.tool)) evtDay.subagentSpawns += 1;
        }
      }
      if (evt.event === 'PostToolUse' && evt.isError && evtDay) evtDay.errors += 1;
    }
    // sessions count when they prompted or worked - NOT flows' tools-only
    // rule, because a prompt answered without a tool call is still a session;
    // desktop-app startup/housekeeping plumbing has neither
    if (prompts === 0 && tools === 0) continue;
    const day = byDay.get(dayOf(sessionEvents[0].ts));
    if (!day) continue; // older than the window
    day.sessions += 1;
    day.activeMs += buildFlow(sessionEvents).activeMs ?? 0;
  }

  const topTools = [...toolTally.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([tool, count]) => ({ tool, count }));

  const dayRows = [...byDay.values()];
  const totals = dayRows.reduce((sum, d) => ({
    sessions: sum.sessions + d.sessions,
    toolCalls: sum.toolCalls + d.toolCalls,
    errors: sum.errors + d.errors,
    subagentSpawns: sum.subagentSpawns + d.subagentSpawns,
    activeMs: sum.activeMs + d.activeMs,
    tokens: Object.fromEntries(TOKEN_KEYS.map((key) => [key, sum.tokens[key] + d.tokens[key]])),
  }), { sessions: 0, toolCalls: 0, errors: 0, subagentSpawns: 0, activeMs: 0, tokens: { ...ZERO_TOKENS } });

  return {
    generatedAt: new Date(t).toISOString(),
    days: dayRows,
    totals,
    topTools,
  };
}
