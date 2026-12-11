// Brew recipe engine regression tests: node web/recipes_test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    BUILTIN_RECIPES,
    getRecipe,
    resolveStages,
    activeStage,
    recipeCurve,
    upsertCustomRecipe,
    deleteCustomRecipe,
    shiftBloomDuration,
} from './recipes.js';

test('built-in recipes include free, hoffmann, 4:6, single-pour, iced, espresso', () => {
    const ids = new Set(BUILTIN_RECIPES.map(r => r.id));
    for (const id of ['free', 'hoffmann-1cup', 'kasuya-46', 'single-pour', 'iced-pourover', 'espresso']) {
        assert.ok(ids.has(id), `missing built-in recipe ${id}`);
    }
    assert.equal(getRecipe('nonexistent').id, 'free');
});

test('Hoffmann 1-Cup V60 scales stage weights and deltas cleanly', () => {
    const r = getRecipe('hoffmann-1cup');
    const res = resolveStages(r, 15, 250);
    assert.equal(res.iceG, 0);
    assert.equal(res.waterTargetG, 250);
    assert.equal(res.stages.length, 6);
    assert.deepEqual(res.stages.map(s => s.targetG), [50, 100, 150, 200, 250, 250]);
    assert.deepEqual(res.stages.map(s => s.deltaG), [50, 50, 50, 50, 50, 0]);
    assert.equal(res.stages[5].isDrawdown, true);
});

test('iced pour-over splits 40% ice and scales stages to 60% hot water', () => {
    const r = getRecipe('iced-pourover');
    const res = resolveStages(r, 20, 300);
    assert.equal(res.iceG, 120);
    assert.equal(res.waterTargetG, 180);
    assert.equal(res.stages.at(-1).targetG, 180);
    assert.equal(res.stages[0].targetG, Math.round(180 * 0.18 * 10) / 10);
});

test('activeStage tracks pour, hold, drawdown, done, and countdowns', () => {
    const res = resolveStages(getRecipe('hoffmann-1cup'), 15, 250);
    const s0 = activeStage(res, 0, 0);
    assert.equal(s0.status, 'ready');
    assert.equal(s0.stage.label, '闷蒸');
    assert.equal(s0.countdownS, 45);

    const s1 = activeStage(res, 12, 50);
    assert.equal(s1.status, 'hold');
    assert.equal(s1.weightRemainingG, 0);
    assert.equal(s1.countdownS, 33);

    const s2 = activeStage(res, 50, 75);
    assert.equal(s2.status, 'pour');
    assert.equal(s2.stageIdx, 1);
    assert.equal(s2.weightRemainingG, 25);

    const sDd = activeStage(res, 140, 250);
    assert.equal(sDd.status, 'drawdown');

    const sDone = activeStage(res, 185, 250);
    assert.equal(sDone.status, 'done');
});

test('recipeCurve produces monotone timestamps ending at waterTargetG', () => {
    assert.equal(recipeCurve(resolveStages(getRecipe('free'), 18, 270)), null);
    const curve = recipeCurve(resolveStages(getRecipe('kasuya-46'), 20, 300));
    assert.ok(curve.t.length > 6);
    assert.equal(curve.t[0], 0);
    assert.equal(curve.w[0], 0);
    assert.equal(curve.w.at(-1), 300);
    for (let i = 1; i < curve.t.length; i++) {
        assert.ok(curve.t[i] >= curve.t[i - 1], 'curve timestamps must be non-decreasing');
        assert.ok(curve.w[i] >= curve.w[i - 1], 'recipe cumulative weight must be non-decreasing');
    }
    assert.equal(curve.markers.length, 6);
});

test('doseMult scales stage targets proportionally to coffee dose', () => {
    const rec = {
        id: 'custom-mult',
        name: '粉重比例三段',
        defaultRatio: 15,
        icePct: 0,
        totalS: 150,
        stages: [
            { label: '闷蒸', atS: 0, doseMult: 3 },
            { label: '第 1 段', atS: 45, doseMult: 9 },
            { label: '末段注水', atS: 85, toTarget: true },
            { label: '滴滤收尾', atS: 120, isDrawdown: true },
        ],
    };
    const r15 = resolveStages(rec, 15, 225);
    assert.deepEqual(r15.stages.map(s => s.targetG), [45, 135, 225, 225]);
    assert.deepEqual(r15.stages.map(s => s.deltaG), [45, 90, 90, 0]);
    assert.equal(r15.stages[3].isDrawdown, true);

    const r20 = resolveStages(rec, 20, 300);
    assert.deepEqual(r20.stages.map(s => s.targetG), [60, 180, 300, 300]);
    assert.deepEqual(r20.stages.map(s => s.deltaG), [60, 120, 120, 0]);
});

test('shiftBloomDuration shifts stage 2+ timestamps cleanly', () => {
    const stages = [
        { label: '闷蒸', atS: 0, doseMult: 3 },
        { label: '第 1 段', atS: 40, doseMult: 9 },
        { label: '末段', atS: 85, doseMult: 15 },
        { label: '滴滤', atS: 120, isDrawdown: true },
    ];
    const { stages: shifted, delta } = shiftBloomDuration(stages, 50);
    assert.equal(delta, 10);
    assert.deepEqual(shifted.map(s => s.atS), [0, 50, 95, 130]);

    const { stages: shorter, delta: negDelta } = shiftBloomDuration(shifted, 25);
    assert.equal(negDelta, -25);
    assert.deepEqual(shorter.map(s => s.atS), [0, 25, 70, 105]);
});

test('upsertCustomRecipe and deleteCustomRecipe manage recipes immutably', () => {
    const a = { id: 'c1', name: 'A', defaultRatio: 15, totalS: 140, stages: [] };
    const b = { id: 'c2', name: 'B', defaultRatio: 16, totalS: 160, stages: [] };
    let list = upsertCustomRecipe([], a);
    list = upsertCustomRecipe(list, b);
    assert.equal(list.length, 2);

    const aUpdated = { ...a, name: 'A2' };
    list = upsertCustomRecipe(list, aUpdated);
    assert.equal(list.length, 2);
    assert.equal(list[0].name, 'A2');

    list = deleteCustomRecipe(list, 'c1');
    assert.equal(list.length, 1);
    assert.equal(list[0].id, 'c2');
});
