import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTranscriptReader, readUsage, usageOf } from '../lib/transcript.js';
import { createAgentTracker } from '../lib/agents.js';
import { fmtTokens } from '../public/js/fmt.js';

function withDir(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'orrerium-tx-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// one transcript line the way Claude Code writes an assistant content block
const asst = (id, input, output, cacheRead = 0, cacheWrite = 0, extra = {}) => `${JSON.stringify({
  type: 'assistant',
  uuid: `u-${id}-${Math.random()}`,
  message: {
    id,
    model: 'claude-test',
    content: [{ type: 'text', text: 'secret reply text' }],
    usage: {
      input_tokens: input, output_tokens: output,
      cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite,
    },
    ...extra,
  },
})}\n`;
const user = (text) => `${JSON.stringify({ type: 'user', message: { content: text } })}\n`;

test('usageOf: only assistant lines with a usage block count', () => {
  assert.equal(usageOf(user('the word "usage" in a prompt')), null);
  assert.equal(usageOf('{"type":"assistant","message":{"usage":'), null); // torn
  assert.equal(usageOf(asst('m', 1, 2, 3, 4, { model: '<synthetic>' })), null);
  assert.deepEqual(usageOf(asst('m1', 1, 2, 3, 4)), {
    id: 'm1', tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
  });
});

test('readUsage: a message split over several lines counts once', () => withDir((dir) => {
  const file = path.join(dir, 't.jsonl');
  writeFileSync(file, asst('m1', 10, 50, 1000, 20) + asst('m1', 10, 50, 1000, 20) + user('hi') + asst('m2', 3, 7));
  const got = readUsage(file);
  assert.deepEqual(got.tokens, { input: 13, output: 57, cacheRead: 1000, cacheWrite: 20 });
  assert.equal(got.offset, readFileSync(file).length);
}));

test('readUsage: a later line of the same message adds only what grew', () => withDir((dir) => {
  const file = path.join(dir, 't.jsonl');
  writeFileSync(file, asst('m1', 10, 1) + asst('m1', 10, 400));
  assert.deepEqual(readUsage(file).tokens, { input: 10, output: 400, cacheRead: 0, cacheWrite: 0 });
}));

test('readUsage: resumes from an offset and leaves a half-written line for next time', () => withDir((dir) => {
  const file = path.join(dir, 't.jsonl');
  const seen = new Map();
  const second = asst('m2', 2, 20);
  writeFileSync(file, asst('m1', 1, 10) + second.slice(0, 40));
  const a = readUsage(file, 0, seen);
  assert.equal(a.tokens.output, 10);
  appendFileSync(file, second.slice(40));
  const b = readUsage(file, a.offset, seen);
  assert.deepEqual(b.tokens, { input: 2, output: 20, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(readUsage(file, b.offset, seen).tokens, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
}));

test('readUsage: lines larger than a read chunk, a shrunken file, a missing file', () => withDir((dir) => {
  const file = path.join(dir, 't.jsonl');
  writeFileSync(file, user('é'.repeat(900_000)) + asst('m1', 1, 2) + user('x'.repeat(1_200_000)) + asst('m2', 3, 4));
  const got = readUsage(file);
  assert.deepEqual(got.tokens, { input: 4, output: 6, cacheRead: 0, cacheWrite: 0 });
  writeFileSync(file, asst('m9', 5, 5)); // replaced by something shorter: start over
  assert.equal(readUsage(file, got.offset).tokens.output, 5);
  assert.deepEqual(readUsage(path.join(dir, 'nope.jsonl'), 7), {
    offset: 7, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
}));

test('reader: includes subagent transcripts, reports moved offsets, restores them', () => withDir((dir) => {
  const main = path.join(dir, 'projects', 'p', 'sess.jsonl');
  const subDir = path.join(dir, 'projects', 'p', 'sess', 'subagents');
  mkdirSync(subDir, { recursive: true });
  writeFileSync(main, asst('m1', 1, 100));
  writeFileSync(path.join(subDir, 'agent-a1.jsonl'), asst('s1', 2, 200));

  const reader = createTranscriptReader({ roots: [dir] });
  const first = reader.read('sess', main);
  assert.deepEqual(first.tokens, { input: 3, output: 300, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(Object.keys(first.tx).sort(), ['', 'agent-a1']);
  assert.equal(reader.read('sess', main), null); // nothing new

  appendFileSync(path.join(subDir, 'agent-a1.jsonl'), asst('s2', 4, 40));
  // a hook fired inside the subagent may name the subagent's own file
  const second = reader.read('sess', path.join(subDir, 'agent-a1.jsonl'));
  assert.deepEqual(second.tokens, { input: 4, output: 40, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(Object.keys(second.tx), ['agent-a1']);

  // "restart": a new reader resumes from the logged offsets, counting nothing twice
  const again = createTranscriptReader({ roots: [dir] });
  again.restore('sess', first.tx);
  again.restore('sess', second.tx);
  assert.equal(again.read('sess', main), null);
}));

test('reader: refuses paths outside its roots, relative paths and non-jsonl files', () => withDir((dir) => {
  const inside = path.join(dir, 'claude');
  mkdirSync(inside);
  const outside = path.join(dir, 'elsewhere.jsonl');
  writeFileSync(outside, asst('m1', 1, 1));
  writeFileSync(path.join(inside, 'notes.txt'), asst('m1', 1, 1));
  const reader = createTranscriptReader({ roots: [inside] });
  assert.equal(reader.read('s', outside), null);
  assert.equal(reader.read('s', path.join(inside, '..', 'elsewhere.jsonl')), null);
  assert.equal(reader.read('s', path.join(inside, 'notes.txt')), null);
  assert.equal(reader.read('s', 'relative.jsonl'), null);
  assert.equal(reader.read('s', undefined), null);
  assert.equal(createTranscriptReader().read('s', outside), null); // no roots, no reads
}));

test('tracker: books transcript tokens on the event, logs offsets, survives a restart', () => withDir((dir) => {
  const claude = path.join(dir, 'claude');
  const dataDir = path.join(dir, 'data');
  const transcript = path.join(claude, 'projects', 'p', 'sess-1.jsonl');
  mkdirSync(path.dirname(transcript), { recursive: true });
  writeFileSync(transcript, asst('m1', 5, 50, 500, 5));
  const NOW = Date.UTC(2026, 9, 12, 12);
  const hook = (event) => ({
    hook_event_name: event, session_id: 'sess-1', cwd: '/repo', transcript_path: transcript,
  });

  const t1 = createAgentTracker({ dataDir, now: () => NOW, transcripts: createTranscriptReader({ roots: [claude] }) });
  const [evt] = t1.record(hook('Stop'));
  assert.deepEqual(evt.tokens, { input: 5, output: 50, cacheRead: 500, cacheWrite: 5 });
  assert.ok(evt.tx[''] > 0);
  assert.equal(JSON.stringify(evt).includes('secret reply text'), false);
  assert.equal(t1.record(hook('UserPromptSubmit'))[0].tokens, undefined); // nothing appended

  appendFileSync(transcript, asst('m2', 1, 10));
  const t2 = createAgentTracker({ dataDir, now: () => NOW, transcripts: createTranscriptReader({ roots: [claude] }) });
  t2.replayToday();
  t2.restoreTranscripts([evt]);
  t2.record(hook('Stop'));
  assert.deepEqual(t2.snapshot().sessions[0].tokens, { input: 6, output: 60, cacheRead: 500, cacheWrite: 5 });

  // other sources never have their transcript_path opened
  const t3 = createAgentTracker({ dataDir: null, now: () => NOW, transcripts: createTranscriptReader({ roots: [claude] }) });
  assert.equal(t3.record({ ...hook('AfterAgent'), session_id: 'g' }, 'gemini-cli')[0].tokens, undefined);
}));

test('tracker: a generic-shape client reports its own token deltas', () => {
  const tracker = createAgentTracker({ dataDir: null });
  tracker.record({ event: 'Stop', sessionId: 'run-1', tokens: { input: 10, output: 20.9, cacheRead: -5, bogus: 9 } }, 'my-tool');
  tracker.record({ event: 'Stop', sessionId: 'run-1', tokens: { output: 5 } }, 'my-tool');
  tracker.record({ event: 'Stop', sessionId: 'run-1', tokens: 'lots' }, 'my-tool');
  assert.deepEqual(tracker.snapshot().sessions[0].tokens, { input: 10, output: 25, cacheRead: 0, cacheWrite: 0 });
});

test('fmtTokens: compact, with one decimal under 100 of a unit', () => {
  assert.deepEqual(
    [0, 940, 1000, 12_340, 123_456, 999_499, 999_500, 4_100_000, 2_500_000_000].map(fmtTokens),
    ['0', '940', '1k', '12.3k', '123k', '999k', '1M', '4.1M', '2.5B'],
  );
});
