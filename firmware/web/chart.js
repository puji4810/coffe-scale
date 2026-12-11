// Rolling weight/flow chart on uPlot (vendored, global `uPlot`).
// X axis is seconds since first pushed frame; left axis = weight, right = flow.
// The live chart uses device readings + optional ghost brew + recipe pacemaker guide;
// saved brews receive weight-derived offline flow + detected pour-phase bands.

function theme() {
    const cs = getComputedStyle(document.documentElement);
    const v = n => cs.getPropertyValue(n).trim();
    const isDark = document.documentElement.dataset.theme === 'dark' ||
        (!document.documentElement.dataset.theme &&
         matchMedia?.('(prefers-color-scheme: dark)').matches);
    return {
        isDark,
        plate: v('--plate') || (isDark ? '#1E2123' : '#DADDD8'),
        ink: v('--ink') || '#1F2326',
        amber: v('--amber') || '#B8741A',
        green: v('--green') || '#1F8A52',
        grid: v('--rule') || '#B7BCB5',
        dim: v('--dim') || '#5E6660',
        ref: v('--ref') || '#4E86B8',
        font: '12px "Barlow Semi Condensed", "PingFang SC", system-ui, sans-serif',
    };
}

/// Vertical fade gradient under flow curve; guards zero-height initial passes.
function flowGrad(u, isDark, topAlpha = 0.24) {
    const { top, height } = u.bbox;
    if (!height || height <= 0) return 'transparent';
    const g = u.ctx.createLinearGradient(0, top, 0, top + height);
    const rgb = isDark ? '232,163,61' : '184,116,26';
    g.addColorStop(0, `rgba(${rgb},${topAlpha})`);
    g.addColorStop(1, `rgba(${rgb},0.01)`);
    return g;
}

function fmtTime(v) {
    const s = Math.round(v);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// floating readout pinned to the cursor — time + each series' value + ratio/delta.
function chartTip(u, tip, data, getDose) {
    const i = u.cursor.idx;
    if (i == null || i >= data[0].length) {
        tip.style.display = 'none';
        return;
    }
    tip.style.display = 'block';
    const w = data[1]?.[i], f = data[2]?.[i], ref = data[3]?.[i], guide = data[4]?.[i];
    const dose = getDose ? getDose() : 0;
    const parts = [fmtTime(data[0][i])];
    if (w != null) parts.push(`${w.toFixed(1)} g`);
    if (f != null) parts.push(`${f.toFixed(1)} g/s`);
    if (w != null && dose > 0) parts.push(`1:${(w / dose).toFixed(1)}`);
    if (ref != null) {
        const diff = w != null ? ` (${w >= ref ? '+' : ''}${(w - ref).toFixed(1)})` : '';
        parts.push(`参考 ${ref.toFixed(1)} g${diff}`);
    } else if (guide != null) {
        const diff = w != null ? ` (${w >= guide ? '+' : ''}${(w - guide).toFixed(1)})` : '';
        parts.push(`引导 ${guide.toFixed(1)} g${diff}`);
    }
    tip.textContent = parts.join('  ·  ');

    const bw = u.bbox.width / devicePixelRatio;
    const tw = tip.offsetWidth || 160;
    let left = u.cursor.left + 12;
    if (left + tw > bw - 4) left = u.cursor.left - tw - 12;
    left = Math.max(4, Math.min(left, Math.max(4, bw - tw - 4)));
    tip.style.left = `${left}px`;
    tip.style.top = '22px';
}

function mountTip(u, data, getDose) {
    const tip = document.createElement('div');
    tip.className = 'chart-tip';
    tip.style.display = 'none';
    u.over.appendChild(tip);
    return u.hooks.setCursor.push(u => chartTip(u, tip, data, getDose));
}

/// Enable smooth single-finger touch scrubbing across uPlot charts while preserving vertical page scroll.
function enableTouchScrub(u, hooks = {}) {
    const over = u.over;
    if (!over) return;
    let startX = 0, startY = 0, mode = null;

    const coords = touch => {
        const r = over.getBoundingClientRect();
        return {
            left: Math.max(0, Math.min(r.width, touch.clientX - r.left)),
            top: Math.max(0, Math.min(r.height, touch.clientY - r.top)),
        };
    };

    over.addEventListener('touchstart', e => {
        if (e.touches.length !== 1) {
            mode = null;
            hooks.onScrub?.(false);
            return;
        }
        const t = e.touches[0];
        startX = t.clientX;
        startY = t.clientY;
        mode = null;
        const pos = coords(t);
        u.setCursor(pos);
        hooks.onScrub?.(true, pos.left, pos.top);
    }, { passive: true });

    over.addEventListener('touchmove', e => {
        if (e.touches.length !== 1) return;
        const t = e.touches[0];
        const dx = Math.abs(t.clientX - startX);
        const dy = Math.abs(t.clientY - startY);
        if (!mode && (dx > 6 || dy > 6)) {
            mode = dx >= dy ? 'scrub' : 'scroll';
        }
        if (mode === 'scroll') {
            hooks.onScrub?.(false);
            return;
        }
        if (mode === 'scrub') {
            e.preventDefault();
            const pos = coords(t);
            u.setCursor(pos);
            hooks.onScrub?.(true, pos.left, pos.top);
        }
    }, { passive: false });

    const end = () => {
        mode = null;
        hooks.onScrub?.(false);
    };
    over.addEventListener('touchend', end, { passive: true });
    over.addEventListener('touchcancel', end, { passive: true });
}

/// Linearly resample a reference `{ t[], w[] }` onto live/union x grid.
function resample(x, g, base = 0) {
    const t = g.t, w = g.w, n = t.length;
    const G = new Array(x.length).fill(null);
    if (!n) return G;
    let j = 0;
    for (let i = 0; i < x.length; i++) {
        const gt = x[i] - base;
        if (gt < t[0] || gt > t[n - 1]) continue;
        while (j < n - 2 && t[j + 1] < gt) j++;
        const t0 = t[j], t1 = t[j + 1];
        G[i] = gt === t0 || t1 === t0 ? w[j]
             : w[j] + (w[j + 1] - w[j]) * (gt - t0) / (t1 - t0);
    }
    return G;
}

function chartOpts(el, c, getTarget) {
    return {
        width: el.clientWidth,
        height: el.clientHeight,
        padding: [12, 8, 8, 0],
        font: c.font,
        scales: {
            x: { time: false },
            w: { range: (u, lo, hi) => {
                     const mx = Math.max(hi ?? 0, getTarget?.() || 0);
                     return [0, Math.ceil(mx * 1.06) || 50];
                 } },
            f: { range: [-10, 40] },
        },
        series: [
            {},
            { label: 'g', scale: 'w', stroke: c.ink, width: 2.2,
              points: { show: false } },
            { label: '实时 g/s', scale: 'f', stroke: c.amber, width: 1.8,
              fill: u => flowGrad(u, c.isDark, 0.13),
              points: { show: false } },
            { label: '参考 g', scale: 'w', stroke: c.ref, width: 1.5,
              dash: [6, 4], points: { show: false } },
            { label: '引导 g', scale: 'w', stroke: c.green, width: 1.7,
              dash: [3, 4], points: { show: false } },
        ],
        axes: [
            { stroke: c.dim, grid: { stroke: c.grid }, font: c.font,
              values: (u, s) => s.map(fmtTime) },
            { scale: 'w', stroke: c.ink, grid: { stroke: c.grid }, font: c.font,
              size: 56 },
            { scale: 'f', side: 1, stroke: c.amber, grid: { show: false },
              font: c.font, size: 48 },
        ],
        legend: { show: false },
        cursor: { show: true, drag: { x: false, y: false } },
    };
}

function drawLabelPill(ctx, text, x, y, color, bg) {
    const tw = ctx.measureText(text).width;
    ctx.save();
    ctx.globalAlpha = 0.82;
    ctx.fillStyle = bg;
    ctx.fillRect(x - 2, y - 10, tw + 4, 13);
    ctx.restore();
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
    return tw;
}

export class ScaleChart {
    constructor(el, windowS = 600) {
        this.windowS = windowS;
        this.t0 = null;
        this.lastT = -Infinity;
        this.el = el;
        this.x = []; this.w = []; this.f = [];

        this.c = theme();
        this._hiddenSeries = new Set();
        this._scrubbing = false;
        this._scrubLeft = 0;
        this._scrubTop = 0;
        const opts = chartOpts(el, this.c, () => this.target);
        opts.hooks = { setCursor: [u => this.updateTip(u)],
                       draw: [u => this.drawOverlays(u)] };
        this.u = new uPlot(opts, [[], [], [], [], []], el);
        this._attachScrub();

        this.ghost = null;
        this.guide = null;              // recipe curve {t[], w[], markers[]}
        this._ghostBase = null;
        this.g = [];                    // ghost column
        this.r = [];                    // recipe guide column
        this.gi = 0;
        this.ri = 0;
        this.lastData = [[], [], [], [], []];

        this.tip = document.createElement('div');
        this.tip.className = 'chart-tip';
        this.tip.style.display = 'none';
        this.u.over.appendChild(this.tip);

        this.target = null;
        this.dose = 0;
        this.visible = true;
    }

    _attachScrub() {
        enableTouchScrub(this.u, {
            onScrub: (active, left, top) => {
                this._scrubbing = active;
                if (active) {
                    this._scrubLeft = left;
                    this._scrubTop = top;
                }
            },
        });
    }

    setSeriesVisible(idx, show) {
        if (show) this._hiddenSeries.delete(idx);
        else this._hiddenSeries.add(idx);
        this.u.setSeries(idx, { show: !!show });
    }

    setTarget(v) {
        this.target = v;
        if (this.visible) this.redraw();
    }

    setDose(d) {
        this.dose = Number(d) || 0;
    }

    drawOverlays(u) {
        this.drawTarget(u);
        this.drawGuideMarkers(u);
    }

    drawTarget(u) {
        const t = this.target;
        if (!t || t <= 0) return;
        const y = u.valToPos(t, 'w', true);
        if (y < u.bbox.top || y > u.bbox.top + u.bbox.height) return;
        const ctx = u.ctx;
        const dim = this.c.dim;
        ctx.save();
        ctx.strokeStyle = dim;
        ctx.setLineDash([3, 5]);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(u.bbox.left, y);
        ctx.lineTo(u.bbox.left + u.bbox.width, y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.font = this.c.font;
        ctx.fillStyle = dim;
        ctx.textAlign = 'right';
        const labelY = y < u.bbox.top + 24 ? y + 13 : y - 5;
        ctx.fillText(`目标 ${Math.round(t)} g`,
                     u.bbox.left + u.bbox.width - 4, labelY);
        ctx.restore();
    }

    drawGuideMarkers(u) {
        if (!this.guide?.markers?.length || this._ghostBase === null || u.bbox.height < 80) return;
        const ctx = u.ctx;
        ctx.save();
        ctx.font = '11px "Barlow Semi Condensed", "PingFang SC", system-ui, sans-serif';
        ctx.textAlign = 'left';
        const rgb = this.c.isDark ? '61,214,140' : '31,138,82';
        const rightLimit = this.target > 0
            ? u.bbox.left + u.bbox.width - 78
            : u.bbox.left + u.bbox.width - 4;
        let lastLabelRight = -Infinity;
        for (const m of this.guide.markers) {
            const xVal = this._ghostBase + m.s;
            const xPos = u.valToPos(xVal, 'x', true);
            if (xPos < u.bbox.left || xPos > u.bbox.left + u.bbox.width) continue;
            ctx.strokeStyle = `rgba(${rgb},0.28)`;
            ctx.setLineDash([2, 4]);
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(xPos, u.bbox.top);
            ctx.lineTo(xPos, u.bbox.top + u.bbox.height);
            ctx.stroke();
            const labelX = xPos + 4;
            const tw = ctx.measureText(m.label).width;
            if (labelX > lastLabelRight + 6 && labelX + tw < rightLimit) {
                drawLabelPill(ctx, m.label, labelX, u.bbox.top + 12, this.c.green, this.c.plate);
                lastLabelRight = labelX + tw;
            }
        }
        ctx.restore();
    }

    setGhost(brew) {
        this.ghost = brew;
        this.refillGhost();
        if (this.visible && !document.hidden) this.redraw();
    }

    setGuide(curve) {
        this.guide = curve;
        this.refillGuide();
        if (this.visible && !document.hidden) this.redraw();
    }

    get ghostBase() { return this._ghostBase; }
    set ghostBase(v) {
        this._ghostBase = v;
        this.gi = 0;
        this.ri = 0;
        this.refillGhost();
        this.refillGuide();
        if (this.visible && !document.hidden) this.redraw();
    }

    refillGhost() {
        this.g = (this.ghost && this._ghostBase !== null)
            ? resample(this.x, this.ghost, this._ghostBase)
            : new Array(this.x.length).fill(null);
    }

    refillGuide() {
        this.r = (this.guide && this._ghostBase !== null)
            ? resample(this.x, this.guide, this._ghostBase)
            : new Array(this.x.length).fill(null);
    }

    _sampleAt(curve, idxKey, s) {
        if (!curve || this._ghostBase === null) return null;
        const t = curve.t, n = t.length, gt = s - this._ghostBase;
        if (n < 2 || gt < t[0] || gt > t[n - 1]) return null;
        let j = this[idxKey];
        while (j < n - 2 && t[j + 1] < gt) j++;
        this[idxKey] = j;
        const t0 = t[j], t1 = t[j + 1];
        return t1 === t0 ? curve.w[j]
             : curve.w[j] + (curve.w[j + 1] - curve.w[j]) * (gt - t0) / (t1 - t0);
    }

    secOf(t) { return this.t0 === null ? null : (t - this.t0) / 1000; }

    data5() { return [this.x, this.w, this.f, this.g, this.r]; }

    redraw() {
        const d = this.data5();
        this.lastData = d;
        this.u.setData(d);
        if (this._scrubbing) {
            this.u.setCursor({ left: this._scrubLeft, top: this._scrubTop });
        }
    }

    retheme() {
        this.u.destroy();
        this.c = theme();
        const opts = chartOpts(this.el, this.c, () => this.target);
        opts.hooks = { setCursor: [u => this.updateTip(u)],
                       draw: [u => this.drawOverlays(u)] };
        this.u = new uPlot(opts, this.data5(), this.el);
        for (const idx of this._hiddenSeries) {
            this.u.setSeries(idx, { show: false });
        }
        this._attachScrub();
        this.tip = document.createElement('div');
        this.tip.className = 'chart-tip';
        this.tip.style.display = 'none';
        this.u.over.appendChild(this.tip);
        this.u.root.style.visibility = this.visible ? '' : 'hidden';
    }

    setVisible(v) {
        this.visible = v;
        if (v) {
            this.u.root.style.visibility = '';
            const el = this.u.root.parentElement;
            this.u.setSize({ width: el.clientWidth, height: el.clientHeight });
            this.redraw();
        } else {
            this.u.root.style.visibility = 'hidden';
        }
    }

    updateTip(u) {
        if (!this.tip) return;
        chartTip(u, this.tip, this.lastData, () => this.dose);
    }

    push(t, grams, flow) {
        if (this.t0 !== null && t < this.lastT) this.clear();
        this.lastT = t;
        if (this.t0 === null) this.t0 = t;
        this._pushSec((t - this.t0) / 1000, grams, flow);
    }

    /// Push a sample directly at brew-timer seconds (t = 0 when timer starts).
    pushAtSec(sec, grams, flow) {
        const s = Math.max(0, Number(sec) || 0);
        if (this.x.length && s < this.x[this.x.length - 1] - 1e-4) {
            this.clear();
        }
        if (this.t0 === null) this.t0 = 0;
        this.lastT = s * 1000;
        this._pushSec(s, grams, flow);
    }

    _pushSec(s, grams, flow) {
        const x = this.x;
        if (x.length && Math.abs(s - x[x.length - 1]) < 1e-4) {
            const k = x.length - 1;
            this.w[k] = grams;
            this.f[k] = flow;
            this.g[k] = this._sampleAt(this.ghost, 'gi', s);
            this.r[k] = this._sampleAt(this.guide, 'ri', s);
        } else {
            x.push(s); this.w.push(grams); this.f.push(flow);
            this.g.push(this._sampleAt(this.ghost, 'gi', s));
            this.r.push(this._sampleAt(this.guide, 'ri', s));
        }

        const cut = s - this.windowS;
        let i = 0;
        while (i < x.length && x[i] < cut) i++;
        if (i) {
            x.splice(0, i); this.w.splice(0, i);
            this.f.splice(0, i); this.g.splice(0, i); this.r.splice(0, i);
        }
        if (this.visible && !document.hidden) this.redraw();
    }

    clear() {
        this.t0 = null;
        this.lastT = -Infinity;
        this.x.length = this.w.length = this.f.length = this.g.length = this.r.length = 0;
        this._ghostBase = null;
        this.gi = 0;
        this.ri = 0;
        this.u.setData([[], [], [], [], []]);
        this.tip.style.display = 'none';
    }

    resize(w, h) { this.u.setSize({ width: w, height: h }); }
}

/// Static weight/flow curve for a saved brew with optional pour-phase bands & comparison overlay.
export function brewPlot(el, t, w, f, other = null, flowLabel = '拟合流速', opts = {}) {
    const c = theme();
    const phases = opts?.phases || [];
    const dose = Number(opts?.dose) || 0;

    const X = other && other.t[other.t.length - 1] > t[t.length - 1]
        ? t.concat(other.t.filter(v => v > t[t.length - 1]))
        : t;
    const pad = a => a.length === X.length ? a
        : a.concat(new Array(X.length - a.length).fill(null));
    const data = [X, pad(w), pad(f),
                  other ? resample(X, other) : X.map(() => null)];

    const drawPhases = u => {
        if (!phases.length) return;
        const ctx = u.ctx;
        ctx.save();
        ctx.font = '11px "Barlow Semi Condensed", "PingFang SC", system-ui, sans-serif';
        ctx.textAlign = 'left';
        const rgbA = c.isDark ? '232,163,61' : '184,116,26';
        const rgbB = c.isDark ? '61,214,140' : '31,138,82';
        let lastLabelRight = -Infinity;
        phases.forEach((p, idx) => {
            const x0 = Math.max(u.bbox.left, u.valToPos(p.startS, 'x', true));
            const x1 = Math.min(u.bbox.left + u.bbox.width, u.valToPos(p.endS, 'x', true));
            if (x1 <= x0) return;
            ctx.fillStyle = idx % 2 === 0 ? `rgba(${rgbA},0.065)` : `rgba(${rgbB},0.055)`;
            ctx.fillRect(x0, u.bbox.top, x1 - x0, u.bbox.height);
            const labelX = x0 + 4;
            const tw = ctx.measureText(p.label).width;
            if (x1 - x0 > 24 && labelX > lastLabelRight + 6 && labelX + tw < u.bbox.left + u.bbox.width - 4) {
                drawLabelPill(ctx, p.label, labelX, u.bbox.top + 12, c.dim, c.plate);
                lastLabelRight = labelX + tw;
            }
        });
        ctx.restore();
    };

    const u = new uPlot({
        width: el.clientWidth,
        height: el.clientHeight || 250,
        padding: [12, 8, 8, 0],
        font: c.font,
        scales: {
            x: { time: false },
            w: { range: { min: { hard: 0, soft: 0, mode: 1, pad: 0.05 },
                          max: { soft: 50, mode: 1, pad: 0.08 } } },
            f: { range: (u, lo, hi) => {
                const top = Math.max(5, hi || 0);
                const step = top > 10 ? 5 : 2;
                return [Math.min(-1, Math.floor(lo || 0)), Math.ceil(top * 1.12 / step) * step];
            } },
        },
        series: [
            {},
            { label: '重量 g', scale: 'w', stroke: c.dim, width: 1.4,
              points: { show: false } },
            { label: `${flowLabel} g/s`, scale: 'f', stroke: c.amber, width: 2.6,
              fill: u => flowGrad(u, c.isDark, 0.25),
              spanGaps: false, points: { show: false } },
            { label: '参考 g', scale: 'w', stroke: c.ref, width: 1.5,
              dash: [6, 4], points: { show: false } },
        ],
        axes: [
            { stroke: c.dim, grid: { stroke: c.grid }, font: c.font,
              values: (u, s) => s.map(fmtTime) },
            { scale: 'w', stroke: c.dim, grid: { show: false }, font: c.font,
              size: 44 },
            { scale: 'f', side: 1, stroke: c.amber, grid: { stroke: c.grid },
              font: c.font, size: 40 },
        ],
        legend: { show: false },
        cursor: { show: true, drag: { x: false, y: false } },
        hooks: { setCursor: [], draw: [drawPhases] },
    }, data, el);
    mountTip(u, data, () => dose);
    enableTouchScrub(u);
    const observer = new ResizeObserver(() => {
        if (el.clientWidth && el.clientHeight &&
            (u.width !== el.clientWidth || u.height !== el.clientHeight))
            u.setSize({ width: el.clientWidth, height: el.clientHeight });
    });
    observer.observe(el);
    const destroy = u.destroy.bind(u);
    u.destroy = () => { observer.disconnect(); destroy(); };
    return u;
}
