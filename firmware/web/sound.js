// Synthesized tactile acoustic cues via Web Audio API.
// Zero external audio files; gracefully no-ops in headless/Node environments.

const SOUND_KEY = 'sound-on';
let ctx = null;

export function isSoundOn() {
    try {
        return globalThis.localStorage?.getItem(SOUND_KEY) !== '0';
    } catch {
        return true;
    }
}

export function setSoundOn(on) {
    try {
        globalThis.localStorage?.setItem(SOUND_KEY, on ? '1' : '0');
    } catch { /* ignore */ }
}

function getCtx() {
    if (!isSoundOn()) return null;
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AC) return null;
    if (!ctx) {
        try { ctx = new AC(); } catch { return null; }
    }
    if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
    }
    return ctx;
}

export function unlockSound() {
    const c = getCtx();
    if (!c) return;
    if (c.state === 'suspended') c.resume().catch(() => {});
}

function tone(freq, durS, gain = 0.08, type = 'sine', delayS = 0) {
    const c = getCtx();
    if (!c) return;
    const t0 = c.currentTime + delayS;
    const osc = c.createOscillator();
    const amp = c.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    amp.gain.setValueAtTime(0.0001, t0);
    amp.gain.linearRampToValueAtTime(gain, t0 + 0.012);
    amp.gain.exponentialRampToValueAtTime(0.0001, t0 + durS);
    osc.connect(amp);
    amp.connect(c.destination);
    osc.start(t0);
    osc.stop(t0 + durS + 0.02);
}

/// Subtle countdown metronome tick (3, 2, 1 before next pour stage).
export function cueTick() {
    tone(740, 0.065, 0.06, 'sine');
}

/// Crisp two-note chime when entering a new pour stage.
export function cueStage() {
    tone(660, 0.11, 0.09, 'triangle', 0);
    tone(990, 0.16, 0.09, 'triangle', 0.08);
}

/// Warm triad chime when target brew weight is reached.
export function cueTarget() {
    tone(587.33, 0.14, 0.09, 'triangle', 0);
    tone(880, 0.16, 0.09, 'triangle', 0.09);
    tone(1174.66, 0.24, 0.09, 'sine', 0.18);
}

/// Soft confirmation chirp on brew save / calibration finish.
export function cueSave() {
    tone(523.25, 0.09, 0.07, 'sine', 0);
    tone(783.99, 0.15, 0.07, 'sine', 0.07);
}
