// Virtual scale simulator tests: node web/sim_test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { ScaleSim } from './sim.js';

test('ScaleSim supports tare, unit, mode, timer, and manual pour mass conservation', () => {
    const frames = [];
    const statuses = [];
    const sim = new ScaleSim({
        onFrame: (m, t) => frames.push({ m, t }),
        onStatus: s => statuses.push(s),
    });

    sim.start();
    assert.equal(sim.active, true);
    assert.equal(statuses.at(-1), 'demo');

    // Place cup -> tare -> 0g
    sim.toggleCup();
    assert.ok(frames.at(-1).m.snap.grams > 260);
    sim.handleCommand(1); // tare
    assert.equal(frames.at(-1).m.snap.grams, 0);
    assert.equal(frames.at(-1).m.snap.tared, true);

    // Start timer & pour for 4s at 5 g/s -> ~20g
    sim.handleCommand(2); // timerToggle -> running
    assert.equal(frames.at(-1).m.snap.timerState, 1);
    sim.setPouring(true, 5);
    for (let i = 0; i < 80; i++) sim.step(50);
    sim.setPouring(false);
    for (let i = 0; i < 40; i++) sim.step(50);

    const last = frames.at(-1).m;
    assert.ok(last.snap.grams > 17 && last.snap.grams < 23, `grams=${last.snap.grams}`);
    assert.equal(last.snap.timerMs, 6000);
    assert.equal(last.snap.flowGps, 0);

    // Unit toggle to oz
    sim.handleCommand(5, 1);
    assert.equal(frames.at(-1).m.snap.unit, 1);
    assert.ok(frames.at(-1).m.displayValue < 1.0);

    // Reset timer
    sim.handleCommand(3);
    assert.equal(frames.at(-1).m.snap.timerState, 0);
    assert.equal(frames.at(-1).m.snap.timerMs, 0);

    // Sleep command stops sim
    sim.handleCommand(8);
    assert.equal(sim.active, false);
    assert.equal(statuses.at(-1), 'idle');
});

test('ScaleSim scripted brew reaches target weight and pauses after drawdown', () => {
    let latest = null;
    const sim = new ScaleSim({ onFrame: m => { latest = m; } });
    sim.start();
    sim.setSpeed(3);
    sim.startScriptedBrew({ targetG: 200 });
    // Advance enough virtual time (150s / 3 = 50s real -> 1000 steps of 50ms)
    for (let i = 0; i < 1050; i++) sim.step(50);
    assert.ok(latest.snap.grams >= 195 && latest.snap.grams <= 205, `final grams=${latest.snap.grams}`);
    assert.equal(latest.snap.timerState, 2);
    sim.stop();
});
