"use strict";

function emitRawField(buffer, dv, selected, t, sink) {
    const kind = buffer[selected + 2];
    const cursor = selected + 3;
    let value = null,
        text = null;
    if (kind === 1) value = dv.getInt32(cursor, true);
    else if (kind === 2) value = dv.getFloat32(cursor, true);
    else if (kind === 3) value = dv.getFloat64(cursor, true);
    else if (kind === 4) {
        text = buffer.toString("utf8", cursor + 4, cursor + 4 + dv.getUint32(cursor, true));
        value = Number(text);
    }
    if (value === 0) value = 0;
    const exact = kind === 4 && String(value) !== text ? text : null;
    sink.add(t, value, exact);
}

// Zero-object columnar sink for archive raw reads (queryRaw / queryRawBatch).
// Keeps only the newest maxPoints samples via a growable ring buffer when ordered,
// or sorts once at finish when disordered.
class RawColumnSink {
    constructor(
        min,
        max,
        memStart,
        maxPoints,
        disorder,
        estimatedPoints = 0,
        omitFullPresent = false,
        allocFloat64 = null
    ) {
        this.min = min;
        this.max = max;
        this.memStart = memStart;
        this.maxPoints = maxPoints;
        this.disorder = disorder;
        this.omitFullPresent = omitFullPresent;
        this.allocFloat64 = allocFloat64;
        this.cap = Math.max(16, Math.min(maxPoints, estimatedPoints > 0 ? estimatedPoints : 256));
        this.times = allocFloat64 ? allocFloat64(this.cap) : new Float64Array(this.cap);
        this.values = allocFloat64 ? allocFloat64(this.cap) : new Float64Array(this.cap);
        this.present = omitFullPresent ? null : new Uint8Array(this.cap);
        this.texts = [];
        this.hasMissing = false;
        this.total = 0;
        this.writePos = 0;
        this.wrapped = false;
    }
    _ensurePresent() {
        if (this.present) return;
        const present = new Uint8Array(this.cap);
        const filled = this.wrapped ? this.maxPoints : this.total;
        if (filled > 0) present.fill(1, 0, filled);
        this.present = present;
    }
    _grow(nextCap) {
        const times = this.allocFloat64 ? this.allocFloat64(nextCap) : new Float64Array(nextCap);
        const values = this.allocFloat64 ? this.allocFloat64(nextCap) : new Float64Array(nextCap);
        times.set(this.times);
        values.set(this.values);
        this.times = times;
        this.values = values;
        if (this.present) {
            const present = new Uint8Array(nextCap);
            present.set(this.present);
            this.present = present;
        }
        this.cap = nextCap;
    }
    reserve(extra) {
        if (this.disorder || this.wrapped) return;
        const needed = this.total + extra;
        if (needed > this.cap && needed <= this.maxPoints) {
            this._grow(Math.min(this.maxPoints, Math.max(needed, this.cap * 2)));
        }
    }
    markMissingAt(idx, fillEnd = idx) {
        this.hasMissing = true;
        if (!this.present) {
            const present = new Uint8Array(this.cap);
            present.fill(1, 0, fillEnd);
            this.present = present;
        }
        this.present[idx] = 0;
        this.values[idx] = 0;
    }
    add(t, value, exact) {
        if (t < this.min || t > this.max || t >= this.memStart) return;
        const valid = value !== null && Number.isFinite(value);
        if (!valid) {
            this.hasMissing = true;
            this._ensurePresent();
        }
        if (!this.disorder) {
            if (!this.wrapped && this.total === this.cap) {
                if (this.cap < this.maxPoints) {
                    this._grow(Math.min(this.maxPoints, this.cap * 2));
                } else {
                    this.wrapped = true;
                    this.writePos = 0;
                }
            }
            const idx = this.wrapped ? this.writePos : this.total;
            this.times[idx] = t;
            this.values[idx] = valid ? value : 0;
            if (this.present) this.present[idx] = valid ? 1 : 0;
            if (exact !== null) {
                this.texts.push([this.total, exact]);
                if (this.wrapped && this.texts.length > this.maxPoints * 2) {
                    const keepFrom = this.total - this.maxPoints + 1;
                    let drop = 0;
                    while (drop < this.texts.length && this.texts[drop][0] < keepFrom) drop++;
                    if (drop) this.texts.splice(0, drop);
                }
            }
            this.total++;
            if (this.wrapped) {
                this.writePos++;
                if (this.writePos === this.maxPoints) this.writePos = 0;
            }
            return;
        }
        if (this.total === this.cap) this._grow(this.cap * 2);
        const idx = this.total++;
        this.times[idx] = t;
        this.values[idx] = valid ? value : 0;
        if (this.present) this.present[idx] = valid ? 1 : 0;
        if (exact !== null) this.texts.push([idx, exact]);
    }
    finish(truncated) {
        if (!this.total) {
            return {
                times: new Float64Array(0),
                values: new Float64Array(0),
                present: this.omitFullPresent ? null : new Uint8Array(0),
                texts: [],
                length: 0,
                hasMissing: false,
                truncated
            };
        }
        if (!this.disorder) {
            const length = this.wrapped ? this.maxPoints : this.total;
            if (!this.wrapped) {
                const exactFit = length === this.cap;
                return {
                    times: exactFit ? this.times : this.times.subarray(0, length),
                    values: exactFit ? this.values : this.values.subarray(0, length),
                    present: this.present ? (exactFit ? this.present : this.present.subarray(0, length)) : null,
                    texts: this.texts,
                    length,
                    hasMissing: this.hasMissing,
                    truncated
                };
            }
            const times = new Float64Array(length);
            const values = new Float64Array(length);
            const present = this.present ? new Uint8Array(length) : null;
            const head = this.writePos;
            const tailLen = length - head;
            times.set(this.times.subarray(head, length), 0);
            values.set(this.values.subarray(head, length), 0);
            if (present) present.set(this.present.subarray(head, length), 0);
            if (head > 0) {
                times.set(this.times.subarray(0, head), tailLen);
                values.set(this.values.subarray(0, head), tailLen);
                if (present) present.set(this.present.subarray(0, head), tailLen);
            }
            const baseSeq = this.total - length;
            const texts = [];
            for (let i = 0; i < this.texts.length; i++) {
                const entry = this.texts[i];
                if (entry[0] >= baseSeq) texts.push([entry[0] - baseSeq, entry[1]]);
            }
            return { times, values, present, texts, length, hasMissing: this.hasMissing, truncated: true };
        }
        const order = new Uint32Array(this.total);
        for (let i = 0; i < this.total; i++) order[i] = i;
        const srcTimes = this.times;
        order.sort((a, b) => srcTimes[a] - srcTimes[b]);
        const skip = Math.max(0, this.total - this.maxPoints);
        const length = this.total - skip;
        const times = new Float64Array(length);
        const values = new Float64Array(length);
        const present = this.present ? new Uint8Array(length) : null;
        const textMap = this.texts.length ? new Map(this.texts) : null;
        const texts = [];
        let hasMissing = false;
        for (let i = 0; i < length; i++) {
            const src = order[skip + i];
            times[i] = srcTimes[src];
            values[i] = this.values[src];
            if (present) {
                const p = this.present[src];
                present[i] = p;
                if (!p) hasMissing = true;
            }
            if (textMap) {
                const text = textMap.get(src);
                if (text !== undefined) texts.push([i, text]);
            }
        }
        return { times, values, present, texts, length, hasMissing, truncated: truncated || skip > 0 };
    }
}

// Fast-path columnar decoder for uniform-layout numeric chunks fully inside the query range.
function decodeUniformChunk(cached, fastTargets) {
    const count = cached.count;
    if (!count) return true;
    const tCount = fastTargets.length;
    const { buffer, dv, offsets, tMin, tMax } = cached;
    let combinedMask = 0;
    for (let k = 0; k < tCount; k++) {
        const { kindMask, sink } = fastTargets[k];
        if (
            !kindMask ||
            (kindMask & ~0x0e) !== 0 ||
            sink.disorder ||
            sink.wrapped ||
            sink.total + count > sink.maxPoints ||
            tMin < sink.min ||
            tMax > sink.max ||
            tMax >= sink.memStart
        )
            return false;
        combinedMask |= kindMask;
    }
    for (let k = 0; k < tCount; k++) {
        const sink = fastTargets[k].sink;
        sink.reserve(count);
        if (sink.present) sink.present.fill(1, sink.total, sink.total + count);
    }
    if (tCount === 1) {
        const { relative, kindMask, sink } = fastTargets[0];
        const valOff = relative + 3;
        const times = sink.times,
            values = sink.values;
        let w = sink.total;
        const fillEnd = w + count;
        if (kindMask === 4) {
            for (let row = 0; row < count; row++, w++) {
                const at = offsets[row];
                times[w] = dv.getFloat64(at + 11, true);
                const v = dv.getFloat32(at + valOff, true);
                if (Number.isFinite(v)) values[w] = v === 0 ? 0 : v;
                else sink.markMissingAt(w, fillEnd);
            }
        } else if (kindMask === 2) {
            for (let row = 0; row < count; row++, w++) {
                const at = offsets[row];
                times[w] = dv.getFloat64(at + 11, true);
                values[w] = dv.getInt32(at + valOff, true);
            }
        } else if ((kindMask & ~0x06) === 0) {
            const kindOff = relative + 2;
            for (let row = 0; row < count; row++, w++) {
                const at = offsets[row];
                times[w] = dv.getFloat64(at + 11, true);
                const v =
                    buffer[at + kindOff] === 2 ? dv.getFloat32(at + valOff, true) : dv.getInt32(at + valOff, true);
                if (Number.isFinite(v)) values[w] = v === 0 ? 0 : v;
                else sink.markMissingAt(w, fillEnd);
            }
        } else {
            const kindOff = relative + 2;
            for (let row = 0; row < count; row++, w++) {
                const at = offsets[row];
                times[w] = dv.getFloat64(at + 11, true);
                const kd = buffer[at + kindOff];
                const pos = at + valOff;
                const v =
                    kd === 2 ? dv.getFloat32(pos, true) : kd === 1 ? dv.getInt32(pos, true) : dv.getFloat64(pos, true);
                if (Number.isFinite(v)) values[w] = v === 0 ? 0 : v;
                else sink.markMissingAt(w, fillEnd);
            }
        }
        sink.total = w;
        return true;
    }
    const rels = new Int32Array(tCount);
    const bases = new Uint32Array(tCount);
    const valCols = new Array(tCount);
    const sinks = new Array(tCount);
    for (let k = 0; k < tCount; k++) {
        const target = fastTargets[k];
        rels[k] = target.relative + 3;
        bases[k] = target.sink.total;
        valCols[k] = target.sink.values;
        sinks[k] = target.sink;
    }
    const tCol0 = sinks[0].times;
    const base0 = bases[0];
    if (combinedMask === 4) {
        for (let row = 0; row < count; row++) {
            const at = offsets[row];
            tCol0[base0 + row] = dv.getFloat64(at + 11, true);
            for (let k = 0; k < tCount; k++) {
                const v = dv.getFloat32(at + rels[k], true);
                if (Number.isFinite(v)) valCols[k][bases[k] + row] = v === 0 ? 0 : v;
                else sinks[k].markMissingAt(bases[k] + row, bases[k] + count);
            }
        }
    } else if (combinedMask === 2) {
        for (let row = 0; row < count; row++) {
            const at = offsets[row];
            tCol0[base0 + row] = dv.getFloat64(at + 11, true);
            for (let k = 0; k < tCount; k++) valCols[k][bases[k] + row] = dv.getInt32(at + rels[k], true);
        }
    } else if ((combinedMask & ~0x06) === 0) {
        for (let row = 0; row < count; row++) {
            const at = offsets[row];
            tCol0[base0 + row] = dv.getFloat64(at + 11, true);
            for (let k = 0; k < tCount; k++) {
                const pos = at + rels[k];
                const v = buffer[pos - 1] === 2 ? dv.getFloat32(pos, true) : dv.getInt32(pos, true);
                if (Number.isFinite(v)) valCols[k][bases[k] + row] = v === 0 ? 0 : v;
                else sinks[k].markMissingAt(bases[k] + row, bases[k] + count);
            }
        }
    } else {
        for (let row = 0; row < count; row++) {
            const at = offsets[row];
            tCol0[base0 + row] = dv.getFloat64(at + 11, true);
            for (let k = 0; k < tCount; k++) {
                const pos = at + rels[k];
                const kd = buffer[pos - 1];
                const v =
                    kd === 2 ? dv.getFloat32(pos, true) : kd === 1 ? dv.getInt32(pos, true) : dv.getFloat64(pos, true);
                if (kd === 1 || Number.isFinite(v)) valCols[k][bases[k] + row] = v === 0 ? 0 : v;
                else sinks[k].markMissingAt(bases[k] + row, bases[k] + count);
            }
        }
    }
    const srcTimes = tCol0.subarray(base0, base0 + count);
    sinks[0].total = base0 + count;
    for (let k = 1; k < tCount; k++) {
        sinks[k].times.set(srcTimes, bases[k]);
        sinks[k].total = bases[k] + count;
    }
    return true;
}

module.exports = { emitRawField, RawColumnSink, decodeUniformChunk };
