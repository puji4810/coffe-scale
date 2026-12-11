// Specialty coffee brew recipes, stage timeline resolver, and pacemaker curve generator.
// Pure functions + safe localStorage helpers (works in Node tests without DOM).

export const BUILTIN_RECIPES = [
    {
        id: 'free',
        name: '自由冲煮',
        sub: '仅目标液重与参考曲线',
        defaultRatio: 15,
        icePct: 0,
        totalS: 0,
        stages: [],
    },
    {
        id: 'hoffmann-1cup',
        name: 'Hoffmann 1-Cup V60',
        sub: '5 段稳态注水 · 均衡甜感与清晰度',
        defaultRatio: 16.6,
        icePct: 0,
        totalS: 180,
        stages: [
            { label: '闷蒸', atS: 0, pct: 0.20, tip: '温和打湿粉层，轻晃手冲壶让咖啡粉充分排气' },
            { label: '第 1 段', atS: 45, pct: 0.40, tip: '由中心向外绕圈注水至 40%' },
            { label: '第 2 段', atS: 70, pct: 0.60, tip: '保持液面稳定，柔和绕圈至 60%' },
            { label: '第 3 段', atS: 90, pct: 0.80, tip: '延续稳定水流，维持粉床温度' },
            { label: '末段注水', atS: 110, pct: 1.00, tip: '收尾注满至目标重量，顺逆时针轻晃一次' },
            { label: '滴滤收尾', atS: 130, pct: 1.00, isDrawdown: true, tip: '等待滤杯滴滤完成，观察粉床平整度' },
        ],
    },
    {
        id: 'kasuya-46',
        name: '粕谷哲 4:6 法',
        sub: '前 40% 调酸甜 · 后 60% 调浓度',
        defaultRatio: 15,
        icePct: 0,
        totalS: 210,
        stages: [
            { label: '酸甜段 1', atS: 0, pct: 0.20, tip: '偏甜口可适当减量（如 17%），闷蒸充分排气' },
            { label: '酸甜段 2', atS: 45, pct: 0.40, tip: '补齐前 40% 水量，决定明亮酸质与甜感' },
            { label: '浓度段 1', atS: 90, pct: 0.60, tip: '等水几乎流干后注入第三段' },
            { label: '浓度段 2', atS: 135, pct: 0.80, tip: '第四段稳流注水，控制醇厚度' },
            { label: '浓度段 3', atS: 180, pct: 1.00, tip: '最后一段补齐 100% 水量' },
            { label: '滴滤收尾', atS: 200, pct: 1.00, isDrawdown: true, tip: '流干即移杯，避免过萃杂味' },
        ],
    },
    {
        id: 'single-pour',
        name: '一刀流（稳流三段）',
        sub: '闷蒸 + 连续主注水 · 干净清爽',
        defaultRatio: 15,
        icePct: 0,
        totalS: 145,
        stages: [
            { label: '闷蒸', atS: 0, pct: 0.15, tip: '注入 15% 水量浸润粉层，轻摇均匀' },
            { label: '主注水', atS: 35, pct: 0.70, tip: '稳定中细水流绕圈持续注水至 70%' },
            { label: '中心慢流', atS: 85, pct: 1.00, tip: '收小水流中心小圈注满至目标重量' },
            { label: '滴滤收尾', atS: 115, pct: 1.00, isDrawdown: true, tip: '等待水位自然下降收尾' },
        ],
    },
    {
        id: 'iced-pourover',
        name: '日式冰手冲',
        sub: '40% 冰块预置 · 60% 热水萃取锁香',
        defaultRatio: 15,
        icePct: 0.40,
        totalS: 130,
        stages: [
            { label: '闷蒸', atS: 0, pct: 0.18, tip: '下壶先放冰块并去皮；仅对热水目标进行闷蒸' },
            { label: '第 1 段', atS: 40, pct: 0.55, tip: '保持稍细研磨度，温和绕圈萃取香气' },
            { label: '第 2 段', atS: 75, pct: 1.00, tip: '注满热水总量，避免水位过快冲刷' },
            { label: '摇匀出杯', atS: 110, pct: 1.00, isDrawdown: true, tip: '滴滤结束后摇晃下壶迅速降温' },
        ],
    },
    {
        id: 'espresso',
        name: '意式浓缩参考',
        sub: '预浸泡 + 主萃取 · 快速流速参考',
        defaultRatio: 2,
        icePct: 0,
        totalS: 30,
        stages: [
            { label: '预浸泡', atS: 0, pct: 0.08, tip: '等待第一滴咖啡液滴落' },
            { label: '主萃取', atS: 8, pct: 0.92, tip: '观察稳定细柱与奶油色泽变化' },
            { label: '收液', atS: 26, pct: 1.00, tip: '提前 1–2 g 停泵收液以防尾段苦涩' },
        ],
    },
];

const CUSTOM_KEY = 'custom-recipes';

export function loadCustomRecipes() {
    try {
        const raw = globalThis.localStorage?.getItem(CUSTOM_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed.filter(r => r && r.id && r.name) : [];
    } catch {
        return [];
    }
}

export function saveCustomRecipes(list) {
    try {
        globalThis.localStorage?.setItem(CUSTOM_KEY, JSON.stringify(list));
    } catch { /* quota or non-browser env */ }
}

export function upsertCustomRecipe(list, recipe) {
    if (!recipe || !recipe.id) return Array.isArray(list) ? [...list] : [];
    const base = Array.isArray(list) ? list : [];
    const idx = base.findIndex(r => r.id === recipe.id);
    if (idx === -1) return [...base, recipe];
    return base.map((r, i) => (i === idx ? recipe : r));
}

export function deleteCustomRecipe(list, id) {
    return (Array.isArray(list) ? list : []).filter(r => r.id !== id);
}

export function shiftBloomDuration(stages, newBloomS) {
    const src = Array.isArray(stages) ? stages.map(s => ({ ...s })) : [];
    if (src.length < 2) return { stages: src, delta: 0 };
    src.sort((a, b) => (Number(a.atS) || 0) - (Number(b.atS) || 0));
    const oldSecond = Number(src[1].atS) || 0;
    const clampedNew = Math.max(5, Math.round(Number(newBloomS) || 0));
    const delta = clampedNew - oldSecond;
    src[1].atS = clampedNew;
    for (let i = 2; i < src.length; i++) {
        const prev = Number(src[i - 1].atS) || 0;
        const shifted = (Number(src[i].atS) || 0) + delta;
        src[i].atS = Math.max(prev + 1, shifted);
    }
    return { stages: src, delta };
}

export function allRecipes(custom = loadCustomRecipes()) {
    return [...BUILTIN_RECIPES, ...custom];
}

export function getRecipe(id, custom = loadCustomRecipes()) {
    return allRecipes(custom).find(r => r.id === id) || BUILTIN_RECIPES[0];
}

const round1 = v => Math.round(v * 10) / 10;

/// Scale a recipe's fractional stages against dose & totalTargetG.
/// Supports both total-water percentage (`pct`), coffee-dose multiplier (`doseMult`),
/// and `toTarget: true` (pour to waterTargetG).
/// For iced pour-over, icePct of totalTargetG is ice in the server, and the
/// remaining (1 - icePct) is hot water tracked on the scale.
export function resolveStages(recipe, dose, totalTargetG) {
    const r = recipe || BUILTIN_RECIPES[0];
    const safeDose = Number.isFinite(Number(dose)) && Number(dose) > 0 ? Number(dose) : 18;
    const safeTarget = Number.isFinite(totalTargetG) && totalTargetG > 0
        ? totalTargetG
        : Math.max(0, safeDose * (r.defaultRatio || 15));
    const icePct = Math.max(0, Math.min(0.8, Number(r.icePct) || 0));
    const iceG = icePct > 0 ? round1(safeTarget * icePct) : 0;
    const waterTargetG = round1(safeTarget - iceG);
    const rawStages = Array.isArray(r.stages) ? r.stages : [];
    const totalS = Number(r.totalS) || (rawStages.length ? rawStages.at(-1).atS + 25 : 0);

    let prevTarget = 0;
    const stages = rawStages.map((s, i) => {
        const next = rawStages[i + 1];
        const startS = Math.max(0, Number(s.atS) || 0);
        const endS = next ? Math.max(startS + 1, Number(next.atS) || startS + 1) : Math.max(startS + 5, totalS);
        let targetG;
        if (s.isDrawdown) {
            targetG = prevTarget;
        } else if (s.toTarget) {
            targetG = waterTargetG;
        } else if (Number.isFinite(Number(s.doseMult)) && Number(s.doseMult) > 0) {
            targetG = round1(Math.max(prevTarget, Math.min(waterTargetG, safeDose * Number(s.doseMult))));
        } else {
            const pct = Math.max(0, Math.min(1, Number(s.pct) ?? 1));
            targetG = round1(waterTargetG * pct);
        }
        const deltaG = round1(Math.max(0, targetG - prevTarget));
        prevTarget = targetG;
        return {
            index: i,
            label: s.label || `第 ${i + 1} 段`,
            startS,
            endS,
            targetG,
            deltaG,
            tip: s.tip || '',
            isDrawdown: !!s.isDrawdown || (deltaG === 0 && i === rawStages.length - 1 && i > 0),
        };
    });

    return {
        id: r.id,
        name: r.name,
        icePct,
        iceG,
        waterTargetG,
        totalTargetG: round1(safeTarget),
        totalS,
        stages,
    };
}

/// Compute active stage status for live brew coaching.
export function activeStage(resolved, elapsedS = 0, currentGrams = 0) {
    const stages = resolved?.stages || [];
    if (!stages.length) {
        return {
            status: 'idle',
            stage: null,
            nextStage: null,
            stageIdx: -1,
            countdownS: 0,
            weightRemainingG: 0,
            totalRemainingG: Math.max(0, (resolved?.waterTargetG || 0) - currentGrams),
            stagePct: 0,
        };
    }

    const t = Math.max(0, Number(elapsedS) || 0);
    const totalS = resolved.totalS || stages.at(-1).endS;

    let idx = stages.findIndex(s => t >= s.startS && t < s.endS);
    if (idx === -1) idx = t >= totalS ? stages.length - 1 : 0;

    const stage = stages[idx];
    const nextStage = stages[idx + 1] || null;
    const span = Math.max(1, stage.endS - stage.startS);
    const stagePct = Math.max(0, Math.min(1, (t - stage.startS) / span));
    const countdownS = nextStage
        ? Math.max(0, Math.ceil(nextStage.startS - t))
        : Math.max(0, Math.ceil(totalS - t));

    const weightRemainingG = round1(Math.max(0, stage.targetG - currentGrams));
    const totalRemainingG = round1(Math.max(0, resolved.waterTargetG - currentGrams));

    let status = 'pour';
    if (t === 0 && currentGrams < 1) {
        status = 'ready';
    } else if (t >= totalS && totalRemainingG <= 2) {
        status = 'done';
    } else if (stage.isDrawdown) {
        status = t >= totalS ? 'done' : 'drawdown';
    } else if (currentGrams >= stage.targetG - 1) {
        status = 'hold';
    }

    return {
        status,
        stage,
        nextStage,
        stageIdx: idx,
        countdownS,
        weightRemainingG,
        totalRemainingG,
        stagePct,
    };
}

/// Generate smooth polyline `{ t[], w[], markers[] }` for live chart overlay.
export function recipeCurve(resolved) {
    const stages = resolved?.stages || [];
    if (!stages.length || resolved.waterTargetG <= 0) return null;

    const t = [0], w = [0], markers = [];
    let prevW = 0;

    for (const s of stages) {
        const span = Math.max(1, s.endS - s.startS);
        if (t.at(-1) < s.startS) {
            t.push(s.startS);
            w.push(prevW);
        }
        if (s.deltaG > 0.2) {
            // Pour ramp: realistic ~4-6 g/s pour speed clamped inside stage duration
            const idealPourS = Math.max(3, Math.min(span * 0.65, s.deltaG / 4.5));
            const rampEnd = round1(Math.min(s.endS, s.startS + idealPourS));
            t.push(rampEnd);
            w.push(s.targetG);
            if (rampEnd < s.endS) {
                t.push(s.endS);
                w.push(s.targetG);
            }
            markers.push({ s: s.startS, label: s.label, targetG: s.targetG });
        } else {
            t.push(s.endS);
            w.push(s.targetG);
            if (s.isDrawdown) {
                markers.push({ s: s.startS, label: s.label, targetG: s.targetG });
            }
        }
        prevW = s.targetG;
    }

    if (t.at(-1) < resolved.totalS) {
        t.push(resolved.totalS);
        w.push(prevW);
    }

    return { t, w, markers };
}
