import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';

const dir = await mkdtemp(join(tmpdir(), 'gipny-disguise-'));
await build({ configFile: false, logLevel: 'silent', build: {
  outDir: dir, emptyOutDir: false,
  lib: { entry: 'tests/voice-disguise-entry.ts', formats: ['es'], fileName: () => 'entry.mjs' },
} });
const ui = await import(pathToFileURL(join(dir, 'entry.mjs')).href);
after(async () => { await rm(dir, { recursive: true, force: true }); });

const frame = (hz) => Int16Array.from({ length: 2000 }, (_, i) =>
  Math.round(14000 * Math.sin(2 * Math.PI * hz * i / 8000)));

test('live voice disguise is deterministic, bounded, and changes every call', () => {
  const voice = frame(220);
  const first = new ui.VoiceDisguise().process(voice);
  const second = new ui.VoiceDisguise().process(voice);
  assert.equal(first.length, voice.length, 'a frame stays the same length');
  assert.deepEqual(first, second, 'the same voice is disguised the same way');
  assert.notDeepEqual(first, voice, 'the stream is actually altered');
  for (const sample of first) assert.ok(Number.isInteger(sample) && sample >= -32768 && sample <= 32767);
  const crossings = samples => samples.reduce((count, value, i) => count + (i && Math.sign(value) !== Math.sign(samples[i - 1]) ? 1 : 0), 0);
  assert.ok(crossings(first) < crossings(voice), 'the pitch is shifted down');
  assert.ok([...new ui.VoiceDisguise().process(new Int16Array(2000))].every(v => v === 0),
    'silence stays silent');
});

test('voice disguise keeps state across frames without gaps', () => {
  const disguise = new ui.VoiceDisguise();
  const voice = frame(180);
  const a = disguise.process(voice);
  const b = disguise.process(voice);
  assert.equal(b.length, voice.length);
  assert.notDeepEqual(a, b, 'successive frames continue the same stream');
  assert.ok(a.some(v => v !== 0) && b.some(v => v !== 0));
});
