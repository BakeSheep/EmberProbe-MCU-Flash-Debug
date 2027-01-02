"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.EmberProbeFftKernel = factory();
})(globalThis, function () {
    const WINDOWS = Object.freeze(["hann", "hamming", "blackman", "blackmanharris", "flattop", "rect"]);
    const WINDOW_ENBW = Object.freeze({
        rect: 1,
        hann: 1.5,
        hamming: 1.3628257887517148,
        blackman: 1.7267573696145125,
        blackmanharris: 2.0043529382171654,
        flattop: 3.7702469535089515
    });
    // Half-width of main lobe + first transition in unpadded resolution bins.
    const WINDOW_LOBE_HALF_WIDTH = Object.freeze({
        rect: 2.0,
        hann: 2.6,
        hamming: 2.6,
        blackman: 3.6,
        blackmanharris: 4.6,
        flattop: 5.6
    });
    const MAX_FFT_POINTS = 65536,
        DB_FLOOR = -120,
        MIN_DB_FLOOR = -200,
        WINDOW_CACHE_MAX = 16;

    // Superpose the constant offset after transforming the exact integer differences.
    // At native bins the periodic window has only these cosine terms. Adding the
    // offset before the FFT would round away a small AC component on a large u64.
    const offsetWeights = {
        rect: [1],
        hann: [0.5, -0.25],
        hamming: [0.54, -0.23],
        blackman: [0.42, -0.25, 0.04],
        blackmanharris: [0.35875, -0.244145, 0.07064, -0.00584],
        flattop: [0.21557895, -0.20831579, 0.138631579, -0.0417894735, 0.003473684]
    };

    const fftPlans = new Map();
    const windowCache = new Map();
    let windowScratch = new Float64Array(0);
    let lastNonPow2Key = "";
    let lastNonPow2Entry = null;
    let welchSegScratch = new Float64Array(0);
    const localFloorScratch = new Float64Array(20);

    function ensureScratch(current, needed) {
        if (current.length >= needed) return current;
        let cap = Math.max(64, current.length);
        while (cap < needed) cap <<= 1;
        return new Float64Array(Math.min(MAX_FFT_POINTS, Math.max(needed, cap)));
    }

    // Real-to-complex plan for an N-point real FFT using an M = N/2 complex mixed-radix-8/4 FFT.
    // cos/sin hold W_N^k for k in [0, N/2) (used by unpack, windows, and Dirichlet offset), while
    // stages pack contiguous [c1, s1, c2, s2, c3, s3] twiddles per Radix-4 stage for L1 locality.
    function getPlan(size) {
        let plan = fftPlans.get(size);
        if (plan) return plan;
        const m = size >> 1;
        const bits = Math.round(Math.log2(m));
        const rev = new Uint32Array(m);
        for (let i = 1; i < m; i++) rev[i] = (rev[i >> 1] >> 1) | ((i & 1) << (bits - 1));
        const q = size >> 2;
        const oct = size >> 3;
        const half = size >> 1;
        const cos = new Float64Array(half);
        const sin = new Float64Array(half);
        const step = (2 * Math.PI) / size;
        cos[0] = 1;
        sin[0] = 0;
        for (let k = 1; k <= oct; k++) {
            const angle = step * k;
            const c = Math.cos(angle);
            const s = Math.sin(angle);
            cos[k] = c;
            sin[k] = -s;
            cos[q - k] = s;
            sin[q - k] = -c;
        }
        if (q > 0) {
            cos[q] = 0;
            sin[q] = -1;
        }
        for (let k = 1; k < q; k++) {
            cos[q + k] = sin[k];
            sin[q + k] = -cos[k];
        }
        const stages = [];
        for (let span = bits & 1 ? 32 : 16; span <= m; span <<= 2) {
            const sq = span >> 2;
            const stride = size / span;
            const tw = new Float64Array((sq - 1) * 6);
            for (let k = 1, ti = 0, tw1 = stride; k < sq; k++, ti += 6, tw1 += stride) {
                const tw2 = tw1 << 1;
                const tw3 = tw2 + tw1;
                tw[ti] = cos[tw1];
                tw[ti + 1] = sin[tw1];
                tw[ti + 2] = cos[tw2];
                tw[ti + 3] = sin[tw2];
                if (tw3 < half) {
                    tw[ti + 4] = cos[tw3];
                    tw[ti + 5] = sin[tw3];
                } else {
                    const idx3 = tw3 - half;
                    tw[ti + 4] = -cos[idx3];
                    tw[ti + 5] = -sin[idx3];
                }
            }
            stages.push(tw);
        }
        plan = {
            rev,
            cos,
            sin,
            stages,
            bits,
            re: new Float64Array(m),
            im: new Float64Array(m)
        };
        fftPlans.set(size, plan);
        return plan;
    }

    function weight(window, c) {
        if (window === "hann") return 0.5 * (1 - c);
        if (window === "hamming") return 0.54 - 0.46 * c;
        const c2 = 2 * c * c - 1;
        if (window === "blackman") return 0.42 - 0.5 * c + 0.08 * c2;
        const c3 = 4 * c * c * c - 3 * c;
        if (window === "blackmanharris") return 0.35875 - 0.48829 * c + 0.14128 * c2 - 0.01168 * c3;
        const c4 = 2 * c2 * c2 - 1;
        return 0.21557895 - 0.41663158 * c + 0.277263158 * c2 - 0.083578947 * c3 + 0.006947368 * c4;
    }

    function fillWindowWeights(weights, window, len) {
        weights[0] = weight(window, 1);
        const mid = len >> 1;
        const existingPlan = fftPlans.get(len);
        if (existingPlan) {
            const pCos = existingPlan.cos;
            for (let i = 1; i < mid; i++) {
                const w = weight(window, pCos[i]);
                weights[i] = w;
                weights[len - i] = w;
            }
            if (mid > 0) weights[mid] = weight(window, -1);
            return;
        }
        const factor = (2 * Math.PI) / len;
        const symEnd = (len - 1) >> 1;
        const dc = Math.cos(factor),
            ds = Math.sin(factor);
        let c = 1,
            s = 0;
        for (let i = 1; i <= symEnd; i++) {
            if ((i & 255) === 0) {
                const a = factor * i;
                c = Math.cos(a);
                s = Math.sin(a);
            } else {
                const nc = c * dc - s * ds;
                s = s * dc + c * ds;
                c = nc;
            }
            const w = weight(window, c);
            weights[i] = w;
            weights[len - i] = w;
        }
        if ((len & 1) === 0) weights[mid] = weight(window, -1);
    }

    function getWindow(window, len) {
        const key = window + ":" + len;
        const isPow2 = (len & (len - 1)) === 0;
        if (isPow2) {
            let entry = windowCache.get(key);
            if (entry) {
                windowCache.delete(key);
                windowCache.set(key, entry);
                return entry;
            }
            const weights = new Float64Array(len);
            fillWindowWeights(weights, window, len);
            // Periodic cosine-sum harmonics sum identically to zero for len >= MIN_FFT_SAMPLES > 4.
            entry = { weights, sum: len * offsetWeights[window][0] };
            if (windowCache.size >= WINDOW_CACHE_MAX) {
                const oldest = windowCache.keys().next().value;
                windowCache.delete(oldest);
            }
            windowCache.set(key, entry);
            return entry;
        }
        if (lastNonPow2Key === key && lastNonPow2Entry) return lastNonPow2Entry;
        windowScratch = ensureScratch(windowScratch, len);
        const weights = windowScratch.subarray(0, len);
        fillWindowWeights(weights, window, len);
        lastNonPow2Key = key;
        lastNonPow2Entry = { weights, sum: len * offsetWeights[window][0] };
        return lastNonPow2Entry;
    }

    function toDb(amplitude, floorDb = DB_FLOOR) {
        const floor = Number.isFinite(floorDb) ? floorDb : DB_FLOOR;
        return Number.isFinite(amplitude) && amplitude > 0 ? Math.max(floor, 20 * Math.log10(amplitude)) : floor;
    }

    function dynamicDbFloor(peakDb, minSpan = 120) {
        if (!Number.isFinite(peakDb)) return DB_FLOOR;
        const target = Math.floor((peakDb - minSpan) / 10) * 10;
        return Math.max(MIN_DB_FLOOR, Math.min(DB_FLOOR, target));
    }

    function scaleAmplitude(amplitude, gain, rms = false, isEdgeBin = false) {
        if (!gain || !Number.isFinite(gain)) return 0;
        return (amplitude * Math.abs(gain)) / (rms && !isEdgeBin ? Math.SQRT2 : 1);
    }

    function psdBandwidthHz(series) {
        if (!series || !(series.sampleRateHz > 0)) return 0;
        const segLen = Math.min(series.sampleCount || series.fftSize || 0, series.fftSize || Infinity);
        if (!(segLen > 0)) return 0;
        const enbw = WINDOW_ENBW[series.window] ?? 1;
        return (enbw * series.sampleRateHz) / segLen;
    }

    function radix4Unit(re, im, i0, i1, i2, i3) {
        const r0 = re[i0],
            m0 = im[i0],
            r1 = re[i1],
            m1 = im[i1],
            r2 = re[i2],
            m2 = im[i2],
            r3 = re[i3],
            m3 = im[i3];
        const t0r = r0 + r1,
            t0i = m0 + m1,
            t1r = r0 - r1,
            t1i = m0 - m1;
        const t2r = r2 + r3,
            t2i = m2 + m3,
            t3r = r2 - r3,
            t3i = m2 - m3;
        re[i0] = t0r + t2r;
        im[i0] = t0i + t2i;
        re[i1] = t1r + t3i;
        im[i1] = t1i - t3r;
        re[i2] = t0r - t2r;
        im[i2] = t0i - t2i;
        re[i3] = t1r - t3i;
        im[i3] = t1i + t3r;
    }

    // Mixed-radix-8/4 complex DIT FFT on bit-reversed (re, im) of length M = N/2,
    // using a fused Radix-8 first stage when log2(M) is odd and packed per-stage twiddles.
    function complexFft(re, im, plan) {
        const m = re.length;
        const { stages, bits } = plan;
        let span;
        if (bits & 1) {
            const s12 = Math.SQRT1_2;
            for (let i = 0; i < m; i += 8) {
                const x0r = re[i],
                    x0i = im[i],
                    x1r = re[i + 1],
                    x1i = im[i + 1];
                const x2r = re[i + 2],
                    x2i = im[i + 2],
                    x3r = re[i + 3],
                    x3i = im[i + 3];
                const x4r = re[i + 4],
                    x4i = im[i + 4],
                    x5r = re[i + 5],
                    x5i = im[i + 5];
                const x6r = re[i + 6],
                    x6i = im[i + 6],
                    x7r = re[i + 7],
                    x7i = im[i + 7];
                const a0r = x0r + x1r,
                    a0i = x0i + x1i,
                    a1r = x0r - x1r,
                    a1i = x0i - x1i;
                const a2r = x2r + x3r,
                    a2i = x2i + x3i,
                    a3r = x2r - x3r,
                    a3i = x2i - x3i;
                const a4r = x4r + x5r,
                    a4i = x4i + x5i,
                    a5r = x4r - x5r,
                    a5i = x4i - x5i;
                const a6r = x6r + x7r,
                    a6i = x6i + x7i,
                    a7r = x6r - x7r,
                    a7i = x6i - x7i;
                const t0r = a0r + a2r,
                    t0i = a0i + a2i,
                    t1r = a0r - a2r,
                    t1i = a0i - a2i;
                const t2r = a4r + a6r,
                    t2i = a4i + a6i,
                    t3r = a4r - a6r,
                    t3i = a4i - a6i;
                re[i] = t0r + t2r;
                im[i] = t0i + t2i;
                re[i + 2] = t1r + t3i;
                im[i + 2] = t1i - t3r;
                re[i + 4] = t0r - t2r;
                im[i + 4] = t0i - t2i;
                re[i + 6] = t1r - t3i;
                im[i + 6] = t1i + t3r;
                const r2 = s12 * (a5r + a5i),
                    m2 = s12 * (a5i - a5r);
                const r3 = s12 * (a7i - a7r),
                    m3 = -s12 * (a7r + a7i);
                const u0r = a1r + a3i,
                    u0i = a1i - a3r,
                    u1r = a1r - a3i,
                    u1i = a1i + a3r;
                const u2r = r2 + r3,
                    u2i = m2 + m3,
                    u3r = r2 - r3,
                    u3i = m2 - m3;
                re[i + 1] = u0r + u2r;
                im[i + 1] = u0i + u2i;
                re[i + 3] = u1r + u3i;
                im[i + 3] = u1i - u3r;
                re[i + 5] = u0r - u2r;
                im[i + 5] = u0i - u2i;
                re[i + 7] = u1r - u3i;
                im[i + 7] = u1i + u3r;
            }
            span = 32;
        } else {
            for (let i = 0; i < m; i += 4) radix4Unit(re, im, i, i + 1, i + 2, i + 3);
            span = 16;
        }
        for (let sIdx = 0; span <= m; span <<= 2, sIdx++) {
            const q = span >> 2;
            const tw = stages[sIdx];
            for (let base = 0; base < m; base += span) {
                radix4Unit(re, im, base, base + q, base + q * 2, base + q * 3);
                for (let k = 1, ti = 0; k < q; k++, ti += 6) {
                    const c1 = tw[ti],
                        s1 = tw[ti + 1],
                        c2 = tw[ti + 2],
                        s2 = tw[ti + 3],
                        c3 = tw[ti + 4],
                        s3 = tw[ti + 5];
                    const i0 = base + k,
                        i1 = i0 + q,
                        i2 = i1 + q,
                        i3 = i2 + q;
                    const r0 = re[i0],
                        m0 = im[i0];
                    const xr1 = re[i1],
                        xi1 = im[i1];
                    const xr2 = re[i2],
                        xi2 = im[i2];
                    const xr3 = re[i3],
                        xi3 = im[i3];
                    const r1 = c2 * xr1 - s2 * xi1,
                        m1 = s2 * xr1 + c2 * xi1;
                    const r2 = c1 * xr2 - s1 * xi2,
                        m2 = s1 * xr2 + c1 * xi2;
                    const r3 = c3 * xr3 - s3 * xi3,
                        m3 = s3 * xr3 + c3 * xi3;
                    const t0r = r0 + r1,
                        t0i = m0 + m1;
                    const t1r = r0 - r1,
                        t1i = m0 - m1;
                    const t2r = r2 + r3,
                        t2i = m2 + m3;
                    const t3r = r2 - r3,
                        t3i = m2 - m3;
                    re[i0] = t0r + t2r;
                    im[i0] = t0i + t2i;
                    re[i1] = t1r + t3i;
                    im[i1] = t1i - t3r;
                    re[i2] = t0r - t2r;
                    im[i2] = t0i - t2i;
                    re[i3] = t1r - t3i;
                    im[i3] = t1i + t3r;
                }
            }
        }
    }

    function magnitudeOf(r, m) {
        const raw = Math.sqrt(r * r + m * m);
        return Number.isFinite(raw) ? raw : Math.hypot(r, m);
    }

    // Closed-form Dirichlet kernel evaluator for a zero-padded periodic cosine-sum window at bin k.
    // Reuses plan.cos/sin with zero trig calls in the hot loop and no secondary FFT allocation.
    function createDirichletOffset(window, len, size, base, plan) {
        const weights = offsetWeights[window];
        const pCount = weights.length - 1;
        const mc = new Float64Array(pCount + 1);
        const ms = new Float64Array(pCount + 1);
        const stepL = (2 * Math.PI) / len;
        for (let m = 0; m <= pCount; m++) {
            mc[m] = Math.cos(stepL * m);
            ms[m] = Math.sin(stepL * m);
        }
        const half = size >> 1;
        const mask = size - 1;
        const { cos, sin } = plan;
        const c0 = weights[0];
        let outR = 0,
            outI = 0;
        return {
            eval(k) {
                const kl = (k * len) & mask;
                if (kl === 0) {
                    const native = (k * len) / size;
                    outR = base * len * (weights[native] ?? 0);
                    outI = 0;
                    return;
                }
                let nr, ni;
                if (kl < half) {
                    nr = 1 - cos[kl];
                    ni = -sin[kl];
                } else {
                    const idx = kl - half;
                    nr = 1 + cos[idx];
                    ni = sin[idx];
                }
                const ck = k < half ? cos[k] : -1;
                const sk = k < half ? sin[k] : 0;
                const d0r = 1 - ck,
                    d0i = -sk;
                const d0 = c0 / (d0r * d0r + d0i * d0i);
                let sr = d0r * d0,
                    si = -d0i * d0;
                for (let m = 1; m <= pCount; m++) {
                    const cm = weights[m];
                    const cmc = mc[m],
                        cms = ms[m];
                    const a1r = ck * cmc - sk * cms;
                    const a1i = ck * cms + sk * cmc;
                    const d1r = 1 - a1r,
                        d1i = -a1i;
                    const inv1 = cm / (d1r * d1r + d1i * d1i);
                    sr += d1r * inv1;
                    si -= d1i * inv1;

                    const a2r = ck * cmc + sk * cms;
                    const a2i = sk * cmc - ck * cms;
                    const d2r = 1 - a2r,
                        d2i = -a2i;
                    const inv2 = cm / (d2r * d2r + d2i * d2i);
                    sr += d2r * inv2;
                    si -= d2i * inv2;
                }
                outR = base * (nr * sr - ni * si);
                outI = base * (nr * si + ni * sr);
            },
            r: () => outR,
            i: () => outI
        };
    }

    function spectrumInto(signal, size, window, removeDc, base, magnitudes) {
        const plan = getPlan(size);
        const { rev, cos, sin, re, im } = plan;
        const m = size >> 1;
        const len = signal.length;
        // Subtract the common offset before summing so it cannot leak into low bins.
        const origin = removeDc ? signal[0] : 0;
        let mean = 0;
        if (removeDc) {
            for (let i = 0; i < len; i++) mean += signal[i] - origin;
            mean /= len;
        }
        const preZero = len < (size * 3) >> 2;
        if (preZero) {
            re.fill(0);
            im.fill(0);
        }
        let sum;
        const pairs = len >> 1;
        if (window === "rect") {
            sum = len;
            for (let k = 0; k < pairs; k++) {
                const j = rev[k];
                const i2 = k << 1;
                re[j] = signal[i2] - origin - mean;
                im[j] = signal[i2 + 1] - origin - mean;
            }
            if (len & 1) {
                const j = rev[pairs];
                re[j] = signal[len - 1] - origin - mean;
                im[j] = 0;
            }
        } else {
            const win = getWindow(window, len);
            const w = win.weights;
            sum = win.sum;
            for (let k = 0; k < pairs; k++) {
                const j = rev[k];
                const i2 = k << 1;
                re[j] = (signal[i2] - origin - mean) * w[i2];
                im[j] = (signal[i2 + 1] - origin - mean) * w[i2 + 1];
            }
            if (len & 1) {
                const j = rev[pairs];
                re[j] = (signal[len - 1] - origin - mean) * w[len - 1];
                im[j] = 0;
            }
        }
        if (!preZero) {
            for (let k = (len + 1) >> 1; k < m; k++) {
                const j = rev[k];
                re[j] = 0;
                im[j] = 0;
            }
        }

        complexFft(re, im, plan);

        const invSum = 1 / sum;
        const invSum2 = 2 / sum;
        const restoreNative = !removeDc && base !== 0 && size === len;
        const nativeWeights = restoreNative ? offsetWeights[window] : null;
        const dirichlet =
            !removeDc && base !== 0 && size > len ? createDirichletOffset(window, len, size, base, plan) : null;

        let x0r = re[0] + im[0];
        let xMr = re[0] - im[0],
            xMi = 0;
        if (restoreNative) {
            x0r += base * len * nativeWeights[0];
        } else if (dirichlet) {
            dirichlet.eval(0);
            x0r += dirichlet.r();
            dirichlet.eval(m);
            xMr += dirichlet.r();
            xMi += dirichlet.i();
        }
        magnitudes[0] = Math.abs(x0r) * invSum;
        magnitudes[m] = (xMi === 0 ? Math.abs(xMr) : magnitudeOf(xMr, xMi)) * invSum;

        const q = m >> 1;
        if (q > 0) {
            let xqr = re[q],
                xqi = -im[q];
            if (restoreNative && q < nativeWeights.length) {
                xqr += base * len * nativeWeights[q];
            } else if (dirichlet) {
                dirichlet.eval(q);
                xqr += dirichlet.r();
                xqi += dirichlet.i();
            }
            magnitudes[q] = magnitudeOf(xqr, xqi) * invSum2;
        }

        if (!restoreNative && !dirichlet) {
            for (let k = 1; k < q; k++) {
                const idx = m - k;
                const rk = re[k],
                    ik = im[k],
                    rm = re[idx],
                    im_ = im[idx];
                const er = 0.5 * (rk + rm),
                    ei = 0.5 * (ik - im_);
                const or = 0.5 * (ik + im_),
                    oi = 0.5 * (rm - rk);
                const c = cos[k],
                    s = sin[k];
                const tr = c * or - s * oi,
                    ti = s * or + c * oi;
                magnitudes[k] = magnitudeOf(er + tr, ei + ti) * invSum2;
                magnitudes[idx] = magnitudeOf(er - tr, ti - ei) * invSum2;
            }
        } else {
            const nwLen = nativeWeights ? nativeWeights.length : 0;
            for (let k = 1; k < q; k++) {
                const idx = m - k;
                const rk = re[k],
                    ik = im[k],
                    rm = re[idx],
                    im_ = im[idx];
                const er = 0.5 * (rk + rm),
                    ei = 0.5 * (ik - im_);
                const or = 0.5 * (ik + im_),
                    oi = 0.5 * (rm - rk);
                const c = cos[k],
                    s = sin[k];
                const tr = c * or - s * oi,
                    ti = s * or + c * oi;
                let xr1 = er + tr,
                    xi1 = ei + ti;
                let xr2 = er - tr,
                    xi2 = ti - ei;
                if (restoreNative) {
                    if (k < nwLen) xr1 += base * len * nativeWeights[k];
                } else {
                    dirichlet.eval(k);
                    xr1 += dirichlet.r();
                    xi1 += dirichlet.i();
                    dirichlet.eval(idx);
                    xr2 += dirichlet.r();
                    xi2 += dirichlet.i();
                }
                magnitudes[k] = magnitudeOf(xr1, xi1) * invSum2;
                magnitudes[idx] = magnitudeOf(xr2, xi2) * invSum2;
            }
        }
        return magnitudes;
    }

    function spectrum(signal, size, window, removeDc, base) {
        return spectrumInto(signal, size, window, removeDc, base, new Float64Array((size >> 1) + 1));
    }

    // Welch 50%-overlapping segmented power averaging: averages |X_j[k]|^2 across segments
    // and returns sqrt(meanPower) so coherent tone amplitudes and white-noise PSD remain calibrated.
    function welchSpectrum(signal, size, window, removeDc, base, segments, hop) {
        const outLen = (size >> 1) + 1;
        const acc = new Float64Array(outLen);
        if (welchSegScratch.length < outLen) welchSegScratch = new Float64Array(outLen);
        const segMags = welchSegScratch.subarray(0, outLen);
        for (let seg = 0; seg < segments; seg++) {
            const offset = seg * hop;
            const slice = signal.subarray
                ? signal.subarray(offset, offset + size)
                : signal.slice(offset, offset + size);
            spectrumInto(slice, size, window, removeDc, base, segMags);
            for (let k = 0; k < outLen; k++) {
                const v = segMags[k];
                acc[k] += v * v;
            }
        }
        const inv = 1 / segments;
        for (let k = 0; k < outLen; k++) acc[k] = Math.sqrt(acc[k] * inv);
        return acc;
    }

    // Upper envelope |W(d)/W(0)| of window sidelobes at distance d (in native unpadded bins)
    // with ~4-5 dB safety margin so sidelobes of a strong peak never hijack P2/P3.
    function sidelobeEnvelope(window, d) {
        if (!(d > 0)) return 1;
        if (window === "hann") return d > 1.5 ? 1.6 / (Math.PI * d * (d * d - 1)) : 1;
        if (window === "rect") return 1.5 / (Math.PI * d);
        if (window === "hamming") return Math.min(0.011, 0.075 / d);
        if (window === "blackman") return Math.min(0.0022, 0.19 / (d * d * d));
        if (window === "blackmanharris" || window === "flattop") return Math.min(4.5e-5, 4e-4 / d);
        return 0;
    }

    // Order-statistic local noise-floor estimate from flanking cells outside the guard band.
    function localNoiseFloor(magnitudes, bin, minSep, len) {
        if (len < 16) return 0;
        const guard = Math.max(2, minSep);
        const train = Math.max(4, guard * 2);
        const stride = Math.max(1, Math.floor(train / 8));
        let n = 0;
        const leftEnd = bin - guard;
        const leftStart = Math.max(1, leftEnd - train);
        for (let i = leftEnd; i >= leftStart && n < 10; i -= stride) localFloorScratch[n++] = magnitudes[i];
        const rightStart = bin + guard;
        const rightEnd = Math.min(len - 1, rightStart + train);
        for (let i = rightStart; i <= rightEnd && n < 20; i += stride) localFloorScratch[n++] = magnitudes[i];
        if (n < 4) return 0;
        // Insertion sort small fixed buffer (n <= 20) to get median.
        for (let i = 1; i < n; i++) {
            const v = localFloorScratch[i];
            let j = i - 1;
            while (j >= 0 && localFloorScratch[j] > v) {
                localFloorScratch[j + 1] = localFloorScratch[j];
                j--;
            }
            localFloorScratch[j + 1] = v;
        }
        const mid = n >> 1;
        return n & 1 ? localFloorScratch[mid] : 0.5 * (localFloorScratch[mid - 1] + localFloorScratch[mid]);
    }

    // Sub-bin frequency & amplitude refinement on interior single-sided bins (2 <= bin <= len - 3).
    // Uses exact closed-form estimators for unpadded Hann (Grandke) and Rectangular (sinc ratio),
    // and 3-point log-parabolic interpolation for all other windows and zero-padded spectra.
    function refinePeak(magnitudes, bin, df, win, zeroPadRatio, isPower) {
        const rawC = magnitudes[bin];
        const baseAmp = isPower ? Math.sqrt(rawC) : rawC;
        const len = magnitudes.length;
        if (bin < 2 || bin > len - 3 || !(rawC > 0)) {
            return { bin, freqHz: bin * df, amplitude: baseAmp };
        }
        const rawL = magnitudes[bin - 1];
        const rawR = magnitudes[bin + 1];
        if (!(rawL > 0) || !(rawR > 0) || rawC < rawL || rawC < rawR) {
            return { bin, freqHz: bin * df, amplitude: baseAmp };
        }
        const yC = baseAmp;
        const yL = isPower ? Math.sqrt(rawL) : rawL;
        const yR = isPower ? Math.sqrt(rawR) : rawR;
        // Avoid amplifying -300 dB floating-point noise on exact-bin rectangular tones.
        if (Math.max(yL, yR) <= yC * 1e-5) {
            return { bin, freqHz: bin * df, amplitude: yC };
        }
        if (zeroPadRatio === 1 && (win === "hann" || win === "rect")) {
            const right = yR >= yL;
            const r = (right ? yR : yL) / yC;
            const opp = (right ? yL : yR) / yC;
            if (win === "hann") {
                const rawDelta = (2 * r - 1) / (r + 1);
                if (rawDelta >= 0 && rawDelta <= 0.5) {
                    const expectedOpp = (1 - rawDelta) / (2 + rawDelta);
                    if (Math.abs(opp - expectedOpp) <= 0.12) {
                        const delta = yR === yL ? 0 : right ? rawDelta : -rawDelta;
                        const absD = Math.abs(delta);
                        const amp =
                            absD < 1e-7 ? yC : (yC * (Math.PI * absD * (1 - absD * absD))) / Math.sin(Math.PI * absD);
                        return { bin, freqHz: (bin + delta) * df, amplitude: amp };
                    }
                }
            } else {
                const rawDelta = r / (1 + r);
                if (rawDelta >= 0 && rawDelta <= 0.5) {
                    const expectedOpp = rawDelta / (1 + rawDelta);
                    if (Math.abs(opp - expectedOpp) <= 0.12) {
                        const delta = yR === yL ? 0 : right ? rawDelta : -rawDelta;
                        const absD = Math.abs(delta);
                        const amp = absD < 1e-7 ? yC : (yC * (Math.PI * absD)) / Math.sin(Math.PI * absD);
                        return { bin, freqHz: (bin + delta) * df, amplitude: amp };
                    }
                }
            }
        }
        if (Math.min(yL, yR) <= yC * 1e-7) {
            return { bin, freqHz: bin * df, amplitude: yC };
        }
        const a = Math.log(yL);
        const b = Math.log(yC);
        const g = Math.log(yR);
        const denom = a - 2 * b + g;
        if (!(denom < -1e-12)) return { bin, freqHz: bin * df, amplitude: yC };
        const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (a - g)) / denom));
        const amp = Math.exp(b - 0.25 * (a - g) * delta);
        return { bin, freqHz: (bin + delta) * df, amplitude: Number.isFinite(amp) && amp >= yC ? amp : yC };
    }

    function detectPeaks(magnitudes, df, maxPeaks = 3, opts = null) {
        if (typeof maxPeaks === "object" && maxPeaks !== null) {
            opts = maxPeaks;
            maxPeaks = Number.isInteger(opts.maxPeaks) ? opts.maxPeaks : 3;
        }
        const len = magnitudes.length;
        if (len <= 1 || maxPeaks <= 0) return [];
        const win = opts?.window && Object.hasOwn(WINDOW_LOBE_HALF_WIDTH, opts.window) ? opts.window : null;
        const zeroPadRatio = Number.isFinite(opts?.zeroPadRatio) && opts.zeroPadRatio >= 1 ? opts.zeroPadRatio : 1;
        const isPower = !!opts?.isPower;
        const minSep = win ? Math.max(2, Math.ceil(WINDOW_LOBE_HALF_WIDTH[win] * zeroPadRatio)) : 2;
        const limit = win ? Math.max(64, maxPeaks * 16) : Math.max(12, maxPeaks * 4);
        const top = [];
        let minTop = 0;
        let prev = -Infinity;
        let cur = magnitudes[1];
        for (let bin = 1; bin < len; bin++) {
            const next = bin + 1 < len ? magnitudes[bin + 1] : 0;
            if (cur > minTop && cur > prev && cur >= next) {
                let pos = top.length;
                while (pos > 0 && cur > top[pos - 1].raw) pos--;
                top.splice(pos, 0, { bin, raw: cur });
                if (top.length > limit) top.pop();
                if (top.length === limit) minTop = top[limit - 1].raw;
            }
            prev = cur;
            cur = next;
        }
        if (!top.length) return [];
        const globalMax = top[0].raw;
        const rawNoiseFloor = Number.isFinite(opts?.noiseFloor) && opts.noiseFloor > 0 ? opts.noiseFloor : 0;
        const noiseFloor = isPower ? rawNoiseFloor * rawNoiseFloor : rawNoiseFloor;
        if (noiseFloor > 0 && globalMax <= noiseFloor) return [];
        const relFloor = isPower ? globalMax * 1e-12 : globalMax * 1e-6;
        const promRatio = isPower ? 4 : 2;
        const dcMag = magnitudes[0];
        const checkDc = !!win && dcMag > 0 && !(win === "rect" && zeroPadRatio === 1);
        const dcRef = isPower ? 4 * dcMag : 2 * dcMag;
        const winWeights = win ? offsetWeights[win] : null;
        const accepted = [];
        for (let i = 0; i < top.length; i++) {
            const cand = top[i];
            if (win && cand.raw < relFloor) break;
            if (checkDc) {
                if (zeroPadRatio === 1 && winWeights) {
                    if (cand.bin < winWeights.length) {
                        const leak = (2 * dcMag * Math.abs(winWeights[cand.bin])) / winWeights[0];
                        const thresh = isPower ? leak * leak * 1.1025 : leak * 1.05;
                        if (cand.raw <= thresh) continue;
                    } else if (cand.raw <= (isPower ? dcMag * dcMag * 1e-24 : dcMag * 1e-12)) {
                        continue;
                    }
                } else if (cand.bin < minSep) {
                    if (cand.raw <= dcRef * (isPower ? 1.1025 : 1.05)) continue;
                } else {
                    const dcEnv = sidelobeEnvelope(win, cand.bin / zeroPadRatio);
                    if (cand.raw <= (isPower ? dcRef * dcEnv * dcEnv : dcRef * dcEnv)) continue;
                }
            }
            let blocked = false;
            for (let j = 0; j < accepted.length; j++) {
                const p = accepted[j];
                const dist = Math.abs(cand.bin - p.bin);
                if (dist < minSep) {
                    blocked = true;
                    break;
                }
                if (win) {
                    const env = sidelobeEnvelope(win, dist / zeroPadRatio);
                    const envThresh = isPower ? p.raw * env * env : p.raw * env;
                    if (cand.raw <= envThresh) {
                        blocked = true;
                        break;
                    }
                }
            }
            if (blocked) continue;
            if (win && accepted.length > 0 && len >= 16) {
                const floor = localNoiseFloor(magnitudes, cand.bin, minSep, len);
                if (floor > 0 && cand.raw < floor * promRatio) continue;
            }
            accepted.push(cand);
            if (accepted.length === maxPeaks) break;
        }
        const peaks = new Array(accepted.length);
        for (let i = 0; i < accepted.length; i++) {
            peaks[i] = refinePeak(magnitudes, accepted[i].bin, df, win, zeroPadRatio, isPower);
        }
        return peaks;
    }

    return {
        WINDOWS,
        WINDOW_ENBW,
        WINDOW_LOBE_HALF_WIDTH,
        DB_FLOOR,
        MIN_DB_FLOOR,
        offsetWeights,
        ensureScratch,
        getPlan,
        getWindow,
        complexFft,
        createDirichletOffset,
        spectrum,
        welchSpectrum,
        detectPeaks,
        toDb,
        dynamicDbFloor,
        scaleAmplitude,
        psdBandwidthHz
    };
});
