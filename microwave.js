'use strict';
const MICROWAVE_DEFAULTS = Object.freeze({
  bandHz: [2442e6, 2475e6],
  mainsHz: [50, 60],
  mainsToleranceHz: 0.3,
  searchStepHz: 0.05,
  windowS: 2,
  maxSpanS: 0.004,
  dcGuardBins: 2,
  minSamples: 80,
  minSwingDb: 6,
  enterLock: 0.6,
  holdLock: 0.35,
  maxPhaseBias: 0.5,
  dutyRange: [0.05, 0.9],
  levelQuantiles: [0.1, 0.98],
  confirm: 2,
  release: 3,
});

function quantile(sorted, q) {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];
}

function bandBins(n, centerHz, rate, bandHz, dcGuard) {
  const binHz = rate / n,
    lo = Math.max(0, Math.ceil((bandHz[0] - centerHz) / binHz + n / 2)),
    hi = Math.min(n - 1, Math.floor((bandHz[1] - centerHz) / binHz + n / 2)),
    bins = [];
  for (let j = lo; j <= hi; j++) if (Math.abs(j - n / 2) > dcGuard) bins.push(j);
  return bins;
}

function bandPowerDb(spectrum, bins) {
  let sum = 0;
  for (const j of bins) sum += 10 ** (spectrum[j] / 10);
  return 10 * Math.log10(sum / bins.length);
}

function idealLock(duty) {
  const spread = Math.sqrt(duty * (1 - duty));
  return spread > 0 ? (Math.SQRT2 * Math.sin(Math.PI * duty)) / (Math.PI * spread) : 1;
}

function mainsLock(samples, frequency) {
  const w = 2 * Math.PI * frequency,
    mean = samples.reduce((a, s) => a + s.on, 0) / samples.length;
  let re = 0,
    im = 0,
    energy = 0,
    biasRe = 0,
    biasIm = 0;
  for (const { t, on } of samples) {
    const d = on - mean,
      c = Math.cos(w * t),
      s = Math.sin(w * t);
    re += d * c;
    im -= d * s;
    energy += d * d;
    biasRe += c;
    biasIm -= s;
  }
  const n = samples.length;
  return {
    frequency,
    coherence: energy > 0 ? Math.min(1, (Math.SQRT2 * Math.hypot(re, im)) / Math.sqrt(n * energy)) : 0,
    phaseBias: Math.hypot(biasRe, biasIm) / n,
  };
}

function bestMainsLock(samples, o) {
  let best = { frequency: o.mainsHz[0], coherence: 0 },
    phaseBias = 0;
  for (const mains of o.mainsHz)
    for (let f = mains - o.mainsToleranceHz; f <= mains + o.mainsToleranceHz + 1e-9; f += o.searchStepHz) {
      const lock = mainsLock(samples, f);
      phaseBias = Math.max(phaseBias, lock.phaseBias);
      if (lock.coherence > best.coherence) best = lock;
    }
  return { ...best, phaseBias };
}

class MicrowaveDetector {
  constructor(options = {}) {
    this.options = { ...MICROWAVE_DEFAULTS, ...options };
    this.reset();
  }

  reset() {
    this.received = 0;
    this.samples = [];
    this.binCache = { key: '', bins: [] };
    this.inBand = true;
    this.hits = 0;
    this.misses = 0;
    this.detected = false;
  }

  bins(n, centerHz, rate) {
    const key = `${n}/${centerHz}/${rate}`;
    if (this.binCache.key !== key) {
      const o = this.options;
      this.binCache = { key, bins: bandBins(n, centerHz, rate, o.bandHz, o.dcGuardBins) };
    }
    return this.binCache.bins;
  }

  add(t, spanS, spectrum, centerHz, rate) {
    const o = this.options,
      last = this.samples[this.samples.length - 1];
    if (last && t < last.t) this.reset();
    this.received++;
    const bins = this.bins(spectrum.length, centerHz, rate);
    this.inBand = bins.length > 0;
    if (!this.inBand || spanS > o.maxSpanS) return;
    this.samples.push({ t: t + spanS / 2, p: bandPowerDb(spectrum, bins) });
    const oldest = t - o.windowS;
    let drop = 0;
    while (drop < this.samples.length && this.samples[drop].t < oldest) drop++;
    if (drop) this.samples.splice(0, drop);
  }

  measure() {
    const o = this.options,
      levels = this.samples.map((s) => s.p).sort((a, b) => a - b),
      low = quantile(levels, o.levelQuantiles[0]),
      high = quantile(levels, o.levelQuantiles[1]),
      threshold = (low + high) / 2,
      states = this.samples.map(({ t, p }) => ({ t, on: p > threshold ? 1 : 0 })),
      duty = states.reduce((a, s) => a + s.on, 0) / states.length,
      lock = bestMainsLock(states, o);
    return {
      ...lock,
      lock: Math.min(1, lock.coherence / idealLock(duty)),
      swingDb: high - low,
      levelDb: high,
      duty,
      samples: levels.length,
    };
  }

  matches(m) {
    const o = this.options;
    return (
      m.swingDb >= o.minSwingDb &&
      m.lock >= (this.detected ? o.holdLock : o.enterLock) &&
      m.phaseBias <= o.maxPhaseBias &&
      m.duty >= o.dutyRange[0] &&
      m.duty <= o.dutyRange[1]
    );
  }

  evaluate() {
    const o = this.options;
    if (!this.inBand) return { state: 'out-of-band' };
    if (this.samples.length < o.minSamples) return { state: 'waiting', samples: this.samples.length };
    const m = this.measure();
    if (this.matches(m)) {
      this.misses = 0;
      if (++this.hits >= o.confirm) this.detected = true;
    } else {
      this.hits = 0;
      if (++this.misses >= o.release) this.detected = false;
    }
    if (!this.detected && m.phaseBias > o.maxPhaseBias) return { state: 'unsure', ...m };
    return { state: this.detected ? 'detected' : 'clear', ...m };
  }
}

const MICROWAVE_LABELS = Object.freeze({
  idle: 'Select On-Chip Spectrum',
  'out-of-band': 'Tune to cover 2442–2475 MHz',
  waiting: 'Collecting spectra…',
  unsure: 'Spectrum timing too regular',
  clear: 'No microwave oven',
  detected: 'Microwave oven detected',
});

class MicrowavePanel {
  constructor(detector, box, label, info, { periodMs = 250, idleTicks = 4 } = {}) {
    Object.assign(this, { detector, box, label, info, periodMs, idleTicks });
    this.seen = 0;
    this.quiet = idleTicks;
  }

  start() {
    this.show({ state: 'idle' });
    this.timer = setInterval(() => this.refresh(), this.periodMs);
  }

  stop() {
    clearInterval(this.timer);
  }

  refresh() {
    const received = this.detector.received;
    this.quiet = received === this.seen ? this.quiet + 1 : 0;
    this.seen = received;
    this.show(this.quiet >= this.idleTicks ? { state: 'idle' } : this.detector.evaluate());
  }

  show(result) {
    this.box.dataset.state = result.state;
    this.label.textContent = MICROWAVE_LABELS[result.state];
    this.info.textContent =
      'lock' in result
        ? `${result.frequency.toFixed(2)} Hz lock ${Math.round(result.lock * 100)} % · swing ${result.swingDb.toFixed(1)} dB · duty ${Math.round(result.duty * 100)} %`
        : '';
  }
}
