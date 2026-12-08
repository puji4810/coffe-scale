// Pour phase segmentation tests: node web/pour_phases_test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { detectPourPhases } from './pour_phases.js';

function makeMultiPourBrew() {
    const t = [], w = [];
    // 0-6s: pour 45g (bloom), 6-35s: rest, 35-55s: pour +105g (150g),
    // 55-75s: rest, 75-95s: pour +100g (250g), 95-120s: drawdown
    for (let s = 0; s <= 120; s += 0.2) {
        t.push(Number(s.toFixed(1)));
        let wt = 0;
        if (s < 6) wt = 45 * (s / 6);
        else if (s < 35) wt = 45;
        else if (s < 55) wt = 45 + 105 * ((s - 35) / 20);
        else if (s < 75) wt = 150;
        else if (s < 95) wt = 150 + 100 * ((s - 75) / 20);
        else wt = 250;
        w.push(Number(wt.toFixed(2)));
    }
    return { t, w };
}

test('detects bloom + numbered pours + drawdown on synthetic multi-pour curve', () => {
    const res = detectPourPhases(makeMultiPourBrew());
    assert.equal(res.phases.length, 3);
    assert.equal(res.phases[0].kind, 'bloom');
    assert.equal(res.phases[0].label, '闷蒸');
    assert.equal(res.phases[1].label, '第1段');
    assert.equal(res.phases[2].label, '第2段');
    assert.ok(res.phases[0].gainG > 38 && res.phases[0].gainG < 50);
    assert.ok(res.drawdownS >= 20);
});

test('handles empty or short brews safely', () => {
    assert.deepEqual(detectPourPhases({ t: [], w: [] }), { phases: [], drawdownS: 0 });
    assert.deepEqual(detectPourPhases({ t: [0, 1], w: [0, 1] }), { phases: [], drawdownS: 0 });
});

for (const day of [15, 17]) {
    test(`real 2026-10-${day} brew detects clean pour phases without bogus spikes`, async () => {
        const brew = JSON.parse(await readFile(new URL(`./testdata/brew-202610${day}.json`, import.meta.url)));
        const res = detectPourPhases(brew);
        assert.ok(res.phases.length >= 2, `expected >=2 phases, got ${res.phases.length}`);
        assert.equal(res.phases[0].kind, 'bloom');
        for (const p of res.phases) {
            assert.ok(p.gainG >= 5, `phase gain ${p.gainG} too small`);
            assert.ok(p.avgFlow > 0.5 && p.avgFlow < 15, `phase avgFlow ${p.avgFlow} unreasonable`);
        }
        console.log(`10/${day} phases:`, res.phases.map(p => `${p.label}(${p.startS}s,+${p.gainG}g)`).join(' '), `drawdown=${res.drawdownS}s`);
    });
}
