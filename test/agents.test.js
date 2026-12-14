import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applyEvent, classifySession, createAgentTracker, inFlightSubagents, sanitizeEvents } from '../lib/agents.js';

const SID = 'abc12345-0000-0000-0000-000000000000';

function hookEvt(event, extra = {}, ts = 1000) {
  return { ts, hook_event_name: event, session_id: SID, cwd: 'C:\\code\\DemoApp', ...extra };
}

const one = (raw, opts) => {
  const events = sanitizeEvents(raw, opts);
  assert.equal(events.length, 1);
  return events[0];
};

test('sanitizeEvents whitelists, truncates, and normalizes claude payloads', () => {
  const evt = one({
    hook_event_name: 'PreToolUse',
    session_id: SID,
    cwd: 'C:\\code\\DemoApp',
    tool_name: 'Bash',
    tool_input: { command: 'x'.repeat(500), secret: 'never-kept', description: 'run tests' },
    tool_response: null,
  }, { now: () => 42 });
  assert.equal(evt.ts, 42);
  assert.equal(evt.source, 'claude-code'); // the default when no source is given
  assert.equal(evt.event, 'PreToolUse');
  assert.equal(evt.cwd, 'C:/code/DemoApp');
  assert.equal(evt.tool, 'Bash');
  assert.equal(evt.input.command.length, 200);
  assert.equal(evt.input.description, 'run tests');
  assert.equal('secret' in evt.input, false);
  assert.equal(evt.isError, undefined);

  const err = one({ hook_event_name: 'PostToolUse', session_id: SID, tool_name: 'Bash', tool_response: { is_error: true } });
  assert.equal(err.isError, true);
});

test('sanitizeEvents: gemini-cli events map into the canonical vocabulary', () => {
  const evt = one({
    hook_event_name: 'BeforeTool', session_id: SID, cwd: '/repo',
    tool_name: 'run_shell_command', tool_input: { command: 'ls' },
  }, { source: 'gemini-cli' });
  assert.equal(evt.source, 'gemini-cli');
  assert.equal(evt.event, 'PreToolUse');
  assert.equal(evt.tool, 'run_shell_command');
  assert.equal(evt.input.command, 'ls');

  assert.equal(one(
    { hook_event_name: 'BeforeAgent', session_id: SID, prompt: 'do it' },
    { source: 'gemini-cli' },
  ).event, 'UserPromptSubmit');
  assert.equal(one(
    { hook_event_name: 'AfterAgent', session_id: SID },
    { source: 'gemini-cli' },
  ).event, 'Stop');
  // model/notification chatter is not part of the canonical vocabulary
  assert.equal(one(
    { hook_event_name: 'BeforeModel', session_id: SID },
    { source: 'gemini-cli' },
  ).event, 'unknown');
});

test('sanitizeEvents: one codex notify fans out into start + prompt + turn end', () => {
  const events = sanitizeEvents({
    type: 'agent-turn-complete',
    'turn-id': 'turn-77',
    'input-messages': ['first ask', 'fix the tests'],
    'last-assistant-message': 'Done.',
  }, { source: 'codex', now: () => 500 });
  assert.deepEqual(events.map((e) => e.event), ['SessionStart', 'UserPromptSubmit', 'Stop']);
  assert.ok(events.every((e) => e.source === 'codex' && e.sessionId === 'turn-77' && e.ts === 500));
  assert.equal(events[1].prompt, 'fix the tests'); // the latest input message

  // any other notify type produces nothing rather than a junk card
  assert.deepEqual(sanitizeEvents({ type: 'something-else' }, { source: 'codex' }), []);
});

test('sanitizeEvents: unknown sources read the normalized generic shape', () => {
  const evt = one({
    ts: 7, event: 'PreToolUse', sessionId: 'run-1', cwd: '/ci',
    tool: 'compile', input: { description: 'build it' },
  }, { source: 'my-tool' });
  assert.equal(evt.source, 'my-tool');
  assert.equal(evt.tool, 'compile');
  assert.equal(evt.input.description, 'build it');
});

test('sanitizeEvents: foreign session ids are normalized to slug-safe form', () => {
  const evt = one({ event: 'SessionStart', sessionId: 'proj:runs/2026 08#18' }, { source: 'my-tool' });
  assert.equal(evt.sessionId, 'proj-runs-2026-08-18');
  assert.match(one({ event: 'SessionStart' }, { source: 'my-tool', now: () => 99 }).sessionId, /^my-tool-99$/);
  // a leading non-alphanumeric would fail the URL gate; it gets a prefix
  assert.match(one({ event: 'SessionStart', sessionId: '-x' }, { source: 'my-tool' }).sessionId, /^s-x$/);
  assert.equal(one({ event: 'SessionStart', sessionId: 'y'.repeat(300) }, { source: 'my-tool' }).sessionId.length, 128);
});

test('sanitizeEvents: a ts that cannot name a sane day file falls back to now', () => {
  const NOW = Date.UTC(2026, 9, 12, 12, 0, 0);
  const tsOf = (ts) => one({ ts, event: 'SessionStart', sessionId: 'r' }, { source: 'my-tool', now: () => NOW }).ts;
  assert.equal(tsOf(9e15), NOW); // past the Date range: toISOString() would throw
  assert.equal(tsOf(Date.UTC(2100, 0, 1)), NOW); // would pin a 2100-01-01.ndjson as "recent" forever
  assert.equal(tsOf(-1), NOW);
  assert.equal(tsOf(Number.NaN), NOW);
  assert.equal(tsOf('1755500000000'), NOW);
  assert.equal(tsOf(undefined), NOW);
  // past stamps are honest (a CI job reporting late); slight clock skew is tolerated
  assert.equal(tsOf(NOW - 86_400_000), NOW - 86_400_000);
  assert.equal(tsOf(NOW + 30_000), NOW + 30_000);
});

test('tracker: an absurd ts is logged under today instead of crashing', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'orrerium-ts-'));
  const NOW = Date.UTC(2026, 9, 12, 12, 0, 0);
  const tracker = createAgentTracker({ dataDir, now: () => NOW });
  tracker.record({ ts: 9e15, event: 'SessionStart', sessionId: 'r' }, 'my-tool');
  assert.deepEqual(readdirSync(path.join(dataDir, 'agent-events')), ['2026-10-12.ndjson']);
  rmSync(dataDir, { recursive: true, force: true });
});

test('applyEvent: full session lifecycle with parallel subagents', () => {
  const sessions = new Map();
  const feed = (event, extra, ts) => applyEvent(sessions, one(hookEvt(event, extra, ts)));

  feed('SessionStart', {}, 1000);
  feed('UserPromptSubmit', { prompt: 'implement the feature' }, 2000);
  feed('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'npm test' } }, 3000);
  feed('PostToolUse', { tool_name: 'Bash', tool_response: { is_error: true } }, 4000);
  feed('PreToolUse', { tool_name: 'Agent', tool_input: { subagent_type: 'creative-agent', description: 'draw the art' } }, 5000);
  feed('PreToolUse', { tool_name: 'Task', tool_input: { subagent_type: 'unity-agent', description: 'write the code' } }, 5100); // legacy tool name
  feed('PostToolUse', { tool_name: 'Agent' }, 5150); // backgrounded handle returning - closes nothing
  feed('SubagentStop', {}, 8000);
  feed('SubagentStop', {}, 9000);
  feed('Stop', {}, 9500);

  const s = sessions.get(SID);
  assert.equal(s.project, 'DemoApp');
  assert.equal(s.status, 'active');
  assert.equal(s.toolCount, 3); // Bash + 2 subagent spawns
  assert.equal(s.errorCount, 1);
  assert.equal(s.subagents.length, 2);
  assert.deepEqual(s.subagents.map((a) => a.status), ['done', 'done']); // one SubagentStop each
  assert.equal(s.subagents[0].endedAt, 8000);
  assert.equal(s.subagents[1].endedAt, 9000);
  assert.equal(s.activity, 'idle - turn ended');
  assert.equal(s.lastSeen, 9500);

  feed('SessionEnd', {}, 10_000);
  assert.equal(s.status, 'ended');
});

test('tracker: persists NDJSON, replays after restart, marks stale', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'orrerium-agents-'));
  let clock = 1000;
  const now = () => clock;

  const t1 = createAgentTracker({ dataDir, staleMs: 500, now });
  t1.record(hookEvt('SessionStart', {}, 1000));
  clock = 1200;
  t1.record(hookEvt('PreToolUse', { tool_name: 'Read', tool_input: { file_path: 'x.md' } }, 1200));

  // "restart": a fresh tracker over the same data dir sees the same day's log
  const t2 = createAgentTracker({ dataDir, staleMs: 500, now });
  assert.equal(t2.replayToday(), 2);
  let snap = t2.snapshot();
  assert.equal(snap.sessions.length, 1);
  assert.equal(snap.sessions[0].toolCount, 1);
  assert.equal(snap.sessions[0].stale, false);

  clock = 5000; // long silence -> stale
  snap = t2.snapshot();
  assert.equal(snap.sessions[0].stale, true);
});

test('tracker: sessions silent past the eviction window drop out of the snapshot', () => {
  let clock = 1000;
  const tracker = createAgentTracker({ evictMs: 10_000, now: () => clock });
  tracker.record({ ts: 1000, event: 'SessionStart', sessionId: 'old' }, 'my-tool');
  clock = 8000;
  tracker.record({ ts: 8000, event: 'SessionStart', sessionId: 'new' }, 'my-tool');
  assert.deepEqual(tracker.snapshot().sessions.map((s) => s.sessionId), ['new', 'old']);
  clock = 12_000; // old is 11s quiet, new 4s
  assert.deepEqual(tracker.snapshot().sessions.map((s) => s.sessionId), ['new']);
  // a later event under the same id starts it afresh rather than resurrecting state
  tracker.record({ ts: 12_000, event: 'PreToolUse', sessionId: 'old', tool: 'Read' }, 'my-tool');
  const old = tracker.snapshot().sessions.find((s) => s.sessionId === 'old');
  assert.equal(old.toolCount, 1);
  assert.equal(old.sawStart, false);
});

test('classifySession separates work from app plumbing', () => {
  const sessions = new Map();
  const feed = (sid, event, extra = {}, ts = 1000) =>
    applyEvent(sessions, one({ ...hookEvt(event, extra, ts), session_id: sid }));

  // desktop app startup artifact: Start+End, no prompt, no tools
  feed('startup-sid', 'SessionStart', {}, 1000);
  feed('startup-sid', 'SessionEnd', {}, 1500);
  assert.equal(classifySession(sessions.get('startup-sid')), 'startup');

  // housekeeping burst: bare End for a session started days ago
  feed('old-sid', 'SessionEnd', {}, 2000);
  assert.equal(classifySession(sessions.get('old-sid')), 'housekeeping');

  // a live session with nothing yet is still work, not noise
  feed('fresh-sid', 'SessionStart', {}, 3000);
  assert.equal(classifySession(sessions.get('fresh-sid')), 'work');

  // a prompt answered without a tool call is still work, not plumbing
  feed('chat-sid', 'SessionStart', {}, 4000);
  feed('chat-sid', 'UserPromptSubmit', { prompt: 'what changed?' }, 4000);
  feed('chat-sid', 'SessionEnd', {}, 5000);
  assert.equal(classifySession(sessions.get('chat-sid')), 'work');

  // snapshot carries the kind
  const dataDir = mkdtempSync(path.join(tmpdir(), 'orrerium-agents-'));
  const t = createAgentTracker({ dataDir, now: () => 1000 });
  t.record(hookEvt('SessionStart', {}, 1000));
  t.record(hookEvt('SessionEnd', {}, 1200));
  assert.equal(t.snapshot().sessions[0].kind, 'startup');
});

test('classifySession: the plumbing heuristics only apply to claude-code sessions', () => {
  const sessions = new Map();
  // a promptless ended gemini session is that tool's own work, never "startup"
  for (const evt of sanitizeEvents({ hook_event_name: 'SessionStart', session_id: 'g1' }, { source: 'gemini-cli' })) applyEvent(sessions, evt);
  for (const evt of sanitizeEvents({ hook_event_name: 'SessionEnd', session_id: 'g1' }, { source: 'gemini-cli' })) applyEvent(sessions, evt);
  assert.equal(classifySession(sessions.get('g1')), 'work');
  // the same shape from claude-code is still the app startup artifact
  for (const evt of sanitizeEvents(hookEvt('SessionStart', { session_id: 'c1' }))) applyEvent(sessions, evt);
  for (const evt of sanitizeEvents(hookEvt('SessionEnd', { session_id: 'c1' }))) applyEvent(sessions, evt);
  assert.equal(classifySession(sessions.get('c1')), 'startup');
});

test('tracker: sessions carry their source into the snapshot', () => {
  const t = createAgentTracker({ now: () => 1000 });
  t.record(hookEvt('SessionStart', {}, 1000));
  t.record({ event: 'SessionStart', sessionId: 'x-1', ts: 1000 }, 'my-tool');
  const by = Object.fromEntries(t.snapshot().sessions.map((s) => [s.sessionId, s.source]));
  assert.equal(by[SID], 'claude-code');
  assert.equal(by['x-1'], 'my-tool');
});

test('tracker: replays pre-source log lines as claude-code', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'orrerium-agents-'));
  const dayFile = path.join(dataDir, 'agent-events', '1970-01-01.ndjson');
  mkdirSync(path.dirname(dayFile), { recursive: true });
  // verbatim lines from a pre-0.3 log: normalized shape, no source field
  writeFileSync(dayFile, [
    '{"ts":1000,"event":"SessionStart","sessionId":"old-1","cwd":"C:/code/DemoApp"}',
    '{"ts":1200,"event":"PreToolUse","sessionId":"old-1","tool":"Bash"}',
  ].join('\n') + '\n');
  const t = createAgentTracker({ dataDir, now: () => 1500 });
  assert.equal(t.replayToday(), 2);
  const s = t.snapshot().sessions[0];
  assert.equal(s.source, 'claude-code');
  assert.equal(s.toolCount, 1);
});

test('tracker: a session waiting on subagents is not stale at the ordinary window', () => {
  let clock = 1000;
  const t = createAgentTracker({ dataDir: null, staleMs: 500, subagentStaleMs: 10_000, now: () => clock });
  t.record(hookEvt('SessionStart', {}, 1000));
  t.record(hookEvt('PreToolUse', { tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', description: 'plan review' } }, 1200));
  t.record(hookEvt('Stop', {}, 1300)); // the turn ends, the subagent runs on

  // ten times staleMs with no event since - a subagent's own tool calls never
  // reach this session id, so silence here is not idleness
  clock = 5000;
  let s = t.snapshot().sessions[0];
  assert.equal(s.waiting, 1);
  assert.equal(s.stale, false);
  assert.equal(s.activity, 'Waiting on 1 subagent');

  clock = 20_000; // past the subagent lease too: a SubagentStop that never came
  assert.equal(t.snapshot().sessions[0].stale, true);

  // once it does land, the ordinary window applies again
  clock = 5000;
  t.record(hookEvt('SubagentStop', {}, 5000));
  clock = 5600;
  s = t.snapshot().sessions[0];
  assert.equal(s.waiting, 0);
  assert.equal(s.stale, true);
});

test('applyEvent: Stop reports the subagents still in flight, not idleness', () => {
  const sessions = new Map();
  const feed = (event, extra, ts) => applyEvent(sessions, one(hookEvt(event, extra, ts)));

  feed('PreToolUse', { tool_name: 'Agent', tool_input: { subagent_type: 'Explore', description: 'a' } }, 1000);
  feed('PreToolUse', { tool_name: 'Agent', tool_input: { subagent_type: 'Explore', description: 'b' } }, 1100);
  feed('Stop', {}, 1200);
  assert.equal(sessions.get(SID).activity, 'Waiting on 2 subagents');

  feed('SubagentStop', {}, 1300);
  feed('Stop', {}, 1400);
  assert.equal(sessions.get(SID).activity, 'Waiting on 1 subagent');

  feed('SubagentStop', {}, 1500);
  feed('Stop', {}, 1600);
  assert.equal(sessions.get(SID).activity, 'idle - turn ended');
});

test('applyEvent: a SubagentStop past the spawn count closes nothing', () => {
  // observed Claude Code shape: ~two stops per logged spawn, the surplus pair
  // arriving at the end of a later turn - by which time a *new* agent is in flight
  const sessions = new Map();
  const feed = (event, extra, ts) => applyEvent(sessions, one(hookEvt(event, extra, ts)));
  const spawn = (type, ts) => feed('PreToolUse', { tool_name: 'Agent', tool_input: { subagent_type: type, description: type } }, ts);

  spawn('Explore', 1000);
  spawn('Explore', 1100);
  feed('SubagentStop', {}, 2000); // 1 of 2 spawns - pairs
  feed('SubagentStop', {}, 3000); // 2 of 2 spawns - pairs
  const s = sessions.get(SID);
  assert.deepEqual(s.subagents.map((a) => a.status), ['done', 'done']);

  feed('SubagentStop', {}, 3100); // surplus: 3 stops, 2 spawns
  feed('SubagentStop', {}, 3200); // surplus
  assert.deepEqual(s.subagents.map((a) => a.status), ['done', 'done']);

  // the agent spawned after the surplus stops is the one that used to get retired
  // by them. It now survives - at the cost of its own genuine stop reading as
  // unattributable too, so the lease is what eventually closes it.
  spawn('Plan', 4000);
  feed('SubagentStop', {}, 4100); // 5 stops, 3 spawns - closes nothing
  assert.equal(s.subagentStops, 5);
  assert.equal(s.subagents.at(-1).status, 'working');
  assert.equal(inFlightSubagents(s, 4200), 1);
  assert.equal(inFlightSubagents(s, 4000 + 900_000 + 1), 0); // lease expired
});

test('applyEvent: a blocking Agent call closes on its own PostToolUse; a backgrounded one does not', () => {
  const sessions = new Map();
  const feed = (event, extra, ts) => applyEvent(sessions, one(hookEvt(event, extra, ts)));

  // backgrounded (the default): Pre and Post land in the same second, handle only
  feed('PreToolUse', { tool_name: 'Agent', tool_input: { subagent_type: 'qa-agent', description: 'bg', run_in_background: true } }, 1000);
  feed('PostToolUse', { tool_name: 'Agent', tool_input: { subagent_type: 'qa-agent', run_in_background: true } }, 1000);
  const s = sessions.get(SID);
  assert.equal(s.subagents[0].status, 'working');
  assert.equal(s.subagents[0].background, true);

  // blocking: the call does not return until the subagent is done, so Post is exact
  feed('PreToolUse', { tool_name: 'Agent', tool_input: { subagent_type: 'reviewer', description: 'fg', run_in_background: false } }, 2000);
  feed('PostToolUse', { tool_name: 'Agent', tool_input: { subagent_type: 'reviewer', run_in_background: false } }, 60_000);
  assert.equal(s.subagents[1].status, 'done');
  assert.equal(s.subagents[1].endedAt, 60_000);
  assert.equal(s.subagents[0].status, 'working'); // untouched: the Post was not its

  // an absent flag means backgrounded - that is the Agent tool's default
  feed('PreToolUse', { tool_name: 'Agent', tool_input: { subagent_type: 'planner', description: 'default' } }, 70_000);
  feed('PostToolUse', { tool_name: 'Agent', tool_input: { subagent_type: 'planner' } }, 70_000);
  assert.equal(s.subagents[2].status, 'working');
  assert.equal(s.subagents[2].background, true);
});

test('a session follows a move to an unrelated folder, not a cd inside its project', () => {
  const sessions = new Map();
  let ts = 0;
  const at = (cwd) => applyEvent(sessions, { ts: ++ts, event: 'PostToolUse', sessionId: 'mover', cwd });

  assert.equal(at('C:/code/DemoApp').project, 'DemoApp');
  at('C:/code/DemoApp/client/src'); // cd into the project
  at('C:/code/demoapp/client');
  at('C:/code'); // and up to a parent
  assert.equal(sessions.get('mover').project, 'DemoApp');
  assert.equal(sessions.get('mover').cwd, 'C:/code/DemoApp');

  at('C:/vault'); // one stray event elsewhere is not a move
  at('C:/code/DemoApp');
  at('C:/code/SideApp'); // nor is alternating with the old folder
  at('C:/code/DemoApp');
  assert.equal(sessions.get('mover').project, 'DemoApp');

  at('C:/code/SideApp/docs');
  const s = at('C:/code/SideApp'); // the second in a row moves it, to the outer folder
  assert.equal(s.project, 'SideApp');
  assert.equal(s.cwd, 'C:/code/SideApp');
  assert.equal(s.cwdNext, null);
});
