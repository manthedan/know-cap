// Optional, quiet Web Audio cues. Off by default; nothing is created until the learner opts in.
const SOUND_KEY = "know_cap_sound";

let enabled = false;
try {
  enabled = localStorage.getItem(SOUND_KEY) === "on";
} catch {
  enabled = false;
}

let ctx = null;
let lastPop = 0;

function audio() {
  if (!enabled) return null;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!ctx) ctx = new AC();
  if (ctx.state === "suspended") ctx.resume().catch(() => {});
  return ctx;
}

function tone(ac, { freq, to = freq, at = 0, dur = 0.09, gain = 0.035, type = "sine" }) {
  const t0 = ac.currentTime + at;
  const osc = ac.createOscillator();
  const g = ac.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  if (to !== freq) osc.frequency.exponentialRampToValueAtTime(to, t0 + dur);
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(gain, t0 + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(g).connect(ac.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.03);
}

export const sound = {
  get enabled() {
    return enabled;
  },
  /** Flip the toggle (must be called from a user gesture so the AudioContext may start). */
  toggle() {
    enabled = !enabled;
    try {
      localStorage.setItem(SOUND_KEY, enabled ? "on" : "off");
    } catch {
      // best-effort
    }
    if (enabled) this.pop("ok");
    else if (ctx) ctx.suspend().catch(() => {});
    return enabled;
  },
  /** Soft synth pop when a packet lands. Rate-limited so a burst stays a patter, not a buzz. */
  pop(kind = "ok") {
    const ac = audio();
    if (!ac) return;
    const now = performance.now();
    if (now - lastPop < 55) return;
    lastPop = now;
    const base = kind === "error" ? 196 : kind === "warn" ? 330 : kind === "cached" ? 660 : 523.25;
    tone(ac, { freq: base * 1.5, to: base, dur: 0.08, gain: kind === "error" ? 0.04 : 0.028, type: kind === "error" ? "triangle" : "sine" });
  },
  /** Pleasant rising major chord for a 3-star mastery. */
  chord() {
    const ac = audio();
    if (!ac) return;
    [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => tone(ac, { freq: f, at: i * 0.085, dur: 0.5, gain: 0.03, type: "triangle" }));
  },
};
