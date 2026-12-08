// Automatic pour-phase segmentation for saved brews.
// Uses the centered robust weight-derived flow curve from brew_flow.js so
// cup lifts / pauses never turn into bogus pours.

import { brewFlow } from './brew_flow.js';

const START_FLOW = 0.8;   // g/s to enter a pour segment
const STOP_FLOW = 0.45;   // g/s below which pour may be ending
const MIN_GAP_S = 2.0;    // pauses shorter than this merge into one pour
const MIN_DUR_S = 1.2;    // ignore tiny blips
const MIN_GAIN_G = 5.0;   // ignore scale touches / dribbles < 5 g

const r1 = v => Math.round(v * 10) / 10;

export function detectPourPhases(brew) {
    const t = brew?.t || [];
    const w = brew?.w || [];
    if (t.length < 4 || w.length !== t.length) {
        return { phases: [], drawdownS: 0 };
    }
    const f = brewFlow(brew);

    // 1. Collect raw contiguous active-pour intervals
    const raw = [];
    let inPour = false;
    let startIdx = 0;
    let lowSince = null;

    for (let i = 0; i < t.length; i++) {
        const fi = f[i];
        const active = Number.isFinite(fi) && fi >= START_FLOW;
        const pouring = Number.isFinite(fi) && fi >= STOP_FLOW;

        if (!inPour) {
            if (active) {
                inPour = true;
                startIdx = i;
                lowSince = null;
            }
        } else {
            if (!pouring) {
                lowSince ??= i;
                if (t[i] - t[lowSince] >= 0.8 || fi === null) {
                    raw.push({ s: startIdx, e: Math.max(startIdx, lowSince) });
                    inPour = false;
                    lowSince = null;
                }
            } else {
                lowSince = null;
            }
        }
    }
    if (inPour) {
        const endIdx = lowSince ?? (t.length - 1);
        raw.push({ s: startIdx, e: Math.max(startIdx, endIdx) });
    }

    // 2. Merge intervals separated by brief pauses (< MIN_GAP_S)
    const merged = [];
    for (const seg of raw) {
        const prev = merged.at(-1);
        if (prev && t[seg.s] - t[prev.e] < MIN_GAP_S) {
            // Only merge if there wasn't a weight-discontinuity null gap between them
            let hasNull = false;
            for (let k = prev.e; k <= seg.s; k++) {
                if (f[k] === null) { hasNull = true; break; }
            }
            if (!hasNull) {
                prev.e = seg.e;
                continue;
            }
        }
        merged.push({ ...seg });
    }

    // 3. Build phase summaries & filter out noise blips
    const phases = [];
    for (const seg of merged) {
        const startS = t[seg.s];
        const endS = t[seg.e];
        const durS = endS - startS;
        const startW = w[seg.s];
        const endW = w[seg.e];
        const gainG = endW - startW;
        if (durS < MIN_DUR_S || gainG < MIN_GAIN_G) continue;

        let peak = 0, area = 0, dtSum = 0;
        for (let i = seg.s; i <= seg.e; i++) {
            if (Number.isFinite(f[i])) peak = Math.max(peak, f[i]);
            if (i > seg.s && Number.isFinite(f[i]) && Number.isFinite(f[i - 1])) {
                const dt = t[i] - t[i - 1];
                if (dt > 0 && dt <= 0.5) {
                    area += ((f[i] + f[i - 1]) / 2) * dt;
                    dtSum += dt;
                }
            }
        }
        phases.push({
            kind: 'pour',
            label: '',
            startS: r1(startS),
            endS: r1(endS),
            durS: r1(durS),
            startW: r1(startW),
            endW: r1(endW),
            gainG: r1(gainG),
            avgFlow: dtSum > 0 ? r1(area / dtSum) : r1(gainG / durS),
            peakFlow: r1(peak),
        });
    }

    // 4. Label phases idiomatically (bloom vs numbered pours)
    const finalLiquid = w.at(-1) || 1;
    let hasBloom = false;
    if (phases.length >= 2 && phases[0].startS <= 20 && phases[0].gainG <= Math.max(60, finalLiquid * 0.38)) {
        phases[0].kind = 'bloom';
        phases[0].label = '闷蒸';
        hasBloom = true;
    }

    let pourNum = 1;
    for (let i = hasBloom ? 1 : 0; i < phases.length; i++) {
        phases[i].label = phases.length === 1 ? '主注水' : `第${pourNum++}段`;
    }

    const totalEnd = t.at(-1) || 0;
    const lastEnd = phases.length ? phases.at(-1).endS : 0;
    const drawdownS = phases.length && totalEnd - lastEnd >= 3
        ? r1(totalEnd - lastEnd)
        : 0;

    return { phases, drawdownS };
}
