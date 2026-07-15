/**
 * Fixed-capacity ring buffer for telemetry samples (time, voltage, current,
 * power), backed by preallocated typed arrays: recording a sample allocates
 * nothing, so hours of logging produce zero GC pressure. When full, the
 * oldest samples are overwritten.
 */
export class SampleBuffer {
	/** @param {number} capacity number of samples to retain */
	constructor(capacity = 1 << 19 /* 524288, ~10 MB, >7 h at 20 Hz */) {
		this.capacity = capacity;
		this._t = new Float64Array(capacity); // epoch ms
		this._v = new Float32Array(capacity);
		this._i = new Float32Array(capacity);
		this._p = new Float32Array(capacity);
		this._head = 0; // next write position
		this.count = 0;
	}

	get length() { return this.count; }

	clear() {
		this._head = 0;
		this.count = 0;
	}

	push(t, v, i, p) {
		const h = this._head;
		this._t[h] = t;
		this._v[h] = v;
		this._i[h] = i;
		this._p[h] = p;
		this._head = (h + 1) % this.capacity;
		if (this.count < this.capacity) this.count++;
	}

	/** Physical index of logical index k (0 = oldest sample). */
	_idx(k) {
		return (this._head - this.count + k + this.capacity) % this.capacity;
	}

	timeAt(k) { return this._t[this._idx(k)]; }
	vAt(k) { return this._v[this._idx(k)]; }
	iAt(k) { return this._i[this._idx(k)]; }
	pAt(k) { return this._p[this._idx(k)]; }

	/** Most recent sample as an object, or null when empty. */
	last() {
		if (this.count === 0) return null;
		const k = this.count - 1;
		return { t: this.timeAt(k), v: this.vAt(k), i: this.iAt(k), p: this.pAt(k) };
	}

	/**
	 * First logical index with time >= t (binary search; samples are pushed
	 * in chronological order). Returns count when all samples are older.
	 */
	indexOfTime(t) {
		let lo = 0, hi = this.count;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (this.timeAt(mid) < t) lo = mid + 1;
			else hi = mid;
		}
		return lo;
	}

	/**
	 * min/avg/max of a channel over logical index range [from, to).
	 * @param {"v"|"i"|"p"} channel
	 */
	stats(channel, from, to) {
		from = Math.max(0, from);
		to = Math.min(this.count, to);
		if (to <= from) return null;
		const arr = channel === "v" ? this._v : channel === "i" ? this._i : this._p;
		let min = Infinity, max = -Infinity, sum = 0;
		for (let k = from; k < to; k++) {
			const x = arr[this._idx(k)];
			if (x < min) min = x;
			if (x > max) max = x;
			sum += x;
		}
		return { min, max, avg: sum / (to - from), n: to - from };
	}
}
