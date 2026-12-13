'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EnergyEndpoint } = require('../src/hardware-audio-endpoint');
const frame = (rms, samples = 320) => Float32Array.from({ length: samples }, (_, i) => i % 2 ? rms : -rms);
function ready(options) { const endpoint = new EnergyEndpoint(options); for (let i = 0; i < 100; i++) endpoint.learn(frame(0.0015)); return endpoint; }
function feed(endpoint, rms, ms, options) { const out = []; for (let i = 0; i < ms / 20; i++) { const value = endpoint.accept(frame(rms), options); if (value) out.push(value); } return out; }
function coloredFrames() {
  let seed = 217, prior = 0;
  return rms => {
    const data = new Float32Array(320); let sum = 0, squares = 0;
    for (let i = 0; i < data.length; i++) { seed = (1664525 * seed + 1013904223) >>> 0; prior = 0.95 * prior + (seed / 4294967296 * 2 - 1); data[i] = prior; sum += data[i]; }
    const mean = sum / data.length;
    for (const value of data) squares += (value - mean) ** 2;
    const gain = rms / Math.sqrt(squares / data.length);
    return data.map(value => (value - mean) * gain);
  };
}

test('energy cannot wake or emit while unarmed; wake-name-sized bursts do not redefine background', () => {
  const endpoint = ready(), noise = endpoint.diagnostics().noiseRms;
  assert.equal(endpoint.accept(frame(0.1, 32000)), null);
  for (let i = 0; i < 180; i++) endpoint.learn(frame(0.03));
  assert(endpoint.diagnostics().noiseRms < noise * 1.1);
  assert.equal(endpoint.diagnostics().candidateSamples, 0);
});

test('awake low-level speech endpoints with leading/tail audio and no PCM gain', () => {
  const endpoint = ready(); endpoint.arm(frame(0.0015, 4800));
  assert.deepEqual(feed(endpoint, 0.0015, 300), []);
  assert.deepEqual(feed(endpoint, 0.005, 1200), []);
  const output = feed(endpoint, 0.0015, 800);
  assert.equal(output.length, 1); assert.equal(output[0].reason, 'silence');
  assert.equal(output[0].durationMs, 1700); assert.equal(output[0].voicedMs, 1200);
  assert.equal(output[0].samples[4800], Math.fround(-0.005));
  assert.equal(endpoint.diagnostics().candidateSamples, 0);
  assert.deepEqual(feed(endpoint, 0.0015, 2000), []);
});

test('steady noise, one knock, repeated short knocks and wake-name pre-roll alone never emit', () => {
  const endpoint = ready(); endpoint.arm(frame(0.04, 4800));
  assert.deepEqual(feed(endpoint, 0.0015, 1000), []);
  assert.deepEqual(feed(endpoint, 0.08, 20), []);
  assert.deepEqual(feed(endpoint, 0.0015, 1200), []);
  for (let i = 0; i < 8; i++) { assert.deepEqual(feed(endpoint, 0.08, 20), []); assert.deepEqual(feed(endpoint, 0.0015, 80), []); }
  assert.deepEqual(feed(endpoint, 0.0015, 1000), []);
});

test('short pauses stay in one candidate and onset tolerates a bounded brief dip', () => {
  const endpoint = ready(); endpoint.arm();
  feed(endpoint, 0.005, 100); feed(endpoint, 0.0015, 40); feed(endpoint, 0.005, 100);
  assert.equal(endpoint.diagnostics().state, 'speech');
  feed(endpoint, 0.0015, 400); feed(endpoint, 0.005, 500);
  assert.equal(feed(endpoint, 0.0015, 800).length, 1);
});

test('maximum length is bounded and sustained noise cannot retrigger before quiet rearm', () => {
  const endpoint = ready({ maxMs: 1000 }); endpoint.arm();
  const output = feed(endpoint, 0.02, 4000);
  assert.equal(output.length, 1); assert.equal(output[0].samples.length, 16000);
  assert.equal(output[0].reason, 'max-length'); assert.equal(endpoint.diagnostics().state, 'rearm');
  endpoint.discard(); assert.equal(endpoint.diagnostics().state, 'rearm');
  assert.deepEqual(feed(endpoint, 0.02, 2000), []);
  feed(endpoint, 0.0015, 800); assert.equal(endpoint.diagnostics().state, 'idle');
  feed(endpoint, 0.005, 300); assert.equal(feed(endpoint, 0.0015, 800).length, 1);
});

test('reset/consume erase candidates and no old pre-roll leaks into a second sentence', () => {
  const endpoint = ready(); endpoint.arm(); feed(endpoint, 0.02, 400);
  endpoint.discard(); assert(endpoint.candidate.every(value => value === 0)); assert(endpoint.preRoll.every(value => value === 0));
  feed(endpoint, 0.005, 400); const output = feed(endpoint, 0.0015, 800);
  assert.equal(output.length, 1); assert(output[0].samples.every(value => Math.abs(value) < 0.006));
  feed(endpoint, 0.02, 400); endpoint.reset({ preserveNoise: true });
  assert.equal(endpoint.diagnostics().armed, false); assert.equal(endpoint.diagnostics().noiseReady, true);
  assert(endpoint.candidate.every(value => value === 0)); assert(endpoint.frame.every(value => value === 0));
  endpoint.reset(); assert.equal(endpoint.diagnostics().noiseRms, null);
  assert.equal(endpoint.diagnostics().releaseWindowMs, 0);
  assert.equal(endpoint.diagnostics().quietFraction, null);
});

test('colored fluctuating ambient releases in a bounded evidence window instead of waiting for max length', () => {
  const colored = coloredFrames(), endpoint = new EnergyEndpoint();
  for (let i = 0; i < 100; i++) endpoint.learn(colored(0.00133));
  endpoint.arm();
  for (let i = 0; i < 11; i++) assert.equal(endpoint.accept(colored(0.008)), null);
  const output = [];
  for (let i = 0; i < 150; i++) { const result = endpoint.accept(colored(i % 8 === 7 ? 0.0021 : 0.00155)); if (result) output.push({ ...result, tailMs: (i + 1) * 20 }); }
  assert.equal(output.length, 1); assert.equal(output[0].reason, 'silence');
  assert(output[0].tailMs <= 800); assert.equal(output[0].releaseWindowMs, 800);
  assert(output[0].quietFraction >= 0.8); assert(output[0].longestHighRunMs < 60);
  assert.equal(endpoint.diagnostics().state, 'idle');
});

test('recurring sustained high-energy runs and insufficient quiet occupancy prevent premature release', () => {
  const endpoint = ready(); endpoint.arm(); feed(endpoint, 0.005, 600);
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(feed(endpoint, 0.0015, 600), []);
    assert.deepEqual(feed(endpoint, 0.005, 100), []);
  }
  assert.equal(feed(endpoint, 0.0015, 800).length, 1);
  const partial = new EnergyEndpoint();
  for (let i = 0; i < 100; i++) partial.learn(frame(0.00133));
  partial.arm(); feed(partial, 0.008, 220);
  for (let i = 0; i < 150; i++) assert.equal(partial.accept(frame(i % 10 < 3 ? 0.0021 : 0.00155)), null);
  assert.equal(partial.diagnostics().state, 'speech');
  assert(partial.diagnostics().quietFraction < 0.8);
});

test('max-length rearm accepts fluctuating quiet evidence without repeated ambient submissions', () => {
  const endpoint = new EnergyEndpoint({ maxMs: 1000 });
  for (let i = 0; i < 100; i++) endpoint.learn(frame(0.00133));
  endpoint.arm(); const initial = feed(endpoint, 0.008, 1000);
  assert.equal(initial.length, 1); assert.equal(initial[0].reason, 'max-length');
  const output = [];
  for (let i = 0; i < 500; i++) { const result = endpoint.accept(frame(i % 8 === 7 ? 0.0021 : 0.00155)); if (result) output.push(result); }
  assert.deepEqual(output, []); assert.equal(endpoint.diagnostics().state, 'idle');
  assert.equal(endpoint.diagnostics().candidateSamples, 0);
});

test('sample clocks ignore delivery timing, subframe feeds work and DC alone is not onset', () => {
  const dc = ready(); dc.arm();
  for (let i = 0; i < 100; i++) assert.equal(dc.accept(new Float32Array(320).fill(0.1)), null);
  const endpoint = ready(); endpoint.arm();
  for (let i = 0; i < 20; i++) assert.equal(endpoint.accept(frame(0.005, 160)), null);
  const output = feed(endpoint, 0.0015, 800); assert.equal(output.length, 1);
  assert.equal(output[0].voicedMs, 200);
});

test('background follows a slow quiet drift; configuration and nonfinite samples are bounded', () => {
  const endpoint = ready(); endpoint.arm();
  for (let i = 0; i < 1000; i++) assert.equal(endpoint.accept(frame(0.0015 + i * 0.0000003)), null);
  assert(endpoint.diagnostics().noiseRms > 0.0015);
  assert(endpoint.diagnostics().candidateSamples <= endpoint.diagnostics().maxSamples);
  assert.throws(() => new EnergyEndpoint({ maxMs: 60000 }), /CONFIG/);
  assert.throws(() => new EnergyEndpoint({ startDb: 3, endDb: 3 }), /CONFIG/);
  assert.throws(() => endpoint.accept(new Float32Array([NaN])), /PCM/);
});

test('cold awake speech cannot emit from uncalibrated noise or its following silence', () => {
  const endpoint = new EnergyEndpoint(); endpoint.arm();
  assert.deepEqual(feed(endpoint, 0.005, 400), []);
  assert.deepEqual(feed(endpoint, 0.0015, 1600), []);
  assert.equal(endpoint.diagnostics().candidateSamples, 0);
});

test('stuck neural speech cannot block energy silence or quiet rearm and cannot train the noise floor', () => {
  const neural = { neuralSpeech: true }, endpoint = ready({ maxMs: 2000 }); endpoint.arm();
  assert.equal(feed(endpoint, 0.02, 2200, neural).length, 1);
  assert.equal(endpoint.diagnostics().state, 'rearm');
  assert.deepEqual(feed(endpoint, 0.02, 1000, neural), []);
  feed(endpoint, 0.0015, 800, neural); assert.equal(endpoint.diagnostics().state, 'idle');
  feed(endpoint, 0.005, 300, neural);
  const output = feed(endpoint, 0.0015, 800, neural);
  assert.equal(output.length, 1); assert.equal(output[0].reason, 'silence');
  assert.equal(endpoint.diagnostics().noiseRms, output[0].noiseRms);
  const cold = new EnergyEndpoint(); cold.arm(); feed(cold, 0.005, 1000, neural);
  assert.equal(cold.diagnostics().noiseReady, false);
  assert.equal(cold.diagnostics().candidateSamples, 0);
});
