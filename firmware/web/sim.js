// Interactive virtual coffee scale & pour-over simulator (DOM-free).
// Emits 20 Hz snapshots matching Screen.decodeFrame() so the LVGL mirror,
// uPlot live chart, recipe coach, and brew recorder behave identically to BLE.

const G_PER_OZ = 28.349523125;

export class ScaleSim {
    constructor({ onFrame, onStatus, now } = {}) {
        this.onFrame = onFrame ?? (() => {});
        this.onStatus = onStatus ?? (() => {});
        this._now = now ?? (() => performance.now());

        this.active = false;
        this._timer = null;
        this._lastRealMs = 0;
        this._simMs = 0;

        this.speed = 1;
        this.grossG = 0;
        this.tareG = 0;
        this.tared = false;
        this.flowGps = 0;
        this.targetPourRate = 0;
        this.manualPour = false;
        this.manualRate = 5.5;
        this.cupOn = false;

        this.unit = 0;           // 0 = g, 1 = oz
        this.mode = 1;           // 0 = weigh, 1 = brew
        this.calibrated = true;
        this.timerState = 0;     // 0 idle, 1 running, 2 paused
        this.timerMs = 0;
        this.batteryPct = 88;
        this.charging = false;

        this.script = null;
        this._tickN = 0;
    }

    get grams() {
        const g = this.grossG - this.tareG;
        return Math.abs(g) < 0.05 ? 0 : g;
    }

    start() {
        if (this.active) return;
        this.active = true;
        this._simMs = 0;
        this._lastRealMs = this._now();
        this.onStatus('demo');
        this.emit();
        this._timer = setInterval(() => this.step(50), 50);
    }

    stop() {
        if (!this.active) return;
        this.active = false;
        clearInterval(this._timer);
        this._timer = null;
        this.manualPour = false;
        this.targetPourRate = 0;
        this.script = null;
        this.onStatus('idle');
    }

    setSpeed(mult) {
        this.speed = mult >= 3 ? 3 : 1;
    }

    setPouring(on, rate = this.manualRate) {
        this.manualPour = !!on;
        this.manualRate = Number(rate) || 5.5;
        if (on) this.script = null;
    }

    toggleCup() {
        this.cupOn = !this.cupOn;
        if (this.cupOn) {
            this.grossG += 268.4;
        } else {
            this.grossG = Math.max(0, this.grossG - 268.4);
        }
        this.emit();
        return this.cupOn;
    }

    /// Start a deterministic multi-stage pour-over simulation.
    /// `stages` is an optional array of `{ startS, endS, targetG, isDrawdown }`.
    startScriptedBrew({ targetG = 240, stages = null } = {}) {
        const useStages = (stages && stages.length)
            ? stages.map(s => ({ ...s }))
            : [
                { startS: 0, endS: 35, targetG: Math.round(targetG * 0.2), isDrawdown: false },
                { startS: 35, endS: 80, targetG: Math.round(targetG * 0.6), isDrawdown: false },
                { startS: 80, endS: 125, targetG: Math.round(targetG), isDrawdown: false },
                { startS: 125, endS: 145, targetG: Math.round(targetG), isDrawdown: true },
            ];
        this.manualPour = false;
        this.grossG = this.cupOn ? 268.4 : 0;
        this.tareG = this.grossG;
        this.tared = true;
        this.flowGps = 0;
        this.mode = 1;
        this.timerMs = 0;
        this.timerState = 1;
        this.script = { stages: useStages, targetG };
        this.emit();
    }

    stopScript() {
        this.script = null;
        this.targetPourRate = 0;
    }

    handleCommand(op, arg = 0) {
        switch (op) {
        case 1: // tare
            this.tareG = this.grossG;
            this.tared = Math.abs(this.tareG) > 0.1;
            this.flowGps = 0;
            break;
        case 2: // timerToggle
            if (this.timerState === 0) this.timerState = 1;
            else if (this.timerState === 1) {
                this.timerState = 2;
                this.script = null;
            } else this.timerState = 1;
            break;
        case 3: // timerReset
            this.timerState = 0;
            this.timerMs = 0;
            this.script = null;
            this.targetPourRate = 0;
            break;
        case 4: // mode
            this.mode = this.mode ? 0 : 1;
            break;
        case 5: // unit
            this.unit = arg ? 1 : 0;
            break;
        case 6: // calZero
            this.calibrated = true;
            break;
        case 7: // calSpan
            this.calibrated = true;
            break;
        case 8: // sleep
            this.stop();
            return;
        }
        this.emit();
    }

    /// Advance virtual simulation by `realDtMs` (scaled by `this.speed`).
    step(realDtMs = 50) {
        if (!this.active) return;
        const dtMs = realDtMs * this.speed;
        const dtS = dtMs / 1000;
        this._simMs += dtMs;
        this._tickN++;

        if (this.timerState === 1) {
            this.timerMs += dtMs;
        }

        // Determine desired pour rate (g/s)
        let desiredFlow = 0;
        if (this.manualPour) {
            desiredFlow = this.manualRate;
        } else if (this.script && this.timerState === 1) {
            const elapsedS = this.timerMs / 1000;
            const netW = this.grams;
            const st = this.script.stages.find(s => elapsedS >= s.startS && elapsedS < s.endS);
            if (!st) {
                const last = this.script.stages.at(-1);
                if (last && elapsedS >= last.endS + 2) {
                    this.script = null;
                    this.timerState = 2;
                }
            } else if (!st.isDrawdown && netW < st.targetG - 0.5) {
                const remW = st.targetG - netW;
                const pourBudgetS = Math.max(4, (st.endS - st.startS) * 0.55);
                const nominal = st.index === 0 ? 4.0 : Math.min(7.2, Math.max(3.6, remW / Math.max(1.5, pourBudgetS - (elapsedS - st.startS))));
                desiredFlow = Math.min(nominal, remW * 2.5);
            }
        }

        // First-order inertia + subtle kettle hand oscillation
        const alpha = 1 - Math.exp(-dtS / 0.28);
        const ripple = desiredFlow > 0.3
            ? 0.14 * Math.sin(this._tickN * 0.45) + 0.06 * Math.cos(this._tickN * 0.9)
            : 0;
        this.flowGps += (Math.max(0, desiredFlow + ripple) - this.flowGps) * alpha;
        if (desiredFlow === 0 && this.flowGps < 0.15) this.flowGps = 0;

        this.grossG += this.flowGps * dtS;
        this.emit();
    }

    snapshot() {
        const g = this.grams;
        const displayValue = this.unit === 1 ? g / G_PER_OZ : g;
        const stable = this.flowGps < 0.25;
        return {
            snap: {
                grams: Math.round(g * 100) / 100,
                flowGps: Math.round(this.flowGps * 100) / 100,
                pitchDeg: Number((0.2 * Math.sin(this._tickN * 0.03)).toFixed(1)),
                rollDeg: Number((-0.1 * Math.cos(this._tickN * 0.04)).toFixed(1)),
                timerMs: Math.round(this.timerMs),
                timerState: this.timerState,
                unit: this.unit,
                mode: this.mode,
                stable,
                tared: this.tared,
                calibrated: this.calibrated,
            },
            displayValue: Math.round(displayValue * 1000) / 1000,
            batteryPct: this.batteryPct,
            charging: this.charging,
        };
    }

    emit() {
        this.onFrame(this.snapshot(), this._simMs);
    }
}
