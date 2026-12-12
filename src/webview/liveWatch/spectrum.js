"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.EmberProbeSpectrum = factory();
})(globalThis, function () {
    // Radix-2, in-place on the real part. The input is always a fresh, uniformly spaced window.
    function amplitudes(real, hann) {
        const n = real.length;
        const imag = new Float64Array(n);
        let mean = 0;
        for (const value of real) mean += value / n;
        for (let i = 0; i < n; i++) {
            const weight = hann ? 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n) : 1;
            real[i] = (real[i] - mean) * weight;
        }
        for (let i = 1, j = 0; i < n; i++) {
            let bit = n >> 1;
            while (j & bit) {
                j ^= bit;
                bit >>= 1;
            }
            j ^= bit;
            if (i < j) [real[i], real[j]] = [real[j], real[i]];
        }
        for (let size = 2; size <= n; size *= 2) {
            const half = size / 2;
            for (let k = 0; k < half; k++) {
                const angle = (-2 * Math.PI * k) / size;
                const cos = Math.cos(angle),
                    sin = Math.sin(angle);
                for (let i = k; i < n; i += size) {
                    const j = i + half;
                    const re = real[j] * cos - imag[j] * sin;
                    const im = real[j] * sin + imag[j] * cos;
                    real[j] = real[i] - re;
                    imag[j] = imag[i] - im;
                    real[i] += re;
                    imag[i] += im;
                }
            }
        }
        // Single-sided peak amplitudes, with the coherent gain of a periodic Hann window removed.
        const bins = new Float64Array(n / 2 + 1);
        const gain = hann ? n / 2 : n;
        for (let k = 1; k <= n / 2; k++) bins[k] = (Math.hypot(real[k], imag[k]) / gain) * (k === n / 2 ? 1 : 2);
        return bins;
    }

    function analyze(data, hann = true) {
        const n = data.length / 2;
        if (!Number.isInteger(n) || n < 64 || n > 4096 || n & (n - 1)) return { issue: "size" };
        const step = (data[2 * n - 2] - data[0]) / (n - 1);
        if (!(step > 0) || !Number.isFinite(step)) return { issue: "timing" };
        let variance = 0;
        for (let i = 0; i < data.length; i += 2) {
            if (!Number.isFinite(data[i + 1])) return { issue: "gap" };
            if (i === 0) continue;
            const dt = data[i] - data[i - 2];
            if (!Number.isFinite(dt) || dt <= 0) return { issue: "timing" };
            if (dt > 3 * step) return { issue: "gap" };
            variance += (dt / step - 1) ** 2;
        }
        // A probe clock is not a uniform sample clock. Interpolate between adjacent raw samples only.
        const real = new Float64Array(n);
        const offset = data[1];
        for (let i = 0, j = 0; i < n; i++) {
            const time = data[0] + i * step;
            while (j < data.length - 4 && data[j + 2] < time) j += 2;
            const ratio = (time - data[j]) / (data[j + 2] - data[j]);
            real[i] = data[j + 1] - offset + ratio * (data[j + 3] - data[j + 1]);
        }
        const bins = amplitudes(real, hann);
        let peak = 0;
        for (let k = 1; k < bins.length; k++) {
            if (!Number.isFinite(bins[k])) return { issue: "range" };
            // The Nyquist bin and its Hann neighbour can tie after single-sided scaling.
            if (bins[k] > 0 && bins[k] >= bins[peak]) peak = k;
        }
        const hz = 1000 / step;
        return { bins, peak, hz, resolution: hz / n, jitter: Math.sqrt(variance / (n - 1)) };
    }
    return { analyze };
});
