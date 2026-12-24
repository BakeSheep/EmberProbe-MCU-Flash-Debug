"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.EmberProbeChartPrimitives = factory();
})(globalThis, function () {
    function prepareCanvas(canvas, ctx, width, height, pixelRatio) {
        var dpr = Math.max(1, pixelRatio || 1),
            w = width ?? canvas.clientWidth,
            h = height ?? canvas.clientHeight;
        if (!w || !h) return null;
        if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        return { dpr, w, h };
    }
    function drawAxisBadge(ctx, text, x, y, maxWidth, fill, stroke, align, canvasWidth, fontFamily) {
        ctx.save();
        ctx.font = "10px " + (fontFamily || "sans-serif");
        var width = Math.min(maxWidth, Math.max(34, ctx.measureText(text).width + 8)),
            height = 17,
            left = align === "center" ? x - width / 2 : x,
            top = y - height / 2;
        left = Math.max(1, Math.min(canvasWidth - width - 1, left));
        ctx.fillStyle = fill;
        ctx.strokeStyle = stroke;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.rect(left, top, width, height);
        ctx.fill();
        ctx.stroke();
        ctx.beginPath();
        ctx.rect(left + 3, top, width - 6, height);
        ctx.clip();
        ctx.fillStyle = stroke;
        ctx.textAlign = align === "center" ? "center" : "left";
        ctx.textBaseline = "middle";
        ctx.fillText(text, align === "center" ? left + width / 2 : left + 4, y);
        ctx.restore();
    }
    function drawCrosshairLines(ctx, x, y, g, color) {
        ctx.save();
        ctx.setLineDash([4, 3]);
        ctx.globalAlpha = 0.72;
        ctx.lineWidth = 1;
        ctx.strokeStyle = color;
        ctx.beginPath();
        ctx.moveTo(x, g.padT);
        ctx.lineTo(x, g.padT + g.ph);
        ctx.moveTo(g.padL, y);
        ctx.lineTo(g.padL + g.pw, y);
        ctx.stroke();
        ctx.restore();
    }
    function themeKey(doc) {
        const body = doc?.body;
        const root = doc?.documentElement;
        return (
            (body?.className || "") +
            "\0" +
            (body?.getAttribute?.("style") || "") +
            "\0" +
            (root?.getAttribute?.("style") || "")
        );
    }
    function readThemeStyle(doc, view, key = themeKey(doc)) {
        const body = doc?.body;
        const cs = view.getComputedStyle(body);
        const vars = {
            "--vscode-descriptionForeground": cs.getPropertyValue("--vscode-descriptionForeground"),
            "--vscode-editor-background": cs.getPropertyValue("--vscode-editor-background"),
            "--vscode-focusBorder": cs.getPropertyValue("--vscode-focusBorder"),
            "--vscode-foreground": cs.getPropertyValue("--vscode-foreground")
        };
        return {
            key,
            fontFamily: cs.fontFamily,
            getPropertyValue: (name) => vars[name] || ""
        };
    }
    return { prepareCanvas, drawAxisBadge, drawCrosshairLines, readThemeStyle, themeKey };
});
