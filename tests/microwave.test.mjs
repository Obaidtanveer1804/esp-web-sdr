import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../microwave.js', import.meta.url), 'utf8');
const N = 256,
  RATE = 80e6,
  CENTER = 2437e6;

function detector(options) {
  const ctx = vm.createContext({});
  vm.runInContext(source, ctx);
  return vm.runInContext('(o) => new MicrowaveDetector(o)', ctx)(options);
}

function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function gaussian(rng) {
  return Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
}

function frame(rng, bandDb) {
  const s = new Float32Array(N);
  for (let j = 0; j < N; j++) {
    const hz = CENTER + ((j - N / 2) * RATE) / N,
      inBand = hz >= 2442e6 && hz <= 2475e6;
    s[j] = (inBand ? bandDb : -90) + 1.5 * gaussian(rng);
  }
  return s;
}

function run(d, { seconds, times, level, spanS = 0.0005, center = CENTER, rate = RATE }) {
  const rng = random(7);
  let result,
    t = 0,
    next = 0;
  for (let k = 0; t < seconds; k++) {
    t = times(k, rng);
    d.add(t, spanS, frame(rng, level(t, rng)), center, rate);
    if (t >= next) {
      result = d.evaluate();
      next = t + 0.25;
    }
  }
  return result;
}

const jittered = (k, rng) => k * 0.004 + 0.003 * rng();
const oven = (mains, duty) => (t) => ((t * mains) % 1 < duty ? -60 : -85);

test('a 50 Hz mains-gated oven is detected', () => {
  const r = run(detector(), { seconds: 3, times: jittered, level: oven(50.1, 0.5) });
  assert.equal(r.state, 'detected');
  assert.ok(Math.abs(r.frequency - 50.1) < 0.1, `${r.frequency}`);
  assert.ok(r.swingDb > 20);
  assert.ok(r.duty > 0.35 && r.duty < 0.65);
});

test('a 60 Hz oven with a short duty cycle is detected', () => {
  const r = run(detector(), { seconds: 3, times: jittered, level: oven(59.9, 0.35) });
  assert.equal(r.state, 'detected');
  assert.ok(Math.abs(r.frequency - 59.9) < 0.1, `${r.frequency}`);
});

test('bursty Wi-Fi traffic without mains timing is not an oven', () => {
  const r = run(detector(), { seconds: 3, times: jittered, level: (t, rng) => (rng() < 0.4 ? -60 : -85) });
  assert.equal(r.state, 'clear');
  assert.ok(r.coherence < 0.5, `${r.coherence}`);
});

test('a steady carrier is not an oven', () => {
  const r = run(detector(), { seconds: 3, times: jittered, level: () => -60 });
  assert.equal(r.state, 'clear');
});

test('spectra locked to the mains period are reported as unsure', () => {
  const r = run(detector(), { seconds: 3, times: (k) => k * 0.02 + 0.001, level: oven(50, 0.5) });
  assert.equal(r.state, 'unsure');
});

test('a tuning that misses the oven band is reported', () => {
  const r = run(detector(), {
    seconds: 1,
    times: jittered,
    level: oven(50, 0.5),
    center: 2412e6,
    rate: 20e6,
  });
  assert.equal(r.state, 'out-of-band');
});

test('spectra spanning several milliseconds are ignored', () => {
  const r = run(detector(), { seconds: 1, times: jittered, level: oven(50, 0.5), spanS: 0.01 });
  assert.equal(r.state, 'waiting');
  assert.equal(r.samples, 0);
});

test('detection is released once the oven stops', () => {
  const d = detector(),
    on = run(d, { seconds: 3, times: jittered, level: oven(50, 0.5) });
  assert.equal(on.state, 'detected');
  const off = run(d, { seconds: 6, times: (k, rng) => 3 + jittered(k, rng), level: () => -85 });
  assert.equal(off.state, 'clear');
});

test('a restarted stream clears old samples', () => {
  const d = detector();
  run(d, { seconds: 2, times: jittered, level: oven(50, 0.5) });
  d.add(0, 0.0005, frame(random(1), -85), CENTER, RATE);
  assert.equal(d.samples.length, 1);
  assert.equal(d.detected, false);
});

test('the panel shows idle once spectra stop arriving', () => {
  const ctx = vm.createContext({});
  vm.runInContext(source, ctx);
  const el = () => ({ dataset: {}, textContent: '' }),
    box = el(),
    label = el(),
    info = el(),
    d = vm.runInContext('(o) => new MicrowaveDetector(o)', ctx)(),
    panel = vm.runInContext('(...a) => new MicrowavePanel(...a)', ctx)(d, box, label, info);
  run(d, { seconds: 3, times: jittered, level: oven(50, 0.5) });
  panel.refresh();
  assert.equal(box.dataset.state, 'detected');
  assert.match(info.textContent, /Hz lock/);
  for (let k = 0; k < 4; k++) panel.refresh();
  assert.equal(box.dataset.state, 'idle');
  assert.equal(label.textContent, 'Select On-Chip Spectrum');
  assert.equal(info.textContent, '');
});

test('a fading oven with short bursts stays detected without flicker', () => {
  const d = detector(),
    rng = random(11),
    cycles = new Map(),
    level = (t) => {
      const cycle = Math.floor(t * 50);
      if (!cycles.has(cycle)) cycles.set(cycle, { skip: rng() < 0.3, fade: 30 * rng() });
      const { skip, fade } = cycles.get(cycle);
      if (rng() < 0.1) return -60;
      return !skip && (t * 50) % 1 < 0.22 ? -50 - fade : -85;
    };
  const states = [];
  let t = 0,
    next = 0;
  for (let k = 0; t < 20; k++) {
    t = jittered(k, rng);
    d.add(t, 0.0005, frame(rng, level(t)), CENTER, RATE);
    if (t >= next) {
      states.push(d.evaluate().state);
      next = t + 0.25;
    }
  }
  const first = states.indexOf('detected');
  assert.ok(first >= 0 && first < 16, `${first}`);
  assert.ok(
    states.slice(first).every((s) => s === 'detected'),
    states.join(' '),
  );
});

test('sparse Wi-Fi beacons are not an oven', () => {
  const r = run(detector(), { seconds: 10, times: jittered, level: (t, rng) => (rng() < 0.05 ? -60 : -85) });
  assert.equal(r.state, 'clear');
});
