import test from 'node:test';
import assert from 'node:assert/strict';
import { STATS_DAYS, buildStats } from '../lib/stats.js';

// fixed clock so day bucketing is deterministic: "today" is 2026-08-18 UTC
const NOW = Date.UTC(2026, 7, 18, 12, 0, 0);
const now = () => NOW;
const YESTERDAY = Date.UTC(2026, 7, 17, 9, 0, 0);

const evt = (ts, event, sessionId, over = {}) => ({ ts, event, sessionId, ...over });

function fixtureEvents() {
  const s = 'work-session';
  return [
    // an interactive session yesterday: 3 tool calls (2 Read, 1 Agent spawn),
    // one errored response, spread over a minute so activeMs is non-zero
    evt(YESTERDAY, 'SessionStart', s, { cwd: 'C:/code/app' }),
    evt(YESTERDAY + 1000, 'UserPromptSubmit', s, { prompt: 'do the thing' }),
    evt(YESTERDAY + 5000, 'PreToolUse', s, { tool: 'Read' }),
    evt(YESTERDAY + 20_000, 'PreToolUse', s, { tool: 'Read' }),
    evt(YESTERDAY + 30_000, 'PreToolUse', s, { tool: 'Agent' }),
    evt(YESTERDAY + 40_000, 'PostToolUse', s, { tool: 'Agent', isError: true }),
    evt(YESTERDAY + 60_000, 'Stop', s),
    // a session today answered without a single tool call - still counts
    evt(NOW - 3_600_000, 'SessionStart', 'chat-only'),
    evt(NOW - 3_599_000, 'UserPromptSubmit', 'chat-only', { prompt: 'what changed?' }),
    evt(NOW - 3_500_000, 'SessionEnd', 'chat-only'),
    // desktop-app plumbing: start+end, no prompt, no tools - must not count
    evt(NOW - 1000, 'SessionStart', 'ghost'),
    evt(NOW - 900, 'SessionEnd', 'ghost'),
  ];
}

test('day bucketing, sessions, tools, errors, spawns, activeMs', () => {
  const stats = buildStats({ events: fixtureEvents(), now });
  assert.equal(stats.days.length, STATS_DAYS);
  assert.equal(stats.days.at(-1).date, '2026-08-18'); // scaffold ends today

  const byDate = new Map(stats.days.map((d) => [d.date, d]));
  const y = byDate.get('2026-08-17');
  assert.equal(y.sessions, 1);
  assert.equal(y.toolCalls, 3);
  assert.equal(y.errors, 1);
  assert.equal(y.subagentSpawns, 1);
  assert.ok(y.activeMs > 0);

  const today = byDate.get('2026-08-18');
  assert.equal(today.sessions, 1); // the prompt counts it; the ghost session never does

  assert.deepEqual(stats.topTools, [{ tool: 'Read', count: 2 }, { tool: 'Agent', count: 1 }]);
  assert.equal(stats.totals.toolCalls, 3);
  assert.equal(stats.totals.sessions, 2);
});

test('all-empty input returns the zeroed scaffold - the fresh-install contract', () => {
  const stats = buildStats({ days: 5, now });
  assert.equal(stats.days.length, 5);
  assert.ok(stats.days.every((d) => d.toolCalls === 0 && d.sessions === 0));
  assert.deepEqual(stats.totals, {
    sessions: 0, toolCalls: 0, errors: 0, subagentSpawns: 0, activeMs: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  assert.deepEqual(stats.topTools, []);
});

test('token deltas roll up on the day of the event that carried them', () => {
  const day = (d, h) => Date.UTC(2026, 9, d, h);
  const tok = (input, output) => ({ input, output, cacheRead: 1000, cacheWrite: 10 });
  const stats = buildStats({
    days: 3,
    now: () => day(12, 12),
    events: [
      { ts: day(11, 23), event: 'UserPromptSubmit', sessionId: 's' },
      { ts: day(11, 23) + 5, event: 'Stop', sessionId: 's', tokens: tok(5, 100) },
      // the same session, past midnight: its tokens belong to the 12th
      { ts: day(12, 1), event: 'PostToolUse', sessionId: 's', tokens: tok(7, 300) },
      { ts: day(1, 1), event: 'Stop', sessionId: 'old', tokens: tok(9, 900) }, // outside the window
    ],
  });
  const byDate = Object.fromEntries(stats.days.map((d) => [d.date, d.tokens]));
  assert.deepEqual(byDate['2026-10-11'], { input: 5, output: 100, cacheRead: 1000, cacheWrite: 10 });
  assert.deepEqual(byDate['2026-10-12'], { input: 7, output: 300, cacheRead: 1000, cacheWrite: 10 });
  assert.deepEqual(stats.totals.tokens, { input: 12, output: 400, cacheRead: 2000, cacheWrite: 20 });
});
