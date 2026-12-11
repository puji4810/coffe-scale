// coffee-scale web app — mirror client + specialty brew studio.
//   BLE notifications: 20-byte state frames @20 Hz out, tiny command writes in
//   (scale_proto/proto.hpp is the wire ABI; WASM decodes it). The canvas runs
//   the device's real LVGL UI (scale_screen.wasm); ScaleSim provides a full
//   20 Hz virtual scale when no hardware is connected.

import ScaleScreenFactory from './dist/scale_screen.mjs';
import { ScaleChart, brewPlot } from './chart.js';
import { brewFlow, recordedCurves, flowStats } from './brew_flow.js';
import { ScaleLink } from './ble.js';
import * as DB from './store.js';
import { initScan } from './scan.js';
import {
    BUILTIN_RECIPES, loadCustomRecipes, saveCustomRecipes, allRecipes, getRecipe,
    resolveStages, activeStage, recipeCurve, upsertCustomRecipe, deleteCustomRecipe,
    shiftBloomDuration,
} from './recipes.js';
import { detectPourPhases } from './pour_phases.js';
import {
    isSoundOn, setSoundOn, unlockSound, cueTick, cueStage, cueTarget, cueSave,
} from './sound.js';
import { ScaleSim } from './sim.js';
import { shareOrDownloadCard } from './share_card.js';

if ('serviceWorker' in navigator) {
    const hadCtrl = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('./sw.js').then(reg => {
        let prompted = false;
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (!hadCtrl || prompted) return;
            prompted = true;
            toast('新版本已就绪', { label: '刷新', fn: () => location.reload() });
        });
        setInterval(() => reg.update(), 60 * 60 * 1000);
    }).catch(() => {});
    navigator.storage?.persist?.().catch(() => {});
}

const Screen = await ScaleScreenFactory();
Screen.init();

// --- canvas -----------------------------------------------------------------

const canvas = document.getElementById('screen');
const ctx = canvas.getContext('2d');
const W = Screen.width(), H = Screen.height();
let screenDirtyUntil = performance.now() + 800;

function blit() {
    const px = Screen.framebuffer();
    ctx.putImageData(new ImageData(
        new Uint8ClampedArray(px.buffer, px.byteOffset, px.byteLength),
        W, H), 0, 0);
}

// --- helpers ----------------------------------------------------------------

const $ = id => document.getElementById(id);
const setTxt = (el, s) => { if (el && el._t !== s) { el._t = s; el.textContent = s; } };
const setCss = (el, p, s) => { if (el && el['_' + p] !== s) { el['_' + p] = s; el.style[p] = s; } };
const setCls = (el, s) => { if (el && el._c !== s) { el._c = s; el.className = s; } };
const esc = s => String(s ?? '').replace(/[&<>"]/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let toastTimer = null, toastAct = null;
function toast(msg, action) {
    const el = $('toast'), act = $('toast-act');
    $('toast-msg').textContent = msg;
    toastAct = action || null;
    if (action) {
        act.hidden = false;
        act.textContent = action.label;
    } else {
        act.hidden = true;
    }
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), action ? 6000 : 3000);
}
$('toast-act').onclick = () => {
    $('toast').classList.remove('show');
    toastAct?.fn();
};

const buzz = p => navigator.vibrate?.(p);

function armConfirm(btn, confirmLabel, action) {
    if (btn.dataset.armed) {
        clearTimeout(+btn.dataset.armT);
        delete btn.dataset.armed;
        btn.classList.remove('arming');
        btn.textContent = btn.dataset.origLabel;
        action();
        return;
    }
    btn.dataset.origLabel = btn.textContent;
    btn.dataset.armed = '1';
    btn.classList.add('arming');
    btn.textContent = confirmLabel;
    btn.dataset.armT = String(setTimeout(() => {
        delete btn.dataset.armed;
        btn.classList.remove('arming');
        btn.textContent = btn.dataset.origLabel;
    }, 3000));
}

function fmtDur(s) {
    const r = Math.round(s);
    return `${Math.floor(r / 60)}:${String(r % 60).padStart(2, '0')}`;
}

function isDarkTheme() {
    const t = document.documentElement.dataset.theme;
    return t === 'dark' || (!t && matchMedia('(prefers-color-scheme: dark)').matches);
}

// --- sound & install prompt -------------------------------------------------

const soundBtn = $('btn-sound');
const soundToggleEl = $('sound-toggle');
function syncSoundUI() {
    const on = isSoundOn();
    soundBtn.dataset.on = on ? '1' : '0';
    soundBtn.setAttribute('aria-label', `提示音：${on ? '开' : '关'}`);
    soundToggleEl.checked = on;
    $('bb-sound').style.opacity = on ? '1' : '.42';
}
function toggleSound() {
    const next = !isSoundOn();
    setSoundOn(next);
    if (next) { unlockSound(); cueTick(); }
    syncSoundUI();
    toast(next ? '提示音已开启' : '提示音已静音');
}
soundBtn.onclick = toggleSound;
$('bb-sound').onclick = toggleSound;
soundToggleEl.onchange = () => {
    setSoundOn(soundToggleEl.checked);
    if (soundToggleEl.checked) { unlockSound(); cueTick(); }
    syncSoundUI();
};
syncSoundUI();
addEventListener('pointerdown', () => unlockSound(), { once: true, passive: true });

let installPrompt = null;
addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    installPrompt = e;
    $('btn-install').hidden = false;
    $('btn-data-install').hidden = false;
});
addEventListener('appinstalled', () => {
    installPrompt = null;
    $('btn-install').hidden = true;
    $('btn-data-install').hidden = true;
    toast('已安装到主屏幕');
});
async function triggerInstall() {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice.catch(() => {});
    installPrompt = null;
    $('btn-install').hidden = true;
    $('btn-data-install').hidden = true;
}
$('btn-install').onclick = triggerInstall;
$('btn-data-install').onclick = triggerInstall;

// --- state ------------------------------------------------------------------

const TIMER_KEY_LABEL = ['开始计时', '暂停', '继续'];
const FLAVOR_PRESETS = ['花香', '柑橘', '莓果', '热带水果', '焦糖', '黑巧', '坚果', '茶感', '蜂蜜', '酒香', '干净', '醇厚'];

let live = false;
let lastGrams = 0;
let lastFlowGps = 0;
let lastTimerMs = 0;
let lastTimerState = 0;
let targetHit = false;
let calDone = { zero: false, span: false };
let lastStageIdx = -1;
let lastTickSec = -1;

const chart = new ScaleChart($('chart'));

// --- device-command disabled state -------------------------------------------

function setLive(v) {
    live = v;
    $('bezel').classList.toggle('live', v);
    $('bezel').classList.toggle('demo', v && sim.active);
    for (const id of ['btn-tare', 'btn-long', 'btn-weigh', 'btn-sleep',
                      'btn-enter-focus', 'btn-calzero', 'btn-calspan']) {
        $(id).disabled = !v;
    }
    document.querySelectorAll('.seg:not(#seg-theme) button').forEach(b => b.disabled = !v);
    $('btn-reset').disabled = !(v && lastTimerState !== 0);
    $('cal-off').hidden = v;
    $('sim-dock').hidden = !sim.active;
    if (!v && brewOn) { brewOn = false; applyFocus(); }
    if (!v) {
        setTxt($('live-prog-txt'), '–');
        setCss($('live-prog-bar'), 'width', '0%');
        setTxt($('live-flow-txt'), '0.0 g/s');
        setCss($('live-flow-bar'), 'width', '0%');
        setTxt($('cal-live-w'), '–');
        setTxt($('cal-live-stable'), '未连接');
        setTxt($('cal-live-tilt'), '倾角 –');
    }
    keepScreen(v);
}

let wakeLock = null;
async function keepScreen(on) {
    if (!('wakeLock' in navigator)) return;
    if (on && !wakeLock && !document.hidden) {
        try {
            wakeLock = await navigator.wakeLock.request('screen');
            wakeLock.onrelease = () => { wakeLock = null; };
        } catch { /* unsupported / denied */ }
    } else if (!on && wakeLock) {
        wakeLock.release();
        wakeLock = null;
    }
}

// --- recipe coach & live meters ---------------------------------------------

let customRecipes = loadCustomRecipes();
let curRecipeId = localStorage.getItem('curRecipe') || 'free';
let curResolved = null;

function activeRecipeObj() {
    return getRecipe(curRecipeId, customRecipes);
}

function syncRecipeGuide() {
    const rec = activeRecipeObj();
    const dose = doseVal();
    const tgt = targetG();
    curResolved = resolveStages(rec, dose, tgt);

    const pick = $('recipe-pick');
    const isFree = !curResolved.stages.length;
    pick.classList.toggle('empty', isFree);
    setTxt($('recipe-pick-name'), rec.name);
    if (isFree) {
        setTxt($('recipe-pick-sub'), '选择分段注水引导');
        chart.setGuide(null);
        $('chip-guide').hidden = true;
        $('guide-banner').hidden = true;
    } else {
        const iceInfo = curResolved.iceG > 0
            ? `冰 ${curResolved.iceG}g + 水 ${curResolved.waterTargetG}g`
            : `${curResolved.stages.length} 段 · ${Math.round(curResolved.waterTargetG)}g`;
        setTxt($('recipe-pick-sub'), `${iceInfo} · ${fmtDur(curResolved.totalS)}`);
        chart.setGuide(recipeCurve(curResolved));
        $('chip-guide').hidden = false;
        $('guide-banner').hidden = false;
        updateGuideBanner(lastTimerMs / 1000, lastGrams, lastTimerState);
    }
}

function updateGuideBanner(elapsedS, grams, timerState) {
    if (!curResolved || !curResolved.stages.length) return;
    const st = activeStage(curResolved, elapsedS, grams);
    const pill = $('gb-stage');
    pill.textContent = st.stage ? st.stage.label : '准备就绪';
    pill.classList.toggle('hold', st.status === 'hold' || st.status === 'drawdown');

    const iceEl = $('gb-ice');
    iceEl.textContent = curResolved.iceG > 0
        ? `先在下壶放 ${curResolved.iceG} g 冰块并去皮，以下为热水注水量`
        : '';

    if (timerState === 0) {
        setTxt($('gb-cd'), `总时长 ${fmtDur(curResolved.totalS)}`);
    } else if (st.status === 'done') {
        setTxt($('gb-cd'), '冲煮完成');
    } else if (st.nextStage) {
        setTxt($('gb-cd'), `${st.countdownS}s 后 → ${st.nextStage.label}`);
    } else {
        setTxt($('gb-cd'), `收尾剩余 ${st.countdownS}s`);
    }

    const rem = st.weightRemainingG;
    setTxt($('gb-target'), st.stage
        ? (rem > 0.5 && !st.stage.isDrawdown
            ? `本段目标 ${st.stage.targetG} g (还差 ${rem.toFixed(1)} g)`
            : `本段 ${st.stage.targetG} g ✓`)
        : '');
    setTxt($('gb-tip'), st.stage?.tip || '');

    const stepsBox = $('gb-steps');
    if (stepsBox.childElementCount !== curResolved.stages.length) {
        stepsBox.innerHTML = curResolved.stages.map(() => '<i></i>').join('');
    }
    const bars = stepsBox.children;
    for (let i = 0; i < bars.length; i++) {
        bars[i].className = i < st.stageIdx ? 'done' : i === st.stageIdx ? 'cur' : '';
    }

    // Acoustic stage cues while timer is running
    if (live && timerState === 1) {
        if (lastStageIdx !== -1 && st.stageIdx > lastStageIdx) {
            cueStage();
            buzz(18);
        }
        lastStageIdx = st.stageIdx;
        if (st.nextStage && st.countdownS >= 1 && st.countdownS <= 3) {
            if (lastTickSec !== st.countdownS) {
                lastTickSec = st.countdownS;
                cueTick();
            }
        } else {
            lastTickSec = -1;
        }
    } else if (timerState === 0) {
        lastStageIdx = -1;
        lastTickSec = -1;
    }
}

// --- snapshot -> UI ----------------------------------------------------------

function segSet(seg, v) {
    if (seg.dataset.active === String(v)) return;
    seg.dataset.active = String(v);
    seg.querySelectorAll('button').forEach(b =>
        b.setAttribute('aria-checked', String(+b.dataset.v === v)));
}

function showFrame(m, tMs) {
    Screen.update(m);
    screenDirtyUntil = performance.now() + 300;
    const s = m.snap;
    const timerFreshStart = s.timerState === 1 &&
        (lastTimerState === 0 || s.timerMs < lastTimerMs);
    lastGrams = s.grams;
    lastFlowGps = s.flowGps;
    lastTimerMs = s.timerMs;
    lastTimerState = s.timerState;
    if (s.timerState === 1) {
        if (timerFreshStart) {
            chart.clear();
            chart.ghostBase = 0;
        } else if (!chart.x.length) {
            chart.ghostBase = 0;
        }
        chart.pushAtSec(s.timerMs / 1000, s.grams, s.flowGps);
    }

    const dose = doseVal();
    const rawTgt = targetG();
    const waterTgt = curResolved?.stages?.length ? curResolved.waterTargetG : rawTgt;

    if (s.timerState === 1 && !targetHit && waterTgt > 0 && s.grams >= waterTgt) {
        targetHit = true;
        buzz([40, 60, 40]);
        cueTarget();
        toast(`达到目标 ${Math.round(waterTgt)} g`);
    }
    if (s.timerState === 0) targetHit = false;

    recorder.onFrame(m, tMs);
    autoTimer(s, tMs);
    if (document.hidden) return;

    // instrument strip
    $('stable-dot').classList.toggle('on', s.stable);
    setTxt($('v-flags'), s.stable ? '稳定' : '变动中');
    const bf = $('batt-fill');
    if (m.batteryPct < 0) {
        setTxt($('v-batt'), '–');
        setCss(bf, 'width', '0%');
    } else {
        setTxt($('v-batt'), m.charging ? '充电中' : `${m.batteryPct}%`);
        const pct = Math.min(m.batteryPct, 100);
        setCss(bf, 'width', `${pct}%`);
        setCss(bf, 'background', m.charging ? 'var(--amber)'
            : pct > 50 ? 'var(--green)' : pct > 20 ? 'var(--amber)'
            : 'var(--red)');
    }
    const dx = Math.max(-8, Math.min(8, s.rollDeg * 0.8));
    const dy = Math.max(-8, Math.min(8, s.pitchDeg * 0.8));
    const tilt = Math.max(Math.abs(s.pitchDeg), Math.abs(s.rollDeg));
    const dot = $('bubble-dot');
    setCss(dot, 'transform', `translate(${dx}px, ${dy}px)`);
    setCss(dot, 'background', !s.stable ? 'var(--dim)'
        : tilt < 2 ? 'var(--green)' : 'var(--amber)');
    setTxt($('v-tilt'), s.stable ? `${tilt.toFixed(1)}°` : '变动中');
    setTxt($('cal-state'), s.calibrated ? '已校准' : '未校准');
    $('cal-state').classList.toggle('warn', !s.calibrated);
    setTxt($('cal-chip'), s.calibrated ? '已校准' : '未校准');
    setCls($('cal-chip'), `chip ${s.calibrated ? 'ok' : 'warn'}`);

    // calibration live monitor
    if (curPage === 'cal') {
        setTxt($('cal-live-w'), `${s.grams.toFixed(1)} ${s.unit ? 'oz' : 'g'}`);
        setTxt($('cal-live-stable'), s.stable ? '● 读数稳定' : '○ 变动中');
        setTxt($('cal-live-tilt'), `倾角 ${tilt.toFixed(1)}°`);
    }

    // keys / segments reflect the frame
    setTxt($('btn-long-lbl'), TIMER_KEY_LABEL[s.timerState] || '开始计时');
    $('btn-long').dataset.state = String(s.timerState);
    $('btn-reset').disabled = !(live && s.timerState !== 0);
    segSet($('seg-mode'), s.mode);
    segSet($('seg-unit'), s.unit);

    setTxt($('v-ratio'), dose > 0 ? `1 : ${(s.grams / dose).toFixed(1)}` : '–');

    // live meters inside brew setup card
    if (waterTgt > 0) {
        const pct = Math.max(0, Math.min(100, (s.grams / waterTgt) * 100));
        const rem = waterTgt - s.grams;
        setCss($('live-prog-bar'), 'width', `${pct.toFixed(1)}%`);
        $('live-prog-bar').classList.toggle('full', s.grams >= waterTgt);
        setTxt($('live-prog-txt'), rem > 0.2
            ? `${Math.round(pct)}% · 还差 ${rem.toFixed(1)} g`
            : `已达标 +${Math.abs(rem).toFixed(1)} g`);
    } else {
        setTxt($('live-prog-txt'), '–');
        setCss($('live-prog-bar'), 'width', '0%');
    }
    const flowPct = Math.max(0, Math.min(100, (Math.max(0, s.flowGps) / 12) * 100));
    setCss($('live-flow-bar'), 'width', `${flowPct.toFixed(1)}%`);
    setTxt($('live-flow-txt'), `${s.flowGps.toFixed(1)} g/s`);

    updateGuideBanner(s.timerMs / 1000, s.grams, s.timerState);

    // brew focus view — auto while brewing, or manual anytime via double-tap / F / button
    const brewing = live && (s.timerState === 1 || s.timerState === 2);
    if (brewing !== brewOn) {
        brewOn = brewing;
        if (!brewing) { focusDismissed = false; focusManual = false; }
        applyFocus();
    }
    if (document.body.classList.contains('focus')) {
        setTxt($('bb-time'), fmtDur(s.timerMs / 1000));
        setTxt($('bb-w'), s.grams.toFixed(1));
        setTxt($('bb-f'), s.flowGps.toFixed(1));
        setTxt($('bb-r'), dose > 0 ? `1:${(s.grams / dose).toFixed(1)}` : '–');
        setCss($('bb-flow-fill'), 'width', `${flowPct.toFixed(1)}%`);
        const prog = $('bb-bar');
        if (waterTgt <= 0) {
            setTxt($('bb-target'), '');
            setTxt($('bb-delta'), '');
            setCss(prog, 'width', '0%');
            prog.classList.remove('full');
        } else {
            const rem = waterTgt - s.grams;
            setTxt($('bb-target'), `目标 ${Math.round(waterTgt)} g`);
            setTxt($('bb-delta'), rem > 0.2 ? `还差 ${rem.toFixed(1)} g` : `+${Math.abs(rem).toFixed(1)} g ✓`);
            setCss(prog, 'width', `${Math.min(100, Math.max(0, s.grams / waterTgt * 100)).toFixed(1)}%`);
            prog.classList.toggle('full', s.grams >= waterTgt);
        }
    }

    updateChartHint();
    recorder.updateStatus(s);
}

// --- brew focus mode --------------------------------------------------------

let brewOn = false, focusDismissed = false, focusManual = false;
const focusPrefEl = $('focus-toggle');
focusPrefEl.checked = localStorage.getItem('focus-view') !== '0';
focusPrefEl.onchange = () =>
    localStorage.setItem('focus-view', focusPrefEl.checked ? '1' : '0');

let lastBezelTap = 0;
$('bezel').addEventListener('pointerdown', e => {
    if (e.target.closest('button')) return;
    const dt = e.timeStamp - lastBezelTap;
    lastBezelTap = dt < 350 ? 0 : e.timeStamp;
    if (dt >= 350) return;
    toggleFocusManual();
});
$('btn-enter-focus').onclick = () => {
    focusManual = true;
    focusDismissed = false;
    buzz(10);
    applyFocus();
};
function toggleFocusManual() {
    if (!live) return;
    focusManual = !focusManual;
    focusDismissed = !focusManual;
    if (focusManual) buzz(10);
    applyFocus();
}

function applyFocus() {
    const on = (focusManual ||
                (brewOn && focusPrefEl.checked && !focusDismissed))
               && curPage === 'weigh';
    if (document.body.classList.contains('focus') === on) return;
    document.body.classList.toggle('focus', on);
    if (on) {
        const b = beanCache.find(x => x.id === curBean);
        setTxt($('bb-bean'), b ? b.name : (curResolved?.stages?.length ? curResolved.name : ''));
        setTxt($('bb-time'), fmtDur(lastTimerMs / 1000));
        setTxt($('bb-w'), lastGrams.toFixed(1));
        setTxt($('bb-f'), lastFlowGps.toFixed(1));
    } else {
        screenDirtyUntil = performance.now() + 400;
    }
    requestAnimationFrame(() => {
        const el = $('chart');
        if (chart.visible && el.clientWidth && el.clientHeight)
            chart.resize(el.clientWidth, el.clientHeight);
    });
}
$('bb-exit').onclick = () => {
    focusDismissed = true;
    focusManual = false;
    applyFocus();
};
$('bb-fs').onclick = () => {
    if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
        document.exitFullscreen?.().catch(() => {});
    }
};

// auto-timer on pour
let pourOnAt = null, pourArmed = true, pourQuietAt = null;
function autoTimer(s, tMs) {
    if (!pourArmed) {
        if (Math.abs(s.flowGps) < 0.5) {
            pourQuietAt ??= tMs;
            if (tMs - pourQuietAt > 2000) pourArmed = true;
        } else pourQuietAt = null;
    }
    if (!live || s.timerState !== 0 || !autoTimerEl.checked) {
        pourOnAt = null;
        return;
    }
    if (s.flowGps > 1.5) {
        pourOnAt ??= tMs;
        if (pourArmed && tMs - pourOnAt > 800) {
            pourArmed = false;
            cmd(OP.timerToggle);
            toast('检测到注水，已自动开始计时');
        }
    } else if (s.flowGps < 0.5) {
        pourOnAt = null;
    }
}

function updateChartHint() {
    const el = $('chart-empty');
    if (chart.x.length) { el.hidden = true; return; }
    el.hidden = false;
    setTxt(el, live
        ? (autoTimerEl?.checked ? '开始计时或注水后自动绘制曲线' : '开始计时后自动绘制曲线')
        : '连接秤或点击「体验模拟秤」显示实时曲线');
}
function clearChart() { chart.clear(); updateChartHint(); }

$('chart-legend')?.addEventListener('click', e => {
    const btn = e.target.closest('button[data-series]');
    if (!btn) return;
    const idx = +btn.dataset.series;
    const show = btn.classList.contains('off');
    btn.classList.toggle('off', !show);
    btn.setAttribute('aria-pressed', String(show));
    chart.setSeriesVisible(idx, show);
});

setInterval(() => {
    const el = $('sr-live');
    if (!live || document.hidden) { setTxt(el, ''); return; }
    const ms = lastTimerMs;
    setTxt(el,
        `重量 ${lastGrams.toFixed(1)} g，计时 ` +
        `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`);
}, 1000);

// --- commands & simulator ---------------------------------------------------

const OP = {
    tare: 1, timerToggle: 2, timerReset: 3, mode: 4, unit: 5,
    calZero: 6, calSpan: 7, sleep: 8,
};

const sim = new ScaleSim({
    onFrame: (m, t) => showFrame(m, t),
    onStatus: kind => {
        if (kind === 'demo') setConn('demo');
        else if (!link.connected && link.status === 'idle') setConn('idle');
    },
});

function cmd(op, arg = 0) {
    if (sim.active) {
        sim.handleCommand(op, arg);
        return Promise.resolve();
    }
    return link.send(Screen.encodeCommand(op, arg))
        .catch(() => toast('指令未送达，正在重连'));
}

$('btn-tare').onclick = () => { buzz(12); cmd(OP.tare); };
$('btn-long').onclick = () => { buzz(20); cmd(OP.timerToggle); };
$('btn-reset').onclick = () => { buzz([10, 40, 10]); cmd(OP.timerReset); };

$('page-weigh').addEventListener('pointerdown', e => {
    if (live) return;
    if (!e.target.closest('.keys, .segrow, #btn-weigh')) return;
    toast('先连接秤或启动模拟秤');
    const b = $('btn-ble');
    b.classList.remove('nudge'); void b.offsetWidth; b.classList.add('nudge');
});
$('btn-sleep').onclick = () =>
    armConfirm($('btn-sleep'), sim.active ? '退出？' : '确认？', () => cmd(OP.sleep));

$('seg-mode').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    if (b.getAttribute('aria-checked') !== 'true') cmd(OP.mode);
});
$('seg-unit').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    if (b.getAttribute('aria-checked') !== 'true') cmd(OP.unit, +b.dataset.v);
});

// simulator controls
let simRate = 5.5;
const simPourBtn = $('sim-pour');
const setSimPour = on => {
    if (!sim.active) return;
    sim.setPouring(on, simRate);
    simPourBtn.classList.toggle('pouring', on);
};
simPourBtn.addEventListener('pointerdown', e => { e.preventDefault(); setSimPour(true); });
addEventListener('pointerup', () => setSimPour(false));
addEventListener('pointercancel', () => setSimPour(false));

document.querySelectorAll('[data-simrate]').forEach(b => {
    b.onclick = () => {
        simRate = Number(b.dataset.simrate);
        document.querySelectorAll('[data-simrate]').forEach(x => x.classList.toggle('on', x === b));
        if (sim.manualPour) sim.setPouring(true, simRate);
    };
});
$('sim-auto').onclick = () => {
    if (!sim.active) return;
    const tgt = (curResolved?.stages?.length ? curResolved.waterTargetG : targetG()) || 240;
    const stages = curResolved?.stages?.length ? curResolved.stages : null;
    if (!chartToggle.checked) { chartToggle.checked = true; applyChartVis(); }
    sim.startScriptedBrew({ targetG: tgt, stages });
    toast(stages ? `演示：${curResolved.name}` : '演示：三段 V60 手冲');
};
$('sim-cup').onclick = () => {
    if (!sim.active) return;
    const on = sim.toggleCup();
    $('sim-cup').textContent = on ? '移杯' : '放杯';
};
$('sim-speed').onclick = () => {
    const next = sim.speed === 1 ? 3 : 1;
    sim.setSpeed(next);
    $('sim-speed').textContent = `${next}×`;
};
$('sim-exit').onclick = () => sim.stop();

function startDemo() {
    if (link.connected) link.disconnect();
    switchPage('weigh');
    sim.start();
    toast('已进入虚拟模拟秤：按住注水或点击「演示冲煮」');
}
$('btn-demo').onclick = startDemo;
$('btn-data-demo').onclick = startDemo;

// calibration wizard
function calStepDone() {
    const z = $('step-zero'), sp = $('step-span');
    z.classList.toggle('done', calDone.zero);
    z.classList.toggle('current', !calDone.zero);
    sp.classList.toggle('current', calDone.zero && !calDone.span);
    sp.classList.toggle('done', calDone.span);
}
$('btn-calzero').onclick = async () => {
    try {
        await cmd(OP.calZero, 0);
        calDone.zero = true;
        calStepDone();
        cueTick();
        toast('零点已记录');
    } catch { toast('指令未送达，正在重连'); }
};
$('btn-calspan').onclick = async () => {
    try {
        await cmd(OP.calSpan, Math.round(parseFloat($('cal-mass').value || '100') * 100));
        calDone.span = true;
        calStepDone();
        cueSave();
        toast('校准完成');
    } catch { toast('指令未送达，正在重连'); }
};
document.querySelectorAll('[data-calmass]').forEach(b => {
    b.onclick = () => { $('cal-mass').value = b.dataset.calmass; buzz(6); };
});

// global keyboard shortcuts
addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (document.querySelector('dialog[open]')) return;
    if (!$('scan-ov').hidden) return;
    const t = e.target;
    if (t.closest('input, select, textarea') || t.isContentEditable) return;
    if (e.key === '?') {
        e.preventDefault();
        $('shortcuts-sheet').showModal();
        return;
    }
    if (!live) return;
    if (e.key === 't' || e.key === 'T') cmd(OP.tare);
    else if (e.key === 'l' || e.key === 'L') cmd(OP.timerToggle);
    else if (e.key === 'r' || e.key === 'R') cmd(OP.timerReset);
    else if (e.key === 'm' || e.key === 'M') cmd(OP.mode);
    else if ((e.key === 'f' || e.key === 'F') && curPage === 'weigh') toggleFocusManual();
    else if (e.code === 'Space' && sim.active && curPage === 'weigh') {
        e.preventDefault();
        if (!e.repeat) setSimPour(true);
    }
});
addEventListener('keyup', e => {
    if (e.code === 'Space' && sim.active) setSimPour(false);
});

// --- bluetooth link ---------------------------------------------------------

const bleBtn = $('btn-ble');
const offMsg = $('off-msg');
const offBtn = $('btn-off-connect');

function setConn(kind) {
    bleBtn.className = `st-${kind}`;
    bleBtn.classList.remove('arming');
    delete bleBtn.dataset.armed;
    offBtn.hidden = true;
    $('btn-demo').hidden = true;
    switch (kind) {
    case 'live':
        bleBtn.textContent = '已连接';
        bleBtn.disabled = false;
        offMsg.textContent = '';
        setLive(true);
        clearChart();
        break;
    case 'demo':
        bleBtn.textContent = '模拟秤';
        bleBtn.disabled = false;
        offMsg.textContent = '';
        setLive(true);
        clearChart();
        break;
    case 'connecting':
        bleBtn.textContent = '正在连接…';
        bleBtn.disabled = true;
        offMsg.textContent = '正在连接…';
        setLive(false);
        break;
    case 'reconnecting':
        bleBtn.textContent = '重连中…';
        bleBtn.disabled = false;
        offMsg.textContent = '连接中断，正在重连…';
        setLive(false);
        break;
    case 'unsupported':
        bleBtn.textContent = '浏览器不支持蓝牙';
        bleBtn.disabled = true;
        offMsg.textContent = '此浏览器不支持 Web 蓝牙，可用 Chrome / Edge 或先体验模拟秤';
        $('btn-demo').hidden = false;
        setLive(false);
        break;
    default:
        bleBtn.textContent = '连接秤';
        bleBtn.disabled = false;
        offMsg.textContent = '秤未连接';
        offBtn.hidden = false;
        $('btn-demo').hidden = false;
        setLive(false);
    }
    updateChartHint();
}

const link = new ScaleLink({
    bluetooth: navigator.bluetooth,
    uuids: Screen.bleUuids(),
    onFrame: (bytes, t) => {
        if (sim.active) sim.stop();
        const m = Screen.decodeFrame(new Uint8Array(
            bytes.buffer, bytes.byteOffset, bytes.byteLength));
        if (m) showFrame(m, t);
    },
    onStatus: kind => {
        if (!sim.active) setConn(kind);
    },
});

async function connectOrDisconnect() {
    if (sim.active) {
        armConfirm(bleBtn, '退出模拟？', () => sim.stop());
        return;
    }
    if (link.connected || link.status === 'reconnecting') {
        armConfirm(bleBtn, '断开连接？', () => link.disconnect());
        return;
    }
    try { await link.connect(); }
    catch { /* cancelled or failed */ }
}
bleBtn.onclick = connectOrDisconnect;
offBtn.onclick = () => {
    if (sim.active) sim.stop();
    connectOrDisconnect();
};

link.autoConnect();

document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    link.resume();
    keepScreen(live);
    screenDirtyUntil = performance.now() + 400;
    if (chart.visible) chart.redraw();
});
addEventListener('focus', () => link.resume());

// --- recording --------------------------------------------------------------

const recStatus = $('rec-status');
const recTxt = $('rec-txt');

const recorder = {
    frames: [], on: false, lastTimerMs: 0, breakBefore: false,
    onFrame(m, t) {
        const s = m.snap;
        if (!this.on) {
            if (s.timerState === 1 || s.timerState === 2) this.start();
        } else if (s.timerState === 0) {
            this.stop();
        } else if (s.timerMs < this.lastTimerMs) {
            this.stop();
            this.start();
        }
        if (this.on && s.timerState === 1) {
            this.frames.push({ t: Math.round(t), ...m,
                ...(this.breakBefore ? { breakBefore: true } : {}) });
            this.breakBefore = false;
        }
        if (this.on && s.timerState === 2) this.breakBefore = true;
        this.lastTimerMs = s.timerMs;
    },
    start() {
        this.on = true; this.frames = []; this.breakBefore = false;
        this.startedAt = Date.now();
        $('rec-info').textContent = '';
    },
    stop() {
        this.on = false;
        $('btn-dl').disabled = this.frames.length === 0;
        if (this.frames.length && this.frames.length < 10) {
            $('rec-info').textContent = '录制太短，未保存';
        } else if (!this.frames.length) {
            $('rec-info').textContent = '';
        }
        saveBrew(this.frames, this.startedAt, sim.active)
            .catch(e => toast(`保存失败：${e.message || e}`));
    },
    updateStatus(s) {
        if (!this.on) {
            setCls(recStatus, '');
            setTxt(recTxt, '计时开始后自动录制');
            return;
        }
        const dur = fmtDur(s.timerMs / 1000);
        if (s.timerState === 2) {
            setCls(recStatus, 'paused');
            setTxt(recTxt, `已暂停 ${dur}`);
        } else {
            setCls(recStatus, 'on');
            setTxt(recTxt, `录制中 ${dur}`);
        }
    },
};

$('btn-dl').onclick = () => {
    const body = recorder.frames.map(f => JSON.stringify(f)).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([body], { type: 'application/jsonl' }));
    a.download = `coffee-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`;
    a.click();
    URL.revokeObjectURL(a.href);
};
$('btn-clear').onclick = clearChart;

// --- pages (hash routing) ---------------------------------------------------

const PAGES = ['weigh', 'beans', 'cal', 'data'];
let curPage = 'weigh';
const scrollMem = {};
function switchPage(name) {
    if (!PAGES.includes(name)) name = 'weigh';
    scrollMem[curPage] = scrollY;
    curPage = name;
    for (const p of PAGES) $(`page-${p}`).classList.toggle('active', p === name);
    document.querySelectorAll('#tabbar a').forEach(a => {
        const on = a.dataset.page === name;
        a.classList.toggle('active', on);
        if (on) a.setAttribute('aria-current', 'page');
        else a.removeAttribute('aria-current');
    });
    if (name === 'weigh') screenDirtyUntil = performance.now() + 400;
    if (name === 'data') refreshCacheStats();
    requestAnimationFrame(() => scrollTo(0, scrollMem[name] ?? 0));
    applyFocus();
    if (location.hash !== `#${name}`) location.hash = name;
}
addEventListener('hashchange', () => switchPage(location.hash.slice(1)));
switchPage(location.hash.slice(1) || 'weigh');

// --- brew setup + library ---------------------------------------------------

const doseIn = $('dose');
const ratioIn = $('ratio');

function doseVal() { return parseFloat(doseIn.value) || 0; }
function ratioVal() { return parseFloat(ratioIn.value) || 0; }
function targetG() { return doseVal() * ratioVal(); }

let curBean = localStorage.getItem('curBean');
curBean = curBean ? +curBean : null;
const curBeanId = () => curBean;

function syncBeanPick() {
    const b = beanCache.find(b => b.id === curBean);
    if (curBean !== null && !b) curBean = null;
    $('bean-pick').classList.toggle('empty', !b);
    $('bean-pick-name').textContent = b ? b.name : '选择豆子';
    $('bean-pick-sub').textContent =
        b ? [b.brand, b.process].filter(Boolean).join(' · ') : '';
}

function doseChanged() {
    localStorage.setItem('dose', doseIn.value);
    updateTarget();
}
function ratioChanged() {
    localStorage.setItem('ratio', ratioIn.value);
    updateTarget();
}
function updateTarget() {
    const t = targetG();
    $('v-target').textContent = t > 0 ? String(Math.round(t)) : '–';
    chart.setTarget(t > 0 ? t : null);
    chart.setDose(doseVal());
    syncRecipeGuide();
}

function applyBeanDefaults() {
    const b = beanCache.find(b => b.id === curBean);
    if (b?.dose) { doseIn.value = b.dose; doseChanged(); }
    if (b?.ratio) { ratioIn.value = b.ratio; ratioChanged(); }
    if (b?.recipeId) {
        curRecipeId = b.recipeId;
        localStorage.setItem('curRecipe', curRecipeId);
        syncRecipeGuide();
    }
}

function selectBean(id) {
    curBean = id;
    localStorage.setItem('curBean', id === null ? '' : String(id));
    syncBeanPick();
    applyBeanDefaults();
    pickGhost();
}

doseIn.value = localStorage.getItem('dose') || '18';
ratioIn.value = localStorage.getItem('ratio') || '15';
doseIn.addEventListener('change', doseChanged);
ratioIn.addEventListener('change', ratioChanged);
updateTarget();

$('btn-weigh').onclick = () => {
    doseIn.value = lastGrams.toFixed(1);
    doseChanged();
    buzz(10);
};

// −/+ steppers
addEventListener('pointerdown', e => {
    const b = e.target.closest('.stepper button[data-step]');
    if (!b) return;
    e.preventDefault();
    const input = b.parentElement.querySelector('input');
    const step = +b.dataset.step;
    const min = input.min === '' ? -Infinity : +input.min;
    const max = input.max === '' ? Infinity : +input.max;
    const tick = () => {
        const v = Math.round(((parseFloat(input.value) || 0) + step) * 100) / 100;
        input.value = Math.min(max, Math.max(min, v));
        input.dispatchEvent(new Event('change', { bubbles: true }));
    };
    tick(); buzz(6);
    let iv = 0, n = 0;
    const t = setTimeout(() => {
        iv = setInterval(() => {
            tick();
            if (++n === 10) { clearInterval(iv); iv = setInterval(tick, 35); }
        }, 90);
    }, 400);
    const up = () => { clearTimeout(t); clearInterval(iv); };
    addEventListener('pointerup', up, { once: true });
    addEventListener('pointercancel', up, { once: true });
});

addEventListener('change', e => {
    const inp = e.target;
    if (!inp.matches?.('input[type=number]')) return;
    const v = parseFloat(inp.value);
    if (isNaN(v)) return;
    const lo = inp.min === '' ? -Infinity : +inp.min;
    const hi = inp.max === '' ? Infinity : +inp.max;
    const c = Math.min(hi, Math.max(lo, v));
    if (c !== v) inp.value = String(c);
}, true);

const autoTastingEl = $('autotasting-toggle');
autoTastingEl.checked = localStorage.getItem('auto-tasting') !== '0';
autoTastingEl.onchange = () =>
    localStorage.setItem('auto-tasting', autoTastingEl.checked ? '1' : '0');

async function saveBrew(frames, startedAt, isDemo = false) {
    if (frames.length < 10) return;
    const curves = recordedCurves(frames);
    const { t, w } = curves;
    const b = beanCache.find(x => x.id === curBeanId());
    const brew = {
        beanId: curBeanId(),
        date: new Date(startedAt).toISOString(),
        durationS: +t[t.length - 1].toFixed(1),
        dose: doseVal(),
        liquid: +w[w.length - 1].toFixed(1),
        rating: 0, fav: false,
        tempC: b?.tempC || '',
        grind: b?.grind || '',
        brewer: b?.brewer || '',
        recipeId: curRecipeId !== 'free' ? curRecipeId : '',
        ...curves,
    };

    if (isDemo) {
        $('rec-info').textContent = `模拟完成 ${brew.liquid} g，用时 ${fmtDur(brew.durationS)}`;
        if (autoTastingEl.checked) openTasting(brew, true);
        return;
    }

    const newId = await DB.brews.add(brew);
    brew.id = newId;
    let beanTxt = '';
    if (b) {
        beanTxt = `，归入 ${b.name}`;
        let dirty = false;
        if (b.dose !== brew.dose || b.ratio !== ratioVal()) {
            b.dose = brew.dose;
            if (ratioVal()) b.ratio = ratioVal();
            dirty = true;
        }
        if (b.remainingG > 0 && brew.dose > 0) {
            b.remainingG = Math.max(0, +(b.remainingG - brew.dose).toFixed(1));
            dirty = true;
        }
        if (dirty) await DB.beans.update(b);
    }
    $('rec-info').textContent =
        `已保存 ${brew.liquid} g，用时 ${fmtDur(brew.durationS)}${beanTxt}`;
    cueSave();
    toast('冲煮记录已保存');
    await renderBeans();
    if (autoTastingEl.checked) openTasting(brew, false);
}

let beanCache = [], brewCache = [];
const openBeans = new Set(), openBrews = new Set();
let favOnly = false;

function beanName(id) {
    const b = beanCache.find(b => b.id === id);
    return b ? b.name : '未归档';
}

function stars(rating, id) {
    let h = '<span class="stars">';
    for (let i = 1; i <= 5; i++) {
        h += `<span data-rate="${id}:${i}" class="${i <= rating ? 'on' : ''}">★</span>`;
    }
    return h + '</span>';
}

function sparkline(w) {
    const ws = w.w || [], n = ws.length;
    if (n < 4) return '';
    const mx = Math.max(...ws) || 1, stride = Math.max(1, Math.floor(n / 60));
    const pts = [];
    for (let i = 0; i < n; i += stride)
        pts.push(`${(i / (n - 1) * 44).toFixed(1)},${(19 - ws[i] / mx * 17).toFixed(1)}`);
    return `<svg class="spark" viewBox="0 0 44 20" aria-hidden="true"><polyline points="${pts.join(' ')}"/></svg>`;
}

function freshnessBadge(roastDate) {
    if (!roastDate) return '';
    const d = Date.parse(roastDate);
    if (isNaN(d)) return '';
    const days = Math.floor((Date.now() - d) / 86400000);
    if (days < 0 || days > 365) return '';
    const cls = days <= 3 ? 'resting' : days <= 35 ? '' : 'old';
    return `<span class="fresh-badge ${cls}">${days <= 3 ? `养豆 ${days}天` : `${days}天`}</span>`;
}

function invBadge(b) {
    if (!(b.bagWeight > 0) && !(b.remainingG > 0)) return '';
    const bag = b.bagWeight || b.remainingG;
    const rem = b.remainingG ?? bag;
    const pct = Math.max(0, Math.min(100, (rem / bag) * 100));
    return `<span class="inv-bar"><span class="inv-track"><i style="width:${pct.toFixed(0)}%"></i></span>${rem}g</span>`;
}

function beanCard(b, bs) {
    const id = b ? b.id : 0;
    const open = openBeans.has(id);
    const recOpts = allRecipes(customRecipes).map(r =>
        `<option value="${esc(r.id)}"${(b?.recipeId || '') === r.id ? ' selected' : ''}>${esc(r.name)}</option>`
    ).join('');
    const meta = b ? `
      <div class="bean-actions-row">
        <button type="button" class="small primary" data-usebean="${b.id}">去冲煮</button>
        <span class="spacer"></span>
        <button type="button" class="textbtn danger-text" data-delbean="${b.id}">删除豆子</button>
      </div>
      <div class="bean-meta">
        <label>名称<input data-bf="name" data-bid="${b.id}" value="${esc(b.name)}"></label>
        <label>品牌<input data-bf="brand" data-bid="${b.id}" data-sugg="brand" value="${esc(b.brand)}"></label>
        <label>处理法<input data-bf="process" data-bid="${b.id}" data-sugg="process" value="${esc(b.process)}"></label>
        <label>豆种<input data-bf="variety" data-bid="${b.id}" data-sugg="variety" value="${esc(b.variety)}"></label>
        <label>庄园<input data-bf="estate" data-bid="${b.id}" data-sugg="estate" value="${esc(b.estate)}"></label>
        <label>烘焙日期<input type="date" data-bf="roastDate" data-bid="${b.id}" value="${esc(b.roastDate || '')}"></label>
        <label>默认粉量 g<input type="number" step="0.1" min="0" data-bf="dose" data-bid="${b.id}" value="${b.dose || ''}"></label>
        <label>总克重 g<input type="number" step="1" min="0" data-bf="bagWeight" data-bid="${b.id}" value="${b.bagWeight || ''}"></label>
        <label>余量 g<input type="number" step="0.1" min="0" data-bf="remainingG" data-bid="${b.id}" value="${b.remainingG ?? ''}"></label>
        <label>默认水温 °C<input type="number" step="1" min="50" max="100" data-bf="tempC" data-bid="${b.id}" value="${b.tempC || ''}"></label>
        <label>默认研磨度<input data-bf="grind" data-bid="${b.id}" value="${esc(b.grind || '')}"></label>
        <label>绑定配方<select data-bf="recipeId" data-bid="${b.id}"><option value="">不指定</option>${recOpts}</select></label>
        <label class="wide">备注<textarea rows="2" data-bf="note" data-bid="${b.id}">${esc(b.note)}</textarea></label>
      </div>` : '';
    const rows = bs.map(w => `
      <div class="brew ${openBrews.has(w.id) ? 'open' : ''}">
        <div class="brew-head ${selBrews.has(w.id) ? 'sel' : ''}" role="button" tabindex="0"
             aria-expanded="${openBrews.has(w.id)}" data-brewhead="${w.id}">
          <span class="tw">▸</span>
          <span class="brew-meta">
            <span class="meta">${w.date.slice(5, 16).replace('T', ' ')}</span>
            <span class="meta">${w.dose || '?'} → ${w.liquid} g</span>
            ${w.dose ? `<span class="meta">1:${(w.liquid / w.dose).toFixed(1)}</span>` : ''}
            <span class="meta">${fmtDur(w.durationS)}</span>
          </span>
          ${sparkline(w)}
          <span class="brew-side">
            ${stars(w.rating, w.id)}
            <button class="fav ${w.fav ? 'on' : ''}" data-fav="${w.id}"
                    aria-pressed="${w.fav ? 'true' : 'false'}" aria-label="收藏">♥</button>
          </span>
        </div>
        <div class="fold" ${openBrews.has(w.id) ? '' : 'inert'}><div>
          <div class="brew-detail" data-bd="${w.id}"></div>
        </div></div>
      </div>`).join('')
        || '<div class="empty">这支豆子还没有冲煮记录。</div>';
    const sub = b
        ? [b.brand && `<span class="meta"><i class="bdot" style="--bh:${
                brandHue(b.brand)}"></i>${esc(b.brand)}</span>`,
           b.process && `<span class="meta">${esc(b.process)}</span>`,
           b.variety && `<span class="meta">${esc(b.variety)}</span>`,
           (b.dose || b.ratio) && `<span class="meta">${
                b.dose ? `${b.dose}g` : ''}${b.dose && b.ratio ? ' ' : ''}${
                b.ratio ? `1:${b.ratio}` : ''}</span>`,
           freshnessBadge(b.roastDate),
           invBadge(b)]
            .filter(Boolean).join('')
        : '';
    const last = bs.length ? bs[0].date.slice(5, 10) : '';
    const rated = bs.filter(w => w.rating);
    const avg = rated.length
        ? (rated.reduce((s, w) => s + w.rating, 0) / rated.length).toFixed(1) : '';
    return `
    <div class="bean ${b ? '' : 'loose'} ${open ? 'open' : ''}">
      <div class="bean-head ${b && selBeans.has(id) ? 'sel' : ''}" role="button" tabindex="0"
           aria-expanded="${open}" data-beanhead="${id}">
        <span class="tw">▸</span>
        <span class="bh-main">
          <span class="bname">${b ? esc(b.name) : '未归档'}</span>
          <span class="bsub">${sub}</span>
        </span>
        <span class="bh-stat"><b>${bs.length}</b><span>次冲煮</span>${
          avg ? `<span class="bh-avg">★${avg}</span>` : ''}${
          last ? `<span>${last}</span>` : ''}</span>
      </div>
      <div class="fold" ${open ? '' : 'inert'}><div>
        <div class="bean-body">${meta}${rows}</div>
      </div></div>
    </div>`;
}

let beansLoaded = false;

async function renderBeans() {
    beanCache = await DB.beans.list();
    beanCache.sort((a, b) => {
        const ai = beanOrder.indexOf(a.id), bi = beanOrder.indexOf(b.id);
        return (ai < 0 ? 1e9 : ai) - (bi < 0 ? 1e9 : bi) || a.id - b.id;
    });
    brewCache = await DB.brews.list();
    brewCache.sort((a, b) => (a.date < b.date ? 1 : -1));
    beansLoaded = true;
    setTxt($('lib-stats'),
        `${beanCache.length} 支豆子 · ${brewCache.length} 条冲煮 · 约 ${
            (new Blob([JSON.stringify({ beans: beanCache, brews: brewCache })])
                .size / 1024).toFixed(0)} KB`);
    paintBeans();
}

function paintBeans() {
    if (!beansLoaded) return;
    syncBeanPick();
    $('bar-move').innerHTML = '<option value="-1">归档到…</option>' +
        '<option value="">未归档</option>' +
        beanCache.map(b => `<option value="${b.id}">${esc(b.name)}</option>`).join('');

    setTxt($('ov-beans'), String(beanCache.length));
    setTxt($('ov-brews'), String(brewCache.length));
    setTxt($('ov-favs'), String(brewCache.filter(w => w.fav).length));

    const qEl = $('bean-q'), sortEl = $('bean-sort');
    qEl.hidden = beanCache.length < 4 && !qEl.value;
    sortEl.hidden = beanCache.length < 2;
    $('bean-tools').hidden = qEl.hidden && sortEl.hidden;
    const q = qEl.value.trim().toLowerCase();
    const hit = b => [b.name, b.brand, b.process, b.variety, b.estate]
        .some(v => v && v.toLowerCase().includes(q));

    // O(N) grouping of brews by beanId
    const beanIds = new Set(beanCache.map(b => b.id));
    const byBean = new Map();
    const loose = [];
    for (const w of brewCache) {
        if (favOnly && !w.fav) continue;
        if (w.beanId !== null && beanIds.has(w.beanId)) {
            let list = byBean.get(w.beanId);
            if (!list) { list = []; byBean.set(w.beanId, list); }
            list.push(w);
        } else {
            loose.push(w);
        }
    }

    let groups = beanCache.map(b => ({ b, bs: byBean.get(b.id) || [] }));
    if (favOnly) groups = groups.filter(g => g.bs.length > 0);
    if (q) groups = groups.filter(g =>
        hit(g.b) || g.bs.some(w => w.note?.toLowerCase().includes(q)));

    const avgRate = g => {
        const r = g.bs.filter(w => w.rating);
        return r.length ? r.reduce((s, w) => s + w.rating, 0) / r.length : -1;
    };
    if (beanSort === 'recent')
        groups.sort((a, b) => (b.bs[0]?.date || '').localeCompare(a.bs[0]?.date || ''));
    else if (beanSort === 'name')
        groups.sort((a, b) => a.b.name.localeCompare(b.b.name, 'zh'));
    else if (beanSort === 'rating')
        groups.sort((a, b) => avgRate(b) - avgRate(a));
    if (loose.length && !q) groups.push({ b: null, bs: loose });

    const acc = $('bean-accordion');
    acc.querySelectorAll('.brew-detail').forEach(bd => bd._u?.destroy());
    acc.innerHTML = groups.length === 0
        ? (q || favOnly ? '<div class="empty">没有匹配的豆子或冲煮。</div>'
             : '<div class="empty">还没有豆子。添加第一支豆子后，冲煮记录会自动归到它名下。</div>')
        : groups.map(({ b, bs }) => beanCard(b, bs)).join('');
    renderBrandChips();
    pickGhost();
    if (suggFor && !suggFor.isConnected) hideSugg();

    for (const w of brewCache) {
        if (openBrews.has(w.id) && openBeans.has(w.beanId ?? 0)) mountBrewDetail(w);
    }
}

$('filter-fav').onclick = () => {
    favOnly = !favOnly;
    $('filter-fav').classList.toggle('on', favOnly);
    $('filter-fav').setAttribute('aria-pressed', String(favOnly));
    paintBeans();
};

const cmpSel = new Map();
const rawFlowSel = new Set();

function plotBrew(bd, w, phases) {
    const other = brewCache.find(x => x.id === cmpSel.get(w.id));
    const raw = rawFlowSel.has(w.id);
    return brewPlot(bd.querySelector('.bd-curve'), w.t, w.w,
                    raw ? w.f : brewFlow(w), other || null,
                    raw ? '设备流速' : '拟合流速', { phases, dose: w.dose });
}

function brewStats(w) {
    const t = w.t || [], ws = w.w || [];
    if (!t.length) return null;
    let first = null;
    for (let i = 0; i < t.length; i++) {
        if (first === null && ws[i] > 2) first = t[i];
    }
    return {
        ...flowStats(t, brewFlow(w)),
        firstDrop: first === null ? null : Math.round(first),
    };
}

function renderPhasePills(phaseInfo) {
    if (!phaseInfo?.phases?.length) return '';
    const pills = phaseInfo.phases.map(p =>
        `<span class="phase-pill ${p.kind === 'bloom' ? 'bloom' : ''}"><b>${esc(p.label)}</b>` +
        `<span>${fmtDur(p.startS)} · +${p.gainG}g · ${p.avgFlow}g/s</span></span>`
    ).join('');
    const dd = phaseInfo.drawdownS
        ? `<span class="phase-pill"><b>滴滤</b><span>${phaseInfo.drawdownS}s</span></span>` : '';
    return pills + dd;
}

function mountBrewDetail(w) {
    const bd = document.querySelector(`.brew-detail[data-bd="${w.id}"]`);
    if (!bd || bd.dataset.mounted) return;
    bd.dataset.mounted = '1';
    const others = brewCache.filter(x => x.id !== w.id);
    const st = brewStats(w);
    const phaseInfo = detectPourPhases(w);
    const other = brewCache.find(x => x.id === cmpSel.get(w.id));
    const cmpHtml = other
        ? `<div class="cmp-delta">对比参考：时长 ${w.durationS >= other.durationS ? '+' : ''}${(w.durationS - other.durationS).toFixed(1)}s · 液重 ${w.liquid >= other.liquid ? '+' : ''}${(w.liquid - other.liquid).toFixed(1)}g</div>`
        : '';
    bd.innerHTML = `
      <div class="bd-plot">
        <div class="bd-plot-head">
          <span class="bd-plot-chips">
            <span class="chip"><i class="chip-line ink"></i>重量 g</span>
            <span class="chip bd-ref-chip"${other ? '' : ' hidden'}><i class="chip-line ref"></i>参考 g</span>
          </span>
          <label class="bd-flow-choice">流速
            <select data-flow="${w.id}" aria-label="流速曲线">
              <option value="fit">重量拟合</option>
              <option value="raw"${rawFlowSel.has(w.id) ? ' selected' : ''}>设备记录</option>
            </select>
          </label>
        </div>
        <div class="bd-curve" aria-label="冲煮重量与流速曲线"></div>
        <div class="phase-strip">${renderPhasePills(phaseInfo)}</div>
        <p class="bd-caption">${rawFlowSel.has(w.id) ? '设备实时流速的原始记录。' : '流速由整段重量趋势拟合；背景色块为自动识别的注水阶段。'}</p>
      </div>
      <div class="bd-data">
        <div><span class="v">${w.date.slice(0, 16).replace('T', ' ')}</span></div>
        <div>${w.dose || '?'} g → <span class="v">${w.liquid} g</span>` +
        `${w.dose ? ` <span class="v">1:${(w.liquid / w.dose).toFixed(1)}</span>` : ''}</div>
        <div>${fmtDur(w.durationS)} · ${w.t.length} 个点</div>
        ${st ? `<div>首滴 ${st.firstDrop ?? '–'} s</div>
        <div class="bd-flow-stats"><span>均流 <b>${st.avg ?? '–'}</b></span><span>峰值 <b>${st.peak}</b></span><span>g/s</span></div>` : ''}
        <div class="bd-params">
          <label>水温°C<input type="number" min="50" max="100" data-bp="tempC" data-wid="${w.id}" value="${esc(w.tempC || '')}"></label>
          <label>研磨度<input data-bp="grind" data-wid="${w.id}" value="${esc(w.grind || '')}"></label>
          <label style="grid-column:1/-1">滤杯<input data-bp="brewer" data-wid="${w.id}" value="${esc(w.brewer || '')}"></label>
        </div>
        <textarea class="note" rows="2" data-note="${w.id}"
                  placeholder="备注：风味、改进…">${esc(w.note || '')}</textarea>
        ${others.length ? `<select class="cmp" data-cmp="${w.id}">
          <option value="">叠加对比…</option>
          ${others.map(x => `<option value="${x.id}">${
            esc(x.date.slice(5, 16).replace('T', ' '))} · ${
            esc(beanName(x.beanId))} · ${x.liquid} g</option>`).join('')}
        </select>` : ''}
        <div class="cmp-slot">${cmpHtml}</div>
        <select class="cmp" data-assign="${w.id}">
          <option value="">未归档</option>
          ${beanCache.map(b => `<option value="${b.id}"${
            w.beanId === b.id ? ' selected' : ''}>${esc(b.name)}</option>`).join('')}
        </select>
        <div class="row">
          <button type="button" data-taste="${w.id}">品鉴</button>
          <button type="button" data-card="${w.id}">分享卡片</button>
        </div>
        <div class="row">
          <button type="button" data-expbrew="${w.id}">导出 JSON</button>
          <button type="button" class="danger-text" data-delbrew="${w.id}">删除</button>
        </div>
      </div>`;
    const cmp = bd.querySelector('[data-cmp]');
    if (cmp) cmp.value = cmpSel.get(w.id) || '';
    bd._phases = phaseInfo.phases;
    bd._u = plotBrew(bd, w, phaseInfo.phases);
}

function exportBrew(w) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(w)], { type: 'application/json' }));
    a.download = `brew-${w.date.slice(0, 10)}-${beanName(w.beanId)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
}

function pop(el) {
    el.classList.remove('pop'); void el.offsetWidth; el.classList.add('pop');
}

function toggleFold(card, open, set, id) {
    card.classList.toggle('open', open);
    open ? set.add(id) : set.delete(id);
    card.querySelector(':scope > .bean-head, :scope > .brew-head')
        ?.setAttribute('aria-expanded', String(open));
    card.querySelector(':scope > .fold')?.toggleAttribute('inert', !open);
}

$('bean-accordion').addEventListener('click', async e => {
    const useBean = e.target.closest('[data-usebean]');
    if (useBean) {
        const id = +useBean.dataset.usebean;
        selectBean(id);
        switchPage('weigh');
        toast(`已切换豆子「${beanName(id)}」`);
        return;
    }
    const taste = e.target.closest('[data-taste]');
    if (taste) {
        const w = brewCache.find(x => x.id === +taste.dataset.taste);
        if (w) openTasting(w, false);
        return;
    }
    const cardBtn = e.target.closest('[data-card]');
    if (cardBtn) {
        const w = brewCache.find(x => x.id === +cardBtn.dataset.card);
        if (w) {
            const b = beanCache.find(x => x.id === w.beanId);
            await shareOrDownloadCard(w, b, detectPourPhases(w), brewStats(w), isDarkTheme(), toast);
        }
        return;
    }
    const rate = e.target.closest('[data-rate]');
    if (rate) {
        const [id, n] = rate.dataset.rate.split(':').map(Number);
        const w = brewCache.find(w => w.id === id);
        w.rating = (n === w.rating) ? 0 : n;
        rate.parentElement.querySelectorAll('[data-rate]').forEach(s =>
            s.classList.toggle('on', +s.dataset.rate.split(':')[1] <= w.rating));
        pop(rate); buzz(6);
        await DB.brews.update(w);
        return;
    }
    const fav = e.target.closest('[data-fav]');
    if (fav) {
        const w = brewCache.find(w => w.id === +fav.dataset.fav);
        w.fav = !w.fav;
        fav.classList.toggle('on', w.fav);
        fav.setAttribute('aria-pressed', String(w.fav));
        pop(fav); buzz(6);
        await DB.brews.update(w);
        pickGhost();
        return;
    }
    const exp = e.target.closest('[data-expbrew]');
    if (exp) {
        exportBrew(brewCache.find(w => w.id === +exp.dataset.expbrew));
        return;
    }
    const delB = e.target.closest('[data-delbrew]');
    if (delB) {
        const id = +delB.dataset.delbrew;
        const w = brewCache.find(x => x.id === id);
        openBrews.delete(id);
        await DB.brews.del(id);
        renderBeans();
        toast('已删除冲煮记录', { label: '撤销', fn: async () => {
            await DB.brews.update(w);
            renderBeans();
        } });
        return;
    }
    const delBean = e.target.closest('[data-delbean]');
    if (delBean) {
        const id = +delBean.dataset.delbean;
        armConfirm(delBean, '确认删除？冲煮会移到未归档', async () => {
            const bean = beanCache.find(b => b.id === id);
            const hit = brewCache.filter(w => w.beanId === id);
            for (const w of hit) {
                w.beanId = null;
                await DB.brews.update(w);
            }
            openBeans.delete(id);
            if (curBean === id) selectBean(null);
            await DB.beans.del(id);
            renderBeans();
            toast('已删除豆子', { label: '撤销', fn: async () => {
                if (bean) await DB.beans.update(bean);
                for (const w of hit) {
                    w.beanId = id;
                    await DB.brews.update(w);
                }
                openBeans.add(id);
                renderBeans();
            } });
        });
        return;
    }
    if (suppressHeadClick) { suppressHeadClick = false; return; }
    const head = e.target.closest('[data-brewhead], [data-beanhead]');
    if (head && editMode) { toggleSel(head); return; }
    const bh = e.target.closest('[data-brewhead]');
    if (bh) {
        const id = +bh.dataset.brewhead;
        const row = bh.closest('.brew');
        toggleFold(row, !row.classList.contains('open'), openBrews, id);
        if (openBrews.has(id)) {
            const w = brewCache.find(x => x.id === id);
            if (w) mountBrewDetail(w);
        }
        return;
    }
    const bnh = e.target.closest('[data-beanhead]');
    if (bnh) {
        const id = +bnh.dataset.beanhead;
        const card = bnh.closest('.bean');
        toggleFold(card, !card.classList.contains('open'), openBeans, id);
        if (openBeans.has(id)) {
            for (const w of brewCache) {
                if ((w.beanId ?? 0) === id && openBrews.has(w.id)) mountBrewDetail(w);
            }
        }
    }
});

// --- selection / reorder mode -----------------------------------------------

let editMode = false;
const selBeans = new Set(), selBrews = new Set();
let beanOrder = [];
try { beanOrder = JSON.parse(localStorage.getItem('beanOrder') || '[]'); } catch {}
let beanSort = localStorage.getItem('beanSort') || 'manual';

let lpTimer = 0, lpPt = null, suppressHeadClick = false, dragBean = null;
const beanAcc = $('bean-accordion');

function toggleSel(head) {
    const isBrew = head.dataset.brewhead !== undefined;
    if (!isBrew && head.dataset.beanhead === '0') return;
    const id = +(isBrew ? head.dataset.brewhead : head.dataset.beanhead);
    const set = isBrew ? selBrews : selBeans;
    set.has(id) ? set.delete(id) : set.add(id);
    head.classList.toggle('sel', set.has(id));
}
function enterEdit() {
    if (editMode) return;
    editMode = true;
    beanAcc.classList.add('editing');
    $('bean-bar').hidden = false;
}
function exitEdit() {
    editMode = false;
    selBeans.clear(); selBrews.clear();
    beanAcc.classList.remove('editing');
    $('bean-bar').hidden = true;
    for (const h of beanAcc.querySelectorAll('.sel')) h.classList.remove('sel');
}

beanAcc.addEventListener('pointerdown', e => {
    const head = e.target.closest('[data-brewhead], [data-beanhead]');
    if (!head) return;
    lpPt = { x: e.clientX, y: e.clientY };
    lpTimer = setTimeout(() => {
        lpTimer = 0;
        enterEdit();
        toggleSel(head);
        suppressHeadClick = true;
        const id = head.dataset.beanhead;
        if (id !== undefined && id !== '0' && beanSort === 'manual')
            dragBean = { id, armed: true };
    }, 450);
});
beanAcc.addEventListener('pointermove', e => {
    if (lpTimer && Math.hypot(e.clientX - lpPt.x, e.clientY - lpPt.y) > 10) {
        clearTimeout(lpTimer); lpTimer = 0;
    }
    if (!dragBean) return;
    if (dragBean.armed) {
        if (Math.abs(e.clientY - lpPt.y) < 6) return;
        dragBean.armed = false;
        beanAcc.classList.add('dragging');
        beanAcc.querySelector(`.bean-head[data-beanhead="${dragBean.id}"]`)
            ?.closest('.bean').classList.add('dragging');
    }
    e.preventDefault();
    const cards = [...beanAcc.querySelectorAll('.bean:not(.loose)')];
    const card = cards.find(c =>
        +c.querySelector('.bean-head').dataset.beanhead === dragBean.id);
    for (const c of cards) {
        if (c === card) continue;
        const r = c.getBoundingClientRect();
        if (e.clientY < r.top + r.height / 2) {
            beanAcc.insertBefore(card, c);
            return;
        }
    }
    beanAcc.insertBefore(card, beanAcc.querySelector('.bean.loose'));
});
const endPress = () => {
    if (lpTimer) { clearTimeout(lpTimer); lpTimer = 0; }
    if (dragBean && !dragBean.armed) {
        beanOrder = [...beanAcc.querySelectorAll('.bean:not(.loose) .bean-head')]
            .map(h => +h.dataset.beanhead);
        localStorage.setItem('beanOrder', JSON.stringify(beanOrder));
    }
    if (dragBean) {
        beanAcc.classList.remove('dragging');
        beanAcc.querySelector('.bean.dragging')?.classList.remove('dragging');
        dragBean = null;
    }
};
beanAcc.addEventListener('pointerup', endPress);
beanAcc.addEventListener('pointercancel', endPress);
beanAcc.addEventListener('contextmenu', e => {
    if (editMode || suppressHeadClick) e.preventDefault();
});

$('bar-all').onclick = () => {
    const allB = beanCache.map(b => b.id), allW = brewCache.map(w => w.id);
    const full = allB.every(i => selBeans.has(i)) && allW.every(i => selBrews.has(i));
    selBeans.clear(); selBrews.clear();
    if (!full) { allB.forEach(i => selBeans.add(i)); allW.forEach(i => selBrews.add(i)); }
    paintBeans();
};
$('bar-del').onclick = () => {
    if (!selBeans.size && !selBrews.size) { toast('先选中要删的项'); return; }
    armConfirm($('bar-del'), `确认删除 ${selBeans.size + selBrews.size} 项？`, async () => {
        for (const id of selBeans) {
            for (const w of brewCache.filter(w => w.beanId === id)) {
                w.beanId = null; await DB.brews.update(w);
            }
            openBeans.delete(id);
            await DB.beans.del(id);
        }
        for (const id of selBrews) { openBrews.delete(id); await DB.brews.del(id); }
        exitEdit(); renderBeans(); toast('已删除');
    });
};
$('bar-move').onchange = async () => {
    const v = $('bar-move').value;
    $('bar-move').value = '-1';
    if (v === '-1') return;
    const beanId = v === '' ? null : +v;
    let n = 0;
    for (const id of selBrews) {
        const w = brewCache.find(w => w.id === id);
        if (w && w.beanId !== beanId) { w.beanId = beanId; await DB.brews.update(w); n++; }
    }
    toast(n ? `已归档 ${n} 条记录` : '没有选中冲煮记录');
    exitEdit(); paintBeans();
};
$('bar-done').onclick = () => { exitEdit(); paintBeans(); };

$('bean-accordion').addEventListener('keydown', e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const head = e.target.closest('[data-brewhead], [data-beanhead]');
    if (!head || e.target !== head) return;
    e.preventDefault();
    head.click();
});

$('bean-accordion').addEventListener('change', async e => {
    const flow = e.target.closest('[data-flow]');
    if (flow) {
        const id = +flow.dataset.flow;
        if (flow.value === 'raw') rawFlowSel.add(id); else rawFlowSel.delete(id);
        const bd = flow.closest('.brew-detail'), w = brewCache.find(w => w.id === id);
        if (bd && w) {
            bd._u?.destroy(); bd._u = plotBrew(bd, w, bd._phases);
            bd.querySelector('.bd-plot > .bd-caption').textContent = flow.value === 'raw'
                ? '设备实时流速的原始记录。'
                : '流速由整段重量趋势拟合；背景色块为自动识别的注水阶段。';
        }
        return;
    }
    const asg = e.target.closest('[data-assign]');
    if (asg) {
        const w = brewCache.find(w => w.id === +asg.dataset.assign);
        w.beanId = asg.value === '' ? null : +asg.value;
        await DB.brews.update(w);
        toast(w.beanId === null ? '已移到未归档' : `已归入 ${beanName(w.beanId)}`);
        paintBeans();
        return;
    }
    const cmp = e.target.closest('[data-cmp]');
    if (cmp) {
        const wid = +cmp.dataset.cmp;
        if (cmp.value) cmpSel.set(wid, +cmp.value); else cmpSel.delete(wid);
        const bd = cmp.closest('.brew-detail');
        const w = brewCache.find(x => x.id === wid);
        if (bd && w) {
            bd._u?.destroy();
            bd._u = plotBrew(bd, w, bd._phases);
            const other = brewCache.find(x => x.id === cmpSel.get(w.id));
            const refChip = bd.querySelector('.bd-ref-chip');
            if (refChip) refChip.hidden = !other;
            bd.querySelector('.cmp-slot').innerHTML = other
                ? `<div class="cmp-delta">对比参考：时长 ${w.durationS >= other.durationS ? '+' : ''}${(w.durationS - other.durationS).toFixed(1)}s · 液重 ${w.liquid >= other.liquid ? '+' : ''}${(w.liquid - other.liquid).toFixed(1)}g</div>`
                : '';
        }
        return;
    }
    const bf = e.target.closest('[data-bf]');
    if (bf) {
        const b = beanCache.find(b => b.id === +bf.dataset.bid);
        const k = bf.dataset.bf;
        if (['dose', 'bagWeight', 'remainingG', 'tempC'].includes(k)) {
            b[k] = bf.value === '' ? '' : (parseFloat(bf.value) || 0);
            if (k === 'bagWeight' && (b.remainingG === undefined || b.remainingG === '')) {
                b.remainingG = b.bagWeight;
            }
        } else {
            b[k] = bf.value;
        }
        await DB.beans.update(b);
        if (k === 'brand') rememberBrand(b.brand);
        paintBeans();
        return;
    }
    const bp = e.target.closest('[data-bp]');
    if (bp) {
        const w = brewCache.find(x => x.id === +bp.dataset.wid);
        if (w) {
            w[bp.dataset.bp] = bp.value;
            await DB.brews.update(w);
            toast('参数已更新');
        }
        return;
    }
    const nt = e.target.closest('[data-note]');
    if (nt) {
        const w = brewCache.find(w => w.id === +nt.dataset.note);
        w.note = nt.value;
        await DB.brews.update(w);
        toast('备注已保存');
    }
});

// --- bean field suggestions -------------------------------------------------

const BRAND_KEY = 'bean-brands';
const getBrands = () => {
    try { return JSON.parse(localStorage.getItem(BRAND_KEY)) || []; }
    catch { return []; }
};

function brandHue(n) {
    let h = 0;
    for (const c of String(n)) h = (h * 31 + c.codePointAt(0)) >>> 0;
    return h % 360;
}

function rememberBrand(n) {
    n = String(n || '').trim();
    if (!n) return;
    const list = getBrands();
    if (list.includes(n)) return;
    list.push(n);
    localStorage.setItem(BRAND_KEY, JSON.stringify(list));
    renderBrandChips();
}
const PROCESS_PRESET = ['水洗', '日晒', '蜜处理', '厌氧日晒', '水洗厌氧', '酒桶发酵', '湿刨'];
const VARIETY_PRESET = ['瑰夏', '铁皮卡', '波旁', '卡杜拉', '卡蒂姆', 'SL28', 'SL34', '原生种', '帕卡马拉'];
const SUGG_PRESETS = { process: PROCESS_PRESET, variety: VARIETY_PRESET };

const suggEl = $('sugg');
let suggFor = null;

function suggVals(key) {
    const used = f => [...new Set(beanCache.map(b => b[f]).filter(Boolean))];
    const preset = key === 'brand' ? getBrands() : (SUGG_PRESETS[key] || []);
    return [...new Set([...preset, ...used(key)])];
}
function hideSugg() { suggEl.hidden = true; suggFor = null; }
function placeSugg() {
    if (!suggFor || !suggFor.isConnected) { hideSugg(); return; }
    const r = suggFor.getBoundingClientRect();
    suggEl.style.left = `${Math.max(8,
        Math.min(r.left, innerWidth - suggEl.offsetWidth - 8))}px`;
    const vh = visualViewport ? visualViewport.offsetTop + visualViewport.height : innerHeight;
    let top = r.bottom + 6;
    if (top + suggEl.offsetHeight > vh - 8)
        top = Math.max(8, r.top - suggEl.offsetHeight - 6);
    suggEl.style.top = `${top}px`;
}
function showSugg() {
    if (!suggFor || !suggFor.isConnected) { hideSugg(); return; }
    const cur = suggFor.value.trim(), q = cur.toLowerCase();
    const all = suggVals(suggFor.dataset.sugg).filter(v => v !== cur);
    let vals = q ? all.filter(v => v.toLowerCase().includes(q)) : all;
    if (!vals.length) vals = all;
    vals = vals.slice(0, 12);
    if (!vals.length) { suggEl.hidden = true; return; }
    suggEl.innerHTML = vals.map(v =>
        `<button type="button" class="sg-chip" data-v="${esc(v)}">${esc(v)}</button>`
    ).join('');
    suggEl.hidden = false;
    placeSugg();
}
document.addEventListener('focusin', e => {
    const inp = e.target.closest?.('input[data-sugg]');
    if (inp) { suggFor = inp; showSugg(); return; }
    if (suggFor && !(e.relatedTarget && suggEl.contains(e.relatedTarget))) hideSugg();
});
document.addEventListener('input', e => {
    if (e.target === suggFor) showSugg();
});
suggEl.addEventListener('pointerdown', e => {
    const c = e.target.closest('.sg-chip');
    if (!c || !suggFor) return;
    e.preventDefault();
    suggFor.value = c.dataset.v;
    suggFor.dispatchEvent(new Event('change', { bubbles: true }));
    suggFor.focus();
    hideSugg();
});
addEventListener('scroll', () => { if (suggFor) placeSugg(); }, { capture: true, passive: true });
visualViewport?.addEventListener('resize', () => { if (suggFor) placeSugg(); });

function renderBrandChips() {
    const box = $('brand-chips');
    if (!box) return;
    const beanN = new Map();
    for (const b of beanCache)
        if (b.brand) beanN.set(b.brand, (beanN.get(b.brand) || 0) + 1);
    const cur = $('bean-q').value.trim();
    box.innerHTML = getBrands().map(n => `
        <span class="bchip${cur === n ? ' on' : ''}" style="--bh:${brandHue(n)}">
          <button type="button" class="bf" data-brand="${esc(n)}"
                  aria-pressed="${cur === n}" title="按品牌筛选">${esc(n)}${
            beanN.has(n) ? `<i>${beanN.get(n)}</i>` : ''}</button>
          <button type="button" class="bx" data-branddel="${esc(n)}"
                  aria-label="删除品牌 ${esc(n)}" title="删除">×</button>
        </span>`).join('') || '<span class="dim">还没有</span>';
    box.querySelector('.bchip.on')
        ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

$('brand-form').addEventListener('submit', e => {
    e.preventDefault();
    const inp = $('brand-new');
    const names = inp.value.split(/[,，、\s]+/).map(s => s.trim()).filter(Boolean);
    if (!names.length) return;
    const list = getBrands();
    let added = 0;
    for (const n of names) if (!list.includes(n)) { list.push(n); added++; }
    localStorage.setItem(BRAND_KEY, JSON.stringify(list));
    inp.value = '';
    renderBrandChips();
    toast(added ? `已添加 ${added} 个品牌` : '品牌已存在');
});
$('brand-chips').addEventListener('click', e => {
    const del = e.target.closest('[data-branddel]');
    if (del) {
        const n = del.dataset.branddel;
        const prev = getBrands();
        localStorage.setItem(BRAND_KEY, JSON.stringify(prev.filter(x => x !== n)));
        renderBrandChips();
        toast(`已删除品牌「${n}」`, { label: '撤销', fn: () => {
            localStorage.setItem(BRAND_KEY, JSON.stringify(prev));
            renderBrandChips();
        } });
        return;
    }
    const chip = e.target.closest('[data-brand]');
    if (!chip) return;
    const q = $('bean-q');
    q.value = q.value.trim() === chip.dataset.brand ? '' : chip.dataset.brand;
    q.hidden = false;
    paintBeans();
});

const beanNameIn = $('bean-name');
const addBeanBtn = $('btn-addbean');
beanNameIn.addEventListener('input', () => {
    addBeanBtn.disabled = !beanNameIn.value.trim();
});
$('bean-form').addEventListener('submit', async e => {
    e.preventDefault();
    const name = beanNameIn.value.trim();
    if (!name) return;
    beanNameIn.value = '';
    addBeanBtn.disabled = true;
    const id = await DB.beans.add({ name, dose: doseVal(), ratio: ratioVal() });
    openBeans.add(id);
    await renderBeans();
    selectBean(id);
});

function parseNoteMeta(note = '') {
    const out = {};
    const rd = note.match(/烘焙\s+(\d{4})[./年-](\d{1,2})[./月-](\d{1,2})/);
    if (rd) {
        out.roastDate = `${rd[1]}-${rd[2].padStart(2, '0')}-${rd[3].padStart(2, '0')}`;
    }
    const wt = note.match(/净含量\s+(\d+(?:\.\d+)?)\s*(kg|千克|g|克)/i);
    if (wt) {
        const v = parseFloat(wt[1]) * (/kg|千克/i.test(wt[2]) ? 1000 : 1);
        if (v > 0) { out.bagWeight = v; out.remainingG = v; }
    }
    return out;
}

initScan({
    toast,
    getBrands,
    listBeans: () => beanCache,
    selectBean: id => {
        selectBean(id);
        toast(`已选择「${beanName(id)}」`);
    },
    addBean: async f => {
        const extra = parseNoteMeta(f.note);
        const id = await DB.beans.add({ ...f, ...extra, dose: doseVal(), ratio: ratioVal() });
        if (f.brand) rememberBrand(f.brand);
        openBeans.add(id);
        await renderBeans();
        selectBean(id);
    },
});

// --- bean picker sheet ------------------------------------------------------

const beanSheet = $('bean-sheet'), bsQ = $('bs-q'), bsList = $('bs-list');
let bsKbIdx = -1;

function renderBsList() {
    bsKbIdx = -1;
    const q = bsQ.value.trim().toLowerCase();
    const beanIds = new Set(beanCache.map(b => b.id));
    const brewN = new Map(), lastD = new Map(), rateSum = new Map(), rateN = new Map();
    for (const w of brewCache) {
        if (w.beanId === null || !beanIds.has(w.beanId)) continue;
        brewN.set(w.beanId, (brewN.get(w.beanId) || 0) + 1);
        if (w.rating) {
            rateSum.set(w.beanId, (rateSum.get(w.beanId) || 0) + w.rating);
            rateN.set(w.beanId, (rateN.get(w.beanId) || 0) + 1);
        }
        if ((lastD.get(w.beanId) || '') < w.date) lastD.set(w.beanId, w.date);
    }
    const items = beanCache
        .filter(b => !q || [b.name, b.brand, b.process, b.variety, b.estate]
            .some(v => v && v.toLowerCase().includes(q)))
        .sort((x, y) => (lastD.get(y.id) || '').localeCompare(lastD.get(x.id) || '')
                        || x.name.localeCompare(y.name, 'zh'));
    const name = bsQ.value.trim();
    bsList.innerHTML =
        `<button class="bs-row${curBean === null ? ' sel' : ''}" data-id=""
           role="option" aria-selected="${curBean === null}">
           <span class="bh-main"><span class="bname dim">不选豆子</span></span></button>` +
        items.map(b => `
        <button class="bs-row${b.id === curBean ? ' sel' : ''}" data-id="${b.id}"
                role="option" aria-selected="${b.id === curBean}">
          <span class="bh-main">
            <span class="bname">${esc(b.name)}</span>
            <span class="bsub">${[b.brand && `<span class="meta"><i class="bdot"
                    style="--bh:${brandHue(b.brand)}"></i>${esc(b.brand)}</span>`,
                b.process && `<span class="meta">${esc(b.process)}</span>`,
                b.variety && `<span class="meta">${esc(b.variety)}</span>`]
                .filter(Boolean).join('')}</span>
          </span>
          <span class="bh-stat"><b>${brewN.get(b.id) || 0}</b><span>次冲煮</span>${
            rateN.has(b.id) ? `<span class="bh-avg">★${
                (rateSum.get(b.id) / rateN.get(b.id)).toFixed(1)}</span>` : ''}${
            lastD.has(b.id) ? `<span>${lastD.get(b.id).slice(5, 10)}</span>` : ''}</span>
        </button>`).join('') +
        (name && !beanCache.some(b => b.name === name)
            ? `<button class="bs-row bs-new" data-new="1">＋ 新建「${esc(name)}」</button>`
            : '') +
        (!items.length && !name ? '<div class="empty">没有匹配的豆子</div>' : '');
    bsList.scrollTop = 0;
}

$('bean-pick').onclick = () => {
    bsQ.value = '';
    renderBsList();
    beanSheet.showModal();
};
$('bs-close').onclick = () => beanSheet.close();
$('btn-bs-scan').onclick = () => {
    beanSheet.close();
    $('btn-scan').click();
};
bsQ.addEventListener('input', renderBsList);
bsQ.addEventListener('keydown', e => {
    const rows = [...bsList.querySelectorAll('.bs-row')];
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!rows.length) return;
        bsKbIdx = e.key === 'ArrowDown'
            ? (bsKbIdx + 1) % rows.length
            : (bsKbIdx <= 0 ? rows.length - 1 : bsKbIdx - 1);
        rows.forEach((r, i) => r.classList.toggle('kb-focus', i === bsKbIdx));
        rows[bsKbIdx].scrollIntoView({ block: 'nearest' });
        return;
    }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (bsKbIdx >= 0 && rows[bsKbIdx]) { rows[bsKbIdx].click(); return; }
    if (!bsQ.value.trim()) return;
    const row = bsList.querySelector('.bs-row[data-id]:not([data-id=""])')
        || bsList.querySelector('.bs-new');
    row?.click();
});
beanSheet.addEventListener('click', e => { if (e.target === beanSheet) beanSheet.close(); });
bsList.addEventListener('click', async e => {
    const row = e.target.closest('.bs-row');
    if (!row) return;
    beanSheet.close();
    if (row.dataset.new) {
        const name = bsQ.value.trim();
        if (!name) return;
        const id = await DB.beans.add({ name, dose: doseVal(), ratio: ratioVal() });
        openBeans.add(id);
        await renderBeans();
        selectBean(id);
        toast(`已添加「${name}」`);
        buzz(15);
        return;
    }
    selectBean(row.dataset.id === '' ? null : +row.dataset.id);
    buzz(8);
});

// --- recipe picker & custom recipe builder ----------------------------------

const recipeSheet = $('recipe-sheet');
const rsEditor = $('rs-editor');
const rsStagesBox = $('rs-stages-box');
const BUILTIN_RECIPES_IDS = new Set(BUILTIN_RECIPES.map(r => r.id));
let editingRecipeId = null;

function renderRecipeList() {
    const list = allRecipes(customRecipes);
    const dose = doseVal(), tgt = targetG();
    $('rs-list').innerHTML = list.map(r => {
        const res = resolveStages(r, dose, tgt);
        const isCustom = !BUILTIN_RECIPES_IDS.has(r.id);
        const stagesHtml = res.stages.map(s =>
            `<span>${esc(s.label)} ${fmtDur(s.startS)}${s.deltaG ? ` +${s.deltaG}g` : ''}</span>`
        ).join('');
        const actions = isCustom
            ? `<span class="rc-card-actions">
                 <button type="button" class="textbtn" data-rcedit="${esc(r.id)}">编辑</button>
                 <button type="button" class="textbtn danger-text" data-rcdel="${esc(r.id)}">删</button>
               </span>`
            : (r.id !== 'free'
                ? `<span class="rc-card-actions"><button type="button" class="textbtn" data-rcfork="${esc(r.id)}">微调</button></span>`
                : '');
        return `
          <div class="rc-card ${curRecipeId === r.id ? 'sel' : ''}" data-rcid="${esc(r.id)}" role="button" tabindex="0">
            <div class="rc-card-head">
              <b>${esc(r.name)}</b>
              <span class="spacer"></span>
              <span class="rc-card-meta">${r.totalS ? `${fmtDur(r.totalS)} · 1:${r.defaultRatio}` : '无分段'}</span>
              ${actions}
            </div>
            ${r.sub ? `<div class="rc-card-meta">${esc(r.sub)}</div>` : ''}
            ${stagesHtml ? `<div class="rc-stages-mini">${stagesHtml}</div>` : ''}
          </div>`;
    }).join('');
}

function stageValSpec(mode) {
    return mode === 'mult'
        ? { head: '累计 ×粉', step: '0.5', min: '0.5', max: '30', placeholder: '×粉' }
        : { head: '累计 %', step: '1', min: '1', max: '100', placeholder: '%' };
}

function applyModeToRow(item, mode) {
    const valIn = item.querySelector('.rs-st-val');
    const ddIn = item.querySelector('.rs-st-dd');
    const spec = stageValSpec(mode);
    valIn.step = spec.step;
    valIn.min = spec.min;
    valIn.max = spec.max;
    valIn.placeholder = spec.placeholder;
    valIn.disabled = ddIn.checked;
}

function addStageRow({ label = '', atS = 0, val = 3, isDrawdown = false, tip = '' } = {}) {
    const mode = $('rs-wmode').value;
    const item = document.createElement('div');
    item.className = 'rc-stage-item';
    item.innerHTML = `
      <div class="rc-stage-row">
        <input type="text" class="rs-st-lbl" placeholder="阶段名" value="${esc(label)}" required>
        <input type="number" class="rs-st-at" min="0" step="5" placeholder="秒" value="${atS}" required>
        <input type="number" class="rs-st-val" value="${val}" required>
        <label class="rc-stage-dd" title="滴滤阶段不额外注水"><input type="checkbox" class="rs-st-dd"${isDrawdown ? ' checked' : ''}></label>
        <button type="button" class="textbtn danger-text rs-st-del" aria-label="删段">✕</button>
      </div>
      <div class="rc-stage-sub">
        <span class="rc-stage-g"></span>
        <input type="text" class="rs-st-tip rc-stage-tip" placeholder="操作提示（可选）" value="${esc(tip)}" autocomplete="off">
      </div>`;
    applyModeToRow(item, mode);
    item.querySelector('.rs-st-dd').onchange = () => {
        applyModeToRow(item, $('rs-wmode').value);
        updateRecipePreview();
    };
    item.querySelector('.rs-st-del').onclick = () => {
        item.remove();
        syncBloomFromStages();
        updateRecipePreview();
    };
    rsStagesBox.appendChild(item);
}

function readStageItems() {
    const mode = $('rs-wmode').value;
    return [...rsStagesBox.querySelectorAll('.rc-stage-item')].map(item => {
        const label = item.querySelector('.rs-st-lbl').value.trim() || '注水';
        const atS = Math.max(0, Math.round(+item.querySelector('.rs-st-at').value || 0));
        const rawVal = Math.max(0.1, +item.querySelector('.rs-st-val').value || 0);
        const isDrawdown = item.querySelector('.rs-st-dd').checked;
        const tip = item.querySelector('.rs-st-tip').value.trim();
        const st = { label, atS, isDrawdown, tip };
        if (!isDrawdown) {
            if (mode === 'mult') st.doseMult = Math.round(rawVal * 100) / 100;
            else st.pct = Math.max(0.01, Math.min(1, rawVal / 100));
        }
        return st;
    });
}

function buildDraftRecipe() {
    const ratio = parseFloat($('rs-ratio').value) || 15;
    const icePct = Math.max(0, Math.min(0.7, (parseFloat($('rs-ice').value) || 0) / 100));
    const totalS = Math.max(15, parseInt($('rs-total').value, 10) || 150);
    const stages = readStageItems().sort((a, b) => a.atS - b.atS);
    return {
        id: editingRecipeId || 'draft',
        name: $('rs-name').value.trim() || '未命名',
        sub: $('rs-sub').value.trim(),
        defaultRatio: ratio,
        icePct,
        totalS,
        stages,
    };
}

function syncBloomFromStages() {
    const ats = [...rsStagesBox.querySelectorAll('.rc-stage-item .rs-st-at')]
        .map(el => +el.value || 0)
        .sort((a, b) => a - b);
    if (ats.length >= 2) $('rs-bloom').value = String(Math.max(5, Math.round(ats[1])));
}

function updateRecipePreview() {
    if (rsEditor.hidden) return;
    const dose = doseVal();
    const draft = buildDraftRecipe();
    const res = resolveStages(draft, dose, dose * draft.defaultRatio);
    const items = [...rsStagesBox.querySelectorAll('.rc-stage-item')];
    const sortedMap = new Map();
    const indexed = items.map((el, i) => ({ el, atS: +el.querySelector('.rs-st-at').value || 0, i }))
        .sort((a, b) => a.atS - b.atS);
    indexed.forEach((entry, idx) => sortedMap.set(entry.el, res.stages[idx]));
    for (const el of items) {
        const st = sortedMap.get(el);
        const gEl = el.querySelector('.rc-stage-g');
        if (!st) { gEl.textContent = ''; continue; }
        gEl.textContent = st.isDrawdown
            ? `滴滤 (${fmtDur(st.startS)})`
            : `→ ${st.targetG}g (+${st.deltaG}g)`;
    }
    const iceStr = res.iceG > 0 ? ` · 冰 ${res.iceG}g + 热 ${res.waterTargetG}g` : '';
    $('rs-preview').textContent = `按当前 ${dose}g 粉（1:${draft.defaultRatio}）：总水 ${res.waterTargetG}g${iceStr} · 时长 ${fmtDur(res.totalS)}`;
}

function openRecipeEditor(recipe = null, { isFork = false } = {}) {
    const isEdit = !!(recipe && !isFork);
    editingRecipeId = isEdit ? recipe.id : null;
    $('rs-editor-title').textContent = isEdit ? '编辑配方' : (isFork ? '微调副本' : '新建配方');
    $('rs-save-btn').textContent = isEdit ? '更新配方' : '保存配方';

    const ratio = recipe?.defaultRatio || ratioVal() || 15;
    const icePct = Number(recipe?.icePct) || 0;
    const hotRatio = Math.max(1, ratio * (1 - icePct));
    const hasMult = !!recipe?.stages?.some(s => Number(s.doseMult) > 0);
    const mode = (!recipe || hasMult) ? 'mult' : 'pct';
    $('rs-wmode').value = mode;
    $('rs-val-head').textContent = stageValSpec(mode).head;

    $('rs-name').value = recipe ? (isFork ? `${recipe.name}（自定义）` : recipe.name) : '';
    $('rs-sub').value = recipe?.sub || '';
    $('rs-ratio').value = String(ratio);
    $('rs-ice').value = String(Math.round(icePct * 100));
    $('rs-total').value = String(recipe?.totalS || 150);

    rsStagesBox.innerHTML = '';
    const srcStages = recipe?.stages?.length
        ? recipe.stages
        : [
            { label: '闷蒸', atS: 0, doseMult: 3, tip: '温和打湿粉层充分排气' },
            { label: '第 1 段', atS: 40, doseMult: 9, tip: '稳定绕圈注水' },
            { label: '末段注水', atS: 85, doseMult: Math.round(hotRatio * 10) / 10, tip: '中心慢流补齐目标重量' },
            { label: '滴滤收尾', atS: 120, isDrawdown: true, tip: '流干即移杯' },
        ];
    for (const s of srcStages) {
        let val = 0;
        if (!s.isDrawdown) {
            if (mode === 'mult') {
                val = Number(s.doseMult) > 0
                    ? Number(s.doseMult)
                    : Math.round((Number(s.pct ?? 1) * hotRatio) * 10) / 10;
            } else {
                val = Number(s.pct) > 0
                    ? Math.round(Number(s.pct) * 100)
                    : Math.min(100, Math.round((Number(s.doseMult || hotRatio) / hotRatio) * 100));
            }
        }
        addStageRow({
            label: s.label,
            atS: s.atS,
            val: s.isDrawdown ? 0 : val,
            isDrawdown: !!s.isDrawdown,
            tip: s.tip || '',
        });
    }
    syncBloomFromStages();
    rsEditor.hidden = false;
    updateRecipePreview();
    rsEditor.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

$('recipe-pick').onclick = () => {
    rsEditor.hidden = true;
    editingRecipeId = null;
    renderRecipeList();
    recipeSheet.showModal();
};
$('rs-close').onclick = () => recipeSheet.close();
recipeSheet.addEventListener('click', e => { if (e.target === recipeSheet) recipeSheet.close(); });

$('rs-new-btn').onclick = () => {
    if (!rsEditor.hidden && !editingRecipeId) {
        rsEditor.hidden = true;
    } else {
        openRecipeEditor(null);
    }
};
$('rs-cancel-edit').onclick = () => {
    rsEditor.hidden = true;
    editingRecipeId = null;
};

$('rs-wmode').onchange = () => {
    const mode = $('rs-wmode').value;
    $('rs-val-head').textContent = stageValSpec(mode).head;
    const ratio = parseFloat($('rs-ratio').value) || 15;
    const icePct = Math.max(0, Math.min(0.7, (parseFloat($('rs-ice').value) || 0) / 100));
    const hotRatio = Math.max(1, ratio * (1 - icePct));
    for (const item of rsStagesBox.querySelectorAll('.rc-stage-item')) {
        const valIn = item.querySelector('.rs-st-val');
        const ddIn = item.querySelector('.rs-st-dd');
        if (!ddIn.checked) {
            const cur = parseFloat(valIn.value) || 0;
            valIn.value = mode === 'pct'
                ? String(Math.max(1, Math.min(100, Math.round((cur / hotRatio) * 100))))
                : String(Math.max(0.5, Math.round((cur / 100 * hotRatio) * 10) / 10));
        }
        applyModeToRow(item, mode);
    }
    updateRecipePreview();
};

$('rs-bloom').onchange = () => {
    const items = [...rsStagesBox.querySelectorAll('.rc-stage-item')];
    if (items.length < 2) return;
    const sorted = items.map(el => ({ el, atS: +el.querySelector('.rs-st-at').value || 0 }))
        .sort((a, b) => a.atS - b.atS);
    const { stages: shifted, delta } = shiftBloomDuration(sorted, +$('rs-bloom').value || 40);
    shifted.forEach((s, i) => {
        sorted[i].el.querySelector('.rs-st-at').value = String(s.atS);
    });
    if (delta) {
        const curTotal = parseInt($('rs-total').value, 10) || 150;
        const maxAt = shifted.at(-1)?.atS || 0;
        $('rs-total').value = String(Math.max(maxAt + 10, curTotal + delta));
    }
    updateRecipePreview();
};

rsEditor.addEventListener('input', updateRecipePreview);
rsEditor.addEventListener('change', e => {
    if (e.target.classList.contains('rs-st-at')) syncBloomFromStages();
    updateRecipePreview();
});

$('rs-add-stage').onclick = () => {
    const items = [...rsStagesBox.querySelectorAll('.rc-stage-item')];
    const mode = $('rs-wmode').value;
    const ratio = parseFloat($('rs-ratio').value) || 15;
    const icePct = Math.max(0, Math.min(0.7, (parseFloat($('rs-ice').value) || 0) / 100));
    const hotRatio = Math.max(1, ratio * (1 - icePct));
    const last = items.at(-1);
    const lastS = last ? (+last.querySelector('.rs-st-at').value || 0) + 35 : 0;
    addStageRow({
        label: `第 ${items.length + 1} 段`,
        atS: lastS,
        val: mode === 'mult' ? Math.round(hotRatio * 10) / 10 : 100,
        isDrawdown: false,
    });
    syncBloomFromStages();
    updateRecipePreview();
};

$('rs-add-drawdown').onclick = () => {
    const items = [...rsStagesBox.querySelectorAll('.rc-stage-item')];
    const last = items.at(-1);
    const lastS = last ? (+last.querySelector('.rs-st-at').value || 0) + 25 : 110;
    addStageRow({ label: '滴滤收尾', atS: lastS, val: 0, isDrawdown: true });
    updateRecipePreview();
};

rsEditor.addEventListener('submit', e => {
    e.preventDefault();
    const name = $('rs-name').value.trim();
    if (!name) return;
    const draft = buildDraftRecipe();
    if (!draft.stages.length) {
        toast('至少保留一个冲煮阶段');
        return;
    }
    const isEdit = !!editingRecipeId;
    const id = editingRecipeId || `custom-${Date.now()}`;
    const recipe = {
        ...draft,
        id,
        sub: draft.sub || `自定义 · ${draft.stages.length} 段`,
    };
    customRecipes = upsertCustomRecipe(customRecipes, recipe);
    saveCustomRecipes(customRecipes);
    curRecipeId = id;
    localStorage.setItem('curRecipe', id);
    editingRecipeId = null;
    rsEditor.reset();
    rsStagesBox.innerHTML = '';
    rsEditor.hidden = true;
    renderRecipeList();
    if (recipe.defaultRatio) {
        ratioIn.value = String(recipe.defaultRatio);
        ratioChanged();
    } else {
        syncRecipeGuide();
    }
    toast(isEdit ? `已更新配方「${name}」` : `已保存配方「${name}」`);
});

$('rs-list').addEventListener('click', e => {
    const edit = e.target.closest('[data-rcedit]');
    if (edit) {
        e.stopPropagation();
        const r = customRecipes.find(x => x.id === edit.dataset.rcedit);
        if (r) openRecipeEditor(r, { isFork: false });
        return;
    }
    const fork = e.target.closest('[data-rcfork]');
    if (fork) {
        e.stopPropagation();
        const r = getRecipe(fork.dataset.rcfork, customRecipes);
        if (r && r.id !== 'free') openRecipeEditor(r, { isFork: true });
        return;
    }
    const del = e.target.closest('[data-rcdel]');
    if (del) {
        e.stopPropagation();
        const id = del.dataset.rcdel;
        armConfirm(del, '确认？', () => {
            customRecipes = deleteCustomRecipe(customRecipes, id);
            saveCustomRecipes(customRecipes);
            if (curRecipeId === id) {
                curRecipeId = 'free';
                localStorage.setItem('curRecipe', 'free');
            }
            if (editingRecipeId === id) {
                editingRecipeId = null;
                rsEditor.hidden = true;
            }
            renderRecipeList();
            syncRecipeGuide();
            toast('已删除自定义配方');
        });
        return;
    }
    const card = e.target.closest('[data-rcid]');
    if (!card) return;
    curRecipeId = card.dataset.rcid;
    localStorage.setItem('curRecipe', curRecipeId);
    const rec = activeRecipeObj();
    if (rec.id !== 'free' && rec.defaultRatio) {
        ratioIn.value = String(rec.defaultRatio);
        ratioChanged();
    } else {
        syncRecipeGuide();
    }
    recipeSheet.close();
    toast(`配方：${rec.name}`);
});

// --- post-brew instant tasting card -----------------------------------------

const tastingSheet = $('tasting-sheet');
let tastingCtx = null; // { brew, isPreview }

function openTasting(brew, isPreview = false) {
    tastingCtx = { brew, isPreview };
    const b = beanCache.find(x => x.id === brew.beanId);
    const phaseInfo = detectPourPhases(brew);

    setTxt($('ts-title'), isPreview ? '模拟冲煮品鉴（预览）' : (b ? `${b.name} · 品鉴卡` : '冲煮品鉴卡'));
    $('ts-summary').innerHTML = `
      <div class="ts-tile"><span>粉量</span><b>${brew.dose || '–'} g</b></div>
      <div class="ts-tile"><span>液重</span><b style="color:var(--amber)">${brew.liquid} g</b></div>
      <div class="ts-tile"><span>粉水比</span><b>${brew.dose ? `1:${(brew.liquid / brew.dose).toFixed(1)}` : '–'}</b></div>
      <div class="ts-tile"><span>总时长</span><b>${fmtDur(brew.durationS)}</b></div>`;
    $('ts-phases').innerHTML = renderPhasePills(phaseInfo);
    $('ts-stars').innerHTML = [1, 2, 3, 4, 5].map(i =>
        `<span data-rate="ts:${i}" class="${i <= (brew.rating || 0) ? 'on' : ''}">★</span>`
    ).join('');
    $('ts-fav').classList.toggle('on', !!brew.fav);
    $('ts-fav').setAttribute('aria-pressed', String(!!brew.fav));
    $('ts-temp').value = brew.tempC || b?.tempC || '';
    $('ts-grind').value = brew.grind || b?.grind || '';
    $('ts-brewer').value = brew.brewer || b?.brewer || '';
    $('ts-note').value = brew.note || '';

    const noteStr = brew.note || '';
    $('ts-tags').innerHTML = FLAVOR_PRESETS.map(tag =>
        `<button type="button" class="ts-tag ${noteStr.includes(tag) ? 'on' : ''}" data-tag="${esc(tag)}">${esc(tag)}</button>`
    ).join('');
    $('ts-save').textContent = isPreview ? '存入豆库' : '保存';
    tastingSheet.showModal();
}

function collectTastingEdits() {
    if (!tastingCtx) return;
    const w = tastingCtx.brew;
    w.tempC = $('ts-temp').value.trim();
    w.grind = $('ts-grind').value.trim();
    w.brewer = $('ts-brewer').value.trim();
    w.note = $('ts-note').value.trim();
}

$('ts-close').onclick = () => tastingSheet.close();
tastingSheet.addEventListener('click', e => { if (e.target === tastingSheet) tastingSheet.close(); });

$('ts-stars').addEventListener('click', e => {
    const el = e.target.closest('[data-rate]');
    if (!el || !tastingCtx) return;
    const n = +el.dataset.rate.split(':')[1];
    tastingCtx.brew.rating = tastingCtx.brew.rating === n ? 0 : n;
    $('ts-stars').querySelectorAll('[data-rate]').forEach(s =>
        s.classList.toggle('on', +s.dataset.rate.split(':')[1] <= tastingCtx.brew.rating));
    pop(el); buzz(6);
});
$('ts-fav').onclick = () => {
    if (!tastingCtx) return;
    tastingCtx.brew.fav = !tastingCtx.brew.fav;
    $('ts-fav').classList.toggle('on', tastingCtx.brew.fav);
    $('ts-fav').setAttribute('aria-pressed', String(tastingCtx.brew.fav));
    pop($('ts-fav')); buzz(6);
};
$('ts-tags').addEventListener('click', e => {
    const btn = e.target.closest('[data-tag]');
    if (!btn) return;
    const tag = btn.dataset.tag;
    const noteEl = $('ts-note');
    const cur = noteEl.value.trim();
    if (btn.classList.toggle('on')) {
        noteEl.value = cur ? `${cur}、${tag}` : tag;
    } else {
        noteEl.value = cur.split(/[、,，\s]+/).filter(x => x && x !== tag).join('、');
    }
});
$('ts-share').onclick = async () => {
    if (!tastingCtx) return;
    collectTastingEdits();
    const w = tastingCtx.brew;
    const b = beanCache.find(x => x.id === w.beanId);
    await shareOrDownloadCard(w, b, detectPourPhases(w), brewStats(w), isDarkTheme(), toast);
};
$('ts-save').onclick = async () => {
    if (!tastingCtx) return;
    collectTastingEdits();
    const w = tastingCtx.brew;
    if (tastingCtx.isPreview) {
        w.id = await DB.brews.add(w);
        tastingCtx.isPreview = false;
        toast('已将模拟冲煮存入豆库');
    } else {
        await DB.brews.update(w);
        toast('品鉴记录已保存');
    }
    const b = beanCache.find(x => x.id === w.beanId);
    if (b) {
        let dirty = false;
        if (w.tempC && b.tempC !== w.tempC) { b.tempC = w.tempC; dirty = true; }
        if (w.grind && b.grind !== w.grind) { b.grind = w.grind; dirty = true; }
        if (w.brewer && b.brewer !== w.brewer) { b.brewer = w.brewer; dirty = true; }
        if (dirty) await DB.beans.update(b);
    }
    tastingSheet.close();
    renderBeans();
};

$('sc-close').onclick = () => $('shortcuts-sheet').close();
$('shortcuts-sheet').addEventListener('click', e => {
    if (e.target === $('shortcuts-sheet')) $('shortcuts-sheet').close();
});

// --- search / sort / ghost / autotimer --------------------------------------

let beanQT = 0;
$('bean-q').addEventListener('input', () => {
    if (!beansLoaded) return;
    clearTimeout(beanQT);
    beanQT = setTimeout(paintBeans, 150);
});

const sortSel = $('bean-sort');
sortSel.value = beanSort;
beanSort = sortSel.value || 'manual';
sortSel.onchange = () => {
    beanSort = sortSel.value;
    localStorage.setItem('beanSort', beanSort);
    paintBeans();
};

function pickGhost() {
    const b = curBeanId();
    const list = b === null ? [] : brewCache.filter(w => w.beanId === b);
    const ref = list.find(w => w.fav) || list[0];
    chart.setGhost(ref || null);
    $('chip-ref').hidden = !ref;
}

const autoTimerEl = $('autotimer-toggle');
autoTimerEl.checked = localStorage.getItem('auto-timer') !== '0';
autoTimerEl.onchange = () => {
    localStorage.setItem('auto-timer', autoTimerEl.checked ? '1' : '0');
    updateChartHint();
};

// --- backup / cache / clear -------------------------------------------------

$('btn-export').onclick = async () => {
    const payload = await DB.exportAll({
        brands: getBrands(),
        customRecipes,
    });
    const body = JSON.stringify(payload, null, 1);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([body], { type: 'application/json' }));
    a.download = `coffee-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    toast('备份已导出');
};

const csvEsc = v => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
$('btn-brewcsv').onclick = () => {
    if (!brewCache.length) {
        toast('暂无冲煮记录可导出');
        return;
    }
    const rows = [[
        '日期', '豆子', '品牌', '粉量g', '液重g', '粉水比', '时长s',
        '首滴s', '均流速g/s', '峰值流速g/s', '分段数',
        '水温C', '研磨度', '滤杯', '配方', '评分', '收藏', '备注',
    ]];
    for (const w of brewCache) {
        const b = beanCache.find(x => x.id === w.beanId);
        const st = brewStats(w);
        const ph = detectPourPhases(w);
        rows.push([
            w.date.slice(0, 16).replace('T', ' '),
            b?.name ?? '未归档', b?.brand ?? '',
            w.dose ?? '', w.liquid,
            w.dose ? (w.liquid / w.dose).toFixed(2) : '',
            w.durationS,
            st?.firstDrop ?? '', st?.avg ?? '', st?.peak ?? '',
            ph.phases.length || '',
            w.tempC || '', w.grind || '', w.brewer || '',
            w.recipeId ? getRecipe(w.recipeId, customRecipes).name : '',
            w.rating || '', w.fav ? '♥' : '', w.note || '',
        ]);
    }
    const csv = String.fromCharCode(0xFEFF)
        + rows.map(r => r.map(csvEsc).join(',')).join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    a.download = `brews-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
    toast(`已导出 ${brewCache.length} 条冲煮`);
};

$('btn-import').onclick = () => {
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = '.json';
    inp.onchange = async () => {
        try {
            const data = JSON.parse(await inp.files[0].text());
            const n = await DB.importAll(data);
            if (Array.isArray(data.brands) && data.brands.length) {
                const merged = [...new Set([...getBrands(), ...data.brands])];
                localStorage.setItem(BRAND_KEY, JSON.stringify(merged));
            }
            if (Array.isArray(data.customRecipes) && data.customRecipes.length) {
                const seen = new Set(customRecipes.map(r => r.id));
                for (const r of data.customRecipes) {
                    if (r?.id && r?.name && !seen.has(r.id)) {
                        customRecipes.push(r);
                        seen.add(r.id);
                    }
                }
                saveCustomRecipes(customRecipes);
            }
            toast(`已导入 ${n.beans} 支豆子、${n.brews} 条记录`);
            renderBeans();
        } catch (e) {
            toast(`导入失败：${e.message}`);
        }
    };
    inp.click();
};

$('btn-clearbrews').onclick = () => {
    armConfirm($('btn-clearbrews'), '确认清空？豆子会保留', async () => {
        await DB.brews.clear();
        toast('冲煮记录已清空');
        renderBeans();
    });
};

async function refreshCacheStats() {
    const el = $('cache-stats');
    if (!('caches' in window)) { setTxt(el, '当前环境不支持离线缓存'); return; }
    try {
        const keys = await caches.keys();
        const ocrKey = keys.find(k => k.startsWith('coffee-scale-ocr-'));
        if (!ocrKey) {
            setTxt(el, 'OCR 离线模型未下载（首次打开扫标签时自动缓存约 49 MB）');
            return;
        }
        const cache = await caches.open(ocrKey);
        const reqs = await cache.keys();
        setTxt(el, `OCR 离线模型已缓存 ${reqs.length} 个文件（更新应用不会重复下载）`);
    } catch {
        setTxt(el, '无法读取离线缓存状态');
    }
}

$('btn-clearocr').onclick = () => {
    armConfirm($('btn-clearocr'), '确认清理 OCR 缓存？', async () => {
        if (!('caches' in window)) return;
        const keys = await caches.keys();
        for (const k of keys) {
            if (k.startsWith('coffee-scale-ocr-')) await caches.delete(k);
        }
        toast('OCR 缓存已清理');
        refreshCacheStats();
    });
};

renderBeans().catch(() => {});

// --- chart visibility & resize ----------------------------------------------

const chartPanel = document.querySelector('.chart-panel');
const chartToggle = $('chart-toggle');
{
    const saved = localStorage.getItem('chart-on');
    if (saved !== null) chartToggle.checked = saved === '1';
}
function applyChartVis() {
    const on = chartToggle.checked;
    chartPanel.classList.toggle('off', !on);
    chart.setVisible(on);
    localStorage.setItem('chart-on', on ? '1' : '0');
}
chartToggle.onchange = applyChartVis;
applyChartVis();

new ResizeObserver(() => {
    const el = $('chart');
    if (chart.visible && el.clientWidth && el.clientHeight)
        chart.resize(el.clientWidth, el.clientHeight);
}).observe($('chart'));

// --- theme control ----------------------------------------------------------

matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (document.documentElement.dataset.theme) return;
    chart.retheme();
    paintBeans();
});

const themeSel = $('theme-sel'), themeBtn = $('btn-theme'), segTheme = $('seg-theme');
const THEME_LABEL = { '': '跟随系统', light: '浅色', dark: '深色' };
const THEME_IDX = { '': 0, light: 1, dark: 2 };

function applyTheme(v) {
    if (v) document.documentElement.dataset.theme = v;
    else delete document.documentElement.dataset.theme;
    localStorage.setItem('theme', v);
    $('tc-l').media = v === 'dark' ? 'not all'
        : v === 'light' ? 'all' : '(prefers-color-scheme: light)';
    $('tc-d').media = v === 'dark' ? 'all'
        : v === 'light' ? 'not all' : '(prefers-color-scheme: dark)';
    themeSel.value = v;
    themeBtn.dataset.mode = v || 'auto';
    themeBtn.setAttribute('aria-label', `主题：${THEME_LABEL[v]}`);
    segTheme.dataset.active = String(THEME_IDX[v] ?? 0);
    segTheme.querySelectorAll('button').forEach(b =>
        b.setAttribute('aria-checked', String(b.dataset.themeV === v)));
    chart.retheme();
    paintBeans();
}
{
    const t = localStorage.getItem('theme');
    const v = (t === 'light' || t === 'dark') ? t : '';
    themeSel.value = v;
    themeBtn.dataset.mode = v || 'auto';
    themeBtn.setAttribute('aria-label', `主题：${THEME_LABEL[v]}`);
    segTheme.dataset.active = String(THEME_IDX[v]);
    segTheme.querySelectorAll('button').forEach(b =>
        b.setAttribute('aria-checked', String(b.dataset.themeV === v)));
}
themeSel.onchange = () => applyTheme(themeSel.value);
segTheme.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    applyTheme(b.dataset.themeV);
});
themeBtn.onclick = () => {
    const seq = ['', 'light', 'dark'];
    applyTheme(seq[(seq.indexOf(localStorage.getItem('theme') || '') + 1) % 3]);
};

// --- main loop (gated when hidden / off-page / idle) ------------------------

function frame() {
    if (!document.hidden && curPage === 'weigh' &&
        !document.body.classList.contains('focus') &&
        (live || performance.now() < screenDirtyUntil)) {
        if (Screen.pump()) blit();
    }
    requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
