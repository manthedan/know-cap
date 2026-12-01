/**
 * Procedural sound for the on-call game — every cue is synthesised with WebAudio, no assets.
 * Traffic ticks walk a pentatonic scale so a healthy system literally sounds in tune; an outage
 * detunes the bed and drives the pulse.
 */
const PENTA = [0, 3, 5, 7, 10, 12, 15, 17];
const midi = (n) => 440 * 2 ** ((n - 69) / 12);

export class Sound {
  constructor() {
    this.ctx = null;
    this.muted = false;
    this.volume = 0.7;
    this.tension = 0; // 0 calm .. 1 everything is on fire
    this.lastBlip = 0;
    this.step = 0;
    this.bedTimer = null;
  }

  /** Must be called from a user gesture. Safe to call repeatedly. */
  unlock() {
    if (this.ctx) {
      if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {});
      return;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try {
      this.ctx = new AC();
    } catch {
      return;
    }
    this.master = this.ctx.createGain();
    this.master.gain.value = this.muted ? 0 : this.volume;
    const comp = this.ctx.createDynamicsCompressor();
    comp.threshold.value = -16;
    comp.ratio.value = 5;
    this.master.connect(comp).connect(this.ctx.destination);
    this.sfx = this.ctx.createGain();
    this.sfx.gain.value = 0.9;
    this.sfx.connect(this.master);
    this.bed = this.ctx.createGain();
    this.bed.gain.value = 0;
    this.bedFilter = this.ctx.createBiquadFilter();
    this.bedFilter.type = "lowpass";
    this.bedFilter.frequency.value = 420;
    this.bed.connect(this.bedFilter).connect(this.master);
  }

  setMuted(m) {
    this.muted = m;
    if (this.master) this.master.gain.setTargetAtTime(m ? 0 : this.volume, this.ctx.currentTime, 0.02);
  }

  get now() {
    return this.ctx ? this.ctx.currentTime : 0;
  }

  /** One enveloped oscillator voice. */
  tone({ f = 440, f2 = null, type = "sine", t = 0, dur = 0.12, gain = 0.2, attack = 0.004, out = null, detune = 0 }) {
    if (!this.ctx || this.muted) return;
    const at = this.now + t;
    const o = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(f, at);
    if (f2) o.frequency.exponentialRampToValueAtTime(Math.max(20, f2), at + dur);
    o.detune.value = detune;
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(gain, at + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    o.connect(g).connect(out || this.sfx);
    o.start(at);
    o.stop(at + dur + 0.03);
  }

  noise({ t = 0, dur = 0.2, gain = 0.2, freq = 1200, q = 0.8, type = "bandpass", sweep = null }) {
    if (!this.ctx || this.muted) return;
    const at = this.now + t;
    const len = Math.max(1, Math.floor(this.ctx.sampleRate * dur));
    const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const flt = this.ctx.createBiquadFilter();
    flt.type = type;
    flt.frequency.setValueAtTime(freq, at);
    if (sweep) flt.frequency.exponentialRampToValueAtTime(sweep, at + dur);
    flt.Q.value = q;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(gain, at);
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    src.connect(flt).connect(g).connect(this.sfx);
    src.start(at);
  }

  /* ───────── cues ───────── */

  /** A packet landing. Rate-limited; pitch climbs with the hop index. */
  blip(kind = "ok", hop = 0) {
    if (!this.ctx || this.muted) return;
    const t = performance.now();
    if (t - this.lastBlip < 70) return;
    this.lastBlip = t;
    if (kind === "fail") return this.tone({ f: 150, f2: 90, type: "square", dur: 0.11, gain: 0.07 });
    if (kind === "shed") return this.tone({ f: 520, f2: 400, type: "triangle", dur: 0.07, gain: 0.045 });
    const note = 72 + PENTA[(hop + this.step) % PENTA.length];
    this.tone({ f: midi(note), type: "sine", dur: 0.09, gain: 0.035 });
  }

  click() { this.tone({ f: 1400, f2: 900, type: "triangle", dur: 0.04, gain: 0.08 }); }
  pick() { this.tone({ f: 500, f2: 760, type: "triangle", dur: 0.07, gain: 0.1 }); }
  drop() {
    this.tone({ f: 220, f2: 110, type: "sine", dur: 0.16, gain: 0.28 });
    this.noise({ dur: 0.08, gain: 0.12, freq: 2400 });
    this.tone({ f: 300, f2: 900, type: "sawtooth", t: 0.05, dur: 0.3, gain: 0.04 });
  }
  wrong() {
    this.tone({ f: 190, f2: 120, type: "square", dur: 0.18, gain: 0.12 });
    this.tone({ f: 140, f2: 90, type: "square", t: 0.12, dur: 0.22, gain: 0.12 });
  }
  poor() { this.tone({ f: 260, type: "square", dur: 0.06, gain: 0.07 }); this.tone({ f: 260, type: "square", t: 0.09, dur: 0.06, gain: 0.07 }); }
  deployed() {
    [0, 7, 12].forEach((n, i) => this.tone({ f: midi(69 + n), type: "triangle", t: i * 0.06, dur: 0.22, gain: 0.13 }));
    this.noise({ dur: 0.05, gain: 0.08, freq: 5000 });
  }
  dud() { this.tone({ f: 330, f2: 196, type: "sawtooth", dur: 0.5, gain: 0.07 }); }
  /** The pager going off: three urgent two-tone chirps. */
  page() {
    for (let i = 0; i < 3; i++) {
      this.tone({ f: 1318, type: "square", t: i * 0.17, dur: 0.07, gain: 0.09 });
      this.tone({ f: 988, type: "square", t: i * 0.17 + 0.075, dur: 0.07, gain: 0.09 });
    }
  }
  radar() { this.tone({ f: 880, f2: 1320, type: "sine", dur: 0.25, gain: 0.06 }); this.tone({ f: 1320, type: "sine", t: 0.22, dur: 0.3, gain: 0.04 }); }
  defended(combo = 1) {
    const root = 64 + Math.min(7, combo - 1) * 2;
    [0, 4, 7, 12].forEach((n, i) => this.tone({ f: midi(root + n), type: "triangle", t: i * 0.055, dur: 0.3, gain: 0.14 }));
    this.noise({ dur: 0.25, gain: 0.06, freq: 6000, type: "highpass" });
  }
  breach() {
    this.tone({ f: 90, f2: 34, type: "sine", dur: 0.7, gain: 0.5 });
    this.tone({ f: 420, f2: 60, type: "sawtooth", dur: 0.55, gain: 0.16 });
    this.noise({ dur: 0.5, gain: 0.3, freq: 900, sweep: 120, type: "lowpass" });
  }
  rollback() {
    this.tone({ f: 900, f2: 300, type: "triangle", dur: 0.22, gain: 0.12 });
    [7, 4, 0, 12].forEach((n, i) => this.tone({ f: midi(64 + n), type: "sine", t: 0.16 + i * 0.06, dur: 0.3, gain: 0.11 }));
  }
  mitigated() { [0, 5, 9, 12, 16].forEach((n, i) => this.tone({ f: midi(60 + n), type: "sine", t: i * 0.07, dur: 0.5, gain: 0.11 })); }
  storm() {
    this.tone({ f: 300, f2: 900, type: "sawtooth", dur: 0.7, gain: 0.1 });
    this.tone({ f: 900, f2: 300, type: "sawtooth", t: 0.7, dur: 0.7, gain: 0.1 });
    this.noise({ dur: 1.4, gain: 0.08, freq: 400, sweep: 3000 });
  }
  win() { [0, 4, 7, 12, 16, 19, 24].forEach((n, i) => this.tone({ f: midi(60 + n), type: "triangle", t: i * 0.09, dur: 0.6, gain: 0.13 })); }
  lose() { [12, 8, 5, 1, 0].forEach((n, i) => this.tone({ f: midi(45 + n), type: "sawtooth", t: i * 0.2, dur: 0.6, gain: 0.1 })); this.noise({ t: 0.9, dur: 1.2, gain: 0.2, freq: 300, sweep: 60, type: "lowpass" }); }
  star(i = 0) { this.tone({ f: midi(76 + i * 4), type: "triangle", dur: 0.35, gain: 0.14 }); }

  /* ───────── the bed: a slow pulse that tightens as the shift goes wrong ───────── */
  startBed() {
    if (!this.ctx || this.bedTimer) return;
    this.bed.gain.setTargetAtTime(0.5, this.now, 0.6);
    const tick = () => {
      if (!this.ctx) return;
      const s = this.step++;
      const tense = this.tension;
      const root = tense > 0.6 ? 37 : 38; // drops a semitone when things are bad
      const pattern = tense > 0.3 ? [0, 0, 12, 0, 3, 0, 12, 10] : [0, null, null, 7, null, null, 3, null];
      const n = pattern[s % pattern.length];
      this.bedFilter.frequency.setTargetAtTime(300 + tense * 1500, this.now, 0.2);
      if (n !== null) this.tone({ f: midi(root + n), type: "sawtooth", dur: 0.32, gain: 0.11 + tense * 0.05, out: this.bed, attack: 0.02 });
      if (s % 8 === 0) this.tone({ f: midi(root + 24 + (tense > 0.6 ? 6 : 7)), type: "sine", dur: 1.6, gain: 0.035, out: this.bed, attack: 0.3 });
      if (tense > 0.3 && s % 2 === 1) this.noise({ dur: 0.03, gain: 0.025 + tense * 0.03, freq: 7000, type: "highpass" });
      this.bedTimer = setTimeout(tick, tense > 0.6 ? 170 : tense > 0.3 ? 210 : 260);
    };
    tick();
  }

  stopBed() {
    clearTimeout(this.bedTimer);
    this.bedTimer = null;
    if (this.ctx) this.bed.gain.setTargetAtTime(0, this.now, 0.3);
  }
}

export const sound = new Sound();
