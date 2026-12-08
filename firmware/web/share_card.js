// High-DPI studio brew card renderer (Canvas 2D → PNG Blob) + Web Share / download.
// Matches the app's Dieter-Rams / Braun tactile palette in light or dark mode.

import { brewFlow, flowStats } from './brew_flow.js';

const W = 1080, H = 1280;

function palette(isDark) {
    return isDark ? {
        plate: '#1E2123', well: '#16181A', key: '#2A2E31',
        ink: '#E6E8E4', dim: '#8E958F', rule: '#353A3D',
        amber: '#E8A33D', green: '#3DD68C', red: '#E5534B',
        bandA: 'rgba(232,163,61,0.06)', bandB: 'rgba(61,214,140,0.05)',
        flowFillTop: 'rgba(232,163,61,0.34)', flowFillBot: 'rgba(232,163,61,0.02)',
    } : {
        plate: '#DADDD8', well: '#CDD1CB', key: '#E8EAE6',
        ink: '#1F2326', dim: '#5E6660', rule: '#B7BCB5',
        amber: '#B8741A', green: '#1F8A52', red: '#B8382F',
        bandA: 'rgba(184,116,26,0.07)', bandB: 'rgba(31,138,82,0.05)',
        flowFillTop: 'rgba(184,116,26,0.28)', flowFillBot: 'rgba(184,116,26,0.02)',
    };
}

function fmtDur(s) {
    const r = Math.round(s || 0);
    return `${Math.floor(r / 60)}:${String(r % 60).padStart(2, '0')}`;
}

function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
}

function drawPill(ctx, x, y, text, bg, fg, border = null) {
    ctx.save();
    ctx.font = '500 22px "Barlow Semi Condensed", "PingFang SC", system-ui, sans-serif';
    const tw = ctx.measureText(text).width;
    const pw = tw + 26, ph = 38;
    roundRect(ctx, x, y, pw, ph, 19);
    ctx.fillStyle = bg;
    ctx.fill();
    if (border) {
        ctx.strokeStyle = border;
        ctx.lineWidth = 1.5;
        ctx.stroke();
    }
    ctx.fillStyle = fg;
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x + 13, y + ph / 2 + 1);
    ctx.restore();
    return pw;
}

export async function renderBrewCard(brew, bean, phaseInfo, stats, isDark = false) {
    const c = palette(isDark);
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');

    // Background plate
    ctx.fillStyle = c.plate;
    ctx.fillRect(0, 0, W, H);

    // Subtle outer hardware border
    roundRect(ctx, 28, 28, W - 56, H - 56, 24);
    ctx.fillStyle = c.key;
    ctx.fill();
    ctx.strokeStyle = c.rule;
    ctx.lineWidth = 2;
    ctx.stroke();

    const pad = 72;
    let y = 84;

    // Header: wordmark + date
    ctx.fillStyle = isDark ? c.amber : c.ink;
    ctx.font = 'italic 600 34px "Ms Madi", "Snell Roundhand", Georgia, serif';
    ctx.fillText('coffee scale', pad, y);

    ctx.fillStyle = c.dim;
    ctx.font = '500 22px "Barlow Semi Condensed", "PingFang SC", system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText((brew.date || '').slice(0, 16).replace('T', ' '), W - pad, y);
    ctx.textAlign = 'left';

    y += 56;
    // Bean name + star rating
    const title = bean?.name || '手冲记录';
    ctx.fillStyle = c.ink;
    ctx.font = '600 44px "Barlow Semi Condensed", "PingFang SC", system-ui, sans-serif';
    ctx.fillText(title.slice(0, 22), pad, y);

    if (brew.rating) {
        ctx.textAlign = 'right';
        ctx.fillStyle = c.amber;
        ctx.font = '600 32px system-ui, sans-serif';
        ctx.fillText('★'.repeat(brew.rating) + '☆'.repeat(5 - brew.rating), W - pad, y - 2);
        ctx.textAlign = 'left';
    }

    y += 24;
    // Metadata pills
    const tags = [
        bean?.brand,
        bean?.process,
        bean?.variety,
        brew.brewer,
        brew.tempC ? `${brew.tempC}°C` : '',
        brew.grind ? `研磨 ${brew.grind}` : '',
    ].filter(Boolean);
    let px = pad;
    for (const tag of tags.slice(0, 5)) {
        const w = drawPill(ctx, px, y, tag, c.well, c.dim, c.rule);
        px += w + 10;
        if (px > W - pad - 140) break;
    }

    y += 64;
    // 4 Hero Metrics row
    const metrics = [
        { k: '粉量', v: brew.dose ? `${brew.dose} g` : '–' },
        { k: '液重', v: `${brew.liquid} g` },
        { k: '粉水比', v: brew.dose ? `1 : ${(brew.liquid / brew.dose).toFixed(1)}` : '–' },
        { k: '总时长', v: fmtDur(brew.durationS) },
    ];
    const gap = 16;
    const tileW = (W - pad * 2 - gap * 3) / 4;
    metrics.forEach((m, i) => {
        const tx = pad + i * (tileW + gap);
        roundRect(ctx, tx, y, tileW, 112, 14);
        ctx.fillStyle = c.well;
        ctx.fill();
        ctx.fillStyle = c.dim;
        ctx.font = '500 20px "Barlow Semi Condensed", "PingFang SC", system-ui, sans-serif';
        ctx.fillText(m.k, tx + 18, y + 36);
        ctx.fillStyle = i === 1 ? c.amber : c.ink;
        ctx.font = '600 38px "Barlow Semi Condensed", "PingFang SC", system-ui, sans-serif';
        ctx.fillText(m.v, tx + 18, y + 86);
    });

    y += 140;
    // Plot box
    const plotX = pad, plotY = y, plotW = W - pad * 2, plotH = 400;
    roundRect(ctx, plotX, plotY, plotW, plotH, 16);
    ctx.fillStyle = c.well;
    ctx.fill();

    const t = brew.t || [];
    const w = brew.w || [];
    const f = brewFlow(brew);
    const phases = phaseInfo?.phases || [];

    if (t.length >= 2) {
        const innerX = plotX + 26, innerY = plotY + 42;
        const innerW = plotW - 52, innerH = plotH - 76;
        const tMax = Math.max(1, t.at(-1));
        const wMax = Math.max(10, ...w) * 1.08;
        const fValid = f.filter(Number.isFinite);
        const fMax = Math.max(6, ...(fValid.length ? fValid : [6])) * 1.15;

        const xOf = sv => innerX + (sv / tMax) * innerW;
        const yW = wv => innerY + innerH - (Math.max(0, wv) / wMax) * innerH;
        const yF = fv => innerY + innerH - (Math.max(0, fv) / fMax) * innerH;

        // Horizontal grid lines
        ctx.strokeStyle = c.rule;
        ctx.lineWidth = 1;
        for (let g = 1; g <= 3; g++) {
            const gy = innerY + (innerH * g) / 4;
            ctx.beginPath();
            ctx.moveTo(innerX, gy);
            ctx.lineTo(innerX + innerW, gy);
            ctx.stroke();
        }

        // Pour phase background bands
        phases.forEach((p, idx) => {
            const x0 = xOf(p.startS), x1 = xOf(p.endS);
            ctx.fillStyle = idx % 2 === 0 ? c.bandA : c.bandB;
            ctx.fillRect(x0, innerY, Math.max(2, x1 - x0), innerH);
            ctx.fillStyle = c.dim;
            ctx.font = '500 18px "Barlow Semi Condensed", "PingFang SC", system-ui, sans-serif';
            ctx.fillText(p.label, x0 + 6, innerY - 12);
        });

        // Flow area gradient
        const grad = ctx.createLinearGradient(0, innerY, 0, innerY + innerH);
        grad.addColorStop(0, c.flowFillTop);
        grad.addColorStop(1, c.flowFillBot);

        // Draw fitted flow curve (splitting on null gaps)
        ctx.lineWidth = 4;
        ctx.strokeStyle = c.amber;
        let seg = [];
        const flushFlow = () => {
            if (seg.length < 2) { seg = []; return; }
            ctx.beginPath();
            ctx.moveTo(seg[0][0], seg[0][1]);
            for (let i = 1; i < seg.length; i++) ctx.lineTo(seg[i][0], seg[i][1]);
            ctx.stroke();
            ctx.lineTo(seg.at(-1)[0], innerY + innerH);
            ctx.lineTo(seg[0][0], innerY + innerH);
            ctx.closePath();
            ctx.fillStyle = grad;
            ctx.fill();
            seg = [];
        };
        for (let i = 0; i < t.length; i++) {
            if (Number.isFinite(f[i])) seg.push([xOf(t[i]), yF(f[i])]);
            else flushFlow();
        }
        flushFlow();

        // Draw weight curve
        ctx.beginPath();
        ctx.strokeStyle = c.ink;
        ctx.lineWidth = 2.5;
        ctx.moveTo(xOf(t[0]), yW(w[0]));
        for (let i = 1; i < t.length; i++) ctx.lineTo(xOf(t[i]), yW(w[i]));
        ctx.stroke();

        // Axis captions
        ctx.fillStyle = c.dim;
        ctx.font = '500 18px "Barlow Semi Condensed", "PingFang SC", system-ui, sans-serif';
        ctx.fillText(`重量 0–${Math.round(wMax)}g`, innerX, plotY + plotH - 12);
        ctx.textAlign = 'right';
        ctx.fillStyle = c.amber;
        ctx.fillText(`流速 0–${fMax.toFixed(0)}g/s`, innerX + innerW, plotY + plotH - 12);
        ctx.textAlign = 'left';
    }

    y += plotH + 28;
    // Detected pour phases strip
    if (phases.length) {
        ctx.fillStyle = c.dim;
        ctx.font = '500 20px "Barlow Semi Condensed", "PingFang SC", system-ui, sans-serif';
        ctx.fillText('注水节奏识别', pad, y + 18);
        y += 32;
        let sx = pad;
        for (const p of phases.slice(0, 5)) {
            const txt = `${p.label} ${fmtDur(p.startS)} · +${Math.round(p.gainG)}g`;
            const pw = drawPill(ctx, sx, y, txt, c.well, c.ink, c.rule);
            sx += pw + 10;
            if (sx > W - pad - 180) break;
        }
        y += 58;
    }

    // Secondary extraction stats
    const st = stats || flowStats(t, f);
    const subStats = [
        `平均流速 ${st?.avg ?? '–'} g/s`,
        `峰值流速 ${st?.peak ?? '–'} g/s`,
        phaseInfo?.drawdownS ? `滴滤收尾 ${phaseInfo.drawdownS}s` : '',
        brew.fav ? '♥ 参考收藏' : '',
    ].filter(Boolean).join('   ·   ');
    ctx.fillStyle = c.dim;
    ctx.font = '500 22px "Barlow Semi Condensed", "PingFang SC", system-ui, sans-serif';
    ctx.fillText(subStats, pad, y + 20);

    y += 54;
    // Tasting notes block
    roundRect(ctx, pad, y, W - pad * 2, Math.max(110, H - pad - y - 24), 14);
    ctx.fillStyle = c.well;
    ctx.fill();
    ctx.fillStyle = c.dim;
    ctx.font = '500 20px "Barlow Semi Condensed", "PingFang SC", system-ui, sans-serif';
    ctx.fillText('风味笔记', pad + 22, y + 34);
    ctx.fillStyle = brew.note ? c.ink : c.dim;
    ctx.font = '400 24px "Barlow Semi Condensed", "PingFang SC", system-ui, sans-serif';
    const noteText = (brew.note || '均衡甜感，干净顺滑。').slice(0, 120);
    // Simple 2-line wrap for CJK/latin mix
    let line = '', lineY = y + 72;
    for (const ch of noteText) {
        if (ctx.measureText(line + ch).width > W - pad * 2 - 44) {
            ctx.fillText(line, pad + 22, lineY);
            line = ch;
            lineY += 34;
            if (lineY > H - pad - 36) break;
        } else {
            line += ch;
        }
    }
    if (line && lineY <= H - pad - 24) ctx.fillText(line, pad + 22, lineY);

    return new Promise((res, rej) =>
        canvas.toBlob(b => (b ? res(b) : rej(new Error('生成图片失败'))), 'image/png'));
}

export async function shareOrDownloadCard(brew, bean, phaseInfo, stats, isDark, toast) {
    const blob = await renderBrewCard(brew, bean, phaseInfo, stats, isDark);
    const filename = `coffee-${(brew.date || '').slice(0, 10) || 'brew'}-${(bean?.name || 'card').replace(/[^\w\u4e00-\u9fa5-]+/g, '')}.png`;
    const file = new File([blob], filename, { type: 'image/png' });
    if (navigator.canShare?.({ files: [file] })) {
        try {
            await navigator.share({
                files: [file],
                title: `${bean?.name || '冲煮记录'} · ${brew.liquid}g`,
            });
            return;
        } catch (e) {
            if (e?.name === 'AbortError') return;
        }
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast?.('已导出分享卡片 PNG');
}
