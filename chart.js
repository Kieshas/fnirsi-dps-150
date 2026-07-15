/**
 * Oscilloscope-style strip chart rendered on a 2D canvas.
 *
 * Reads directly from a SampleBuffer (no data copies), decimates to
 * min/max per pixel column when the window holds more samples than pixels,
 * and reuses all scratch arrays — a frame allocates nothing measurable.
 * Rendering is driven by requestAnimationFrame, throttled to ~30 fps, and
 * skipped entirely when the tab is hidden or nothing changed.
 */

import { fmtVA, fmtW, fmtClock } from "./utils.js";

const CHANNELS = [
	{ key: "v", label: "V", color: "#00d4ff", fmt: fmtVA },
	{ key: "i", label: "A", color: "#ff9100", fmt: fmtVA },
	{ key: "p", label: "W", color: "#00e676", fmt: fmtW },
];

const COLORS = {
	text: "#7878a0",
	textDim: "#44445a",
	grid: "rgba(255,255,255,0.05)",
	axis: "rgba(255,255,255,0.10)",
	cursor: "rgba(255,255,255,0.35)",
	tooltipBg: "rgba(17,17,24,0.92)",
	tooltipBorder: "rgba(255,255,255,0.15)",
};

const FONT = "11px ui-monospace, 'Cascadia Mono', Consolas, monospace";
const DIVISIONS = 5;
const MIN_FRAME_MS = 33;
const TIME_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];

function niceCeil(x) {
	if (!(x > 0)) return 1;
	const exp = Math.pow(10, Math.floor(Math.log10(x)));
	const f = x / exp;
	const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
	return nice * exp;
}

export class ScopeChart {
	/**
	 * @param {HTMLCanvasElement} canvas
	 * @param {import("./ring-buffer.js").SampleBuffer} buffer
	 */
	constructor(canvas, buffer) {
		this.canvas = canvas;
		this.ctx = canvas.getContext("2d");
		this.buffer = buffer;

		this.duration = 30; // seconds
		this.show = { v: true, i: true, p: true };
		this.paused = false;
		this._pausedAt = 0;

		this._cssW = 0;
		this._cssH = 0;
		this._dpr = 1;
		this._dirty = true;
		this._lastDraw = 0;
		this._raf = 0;
		this._destroyed = false;

		this._cursor = { x: -1, y: -1, inside: false };

		// Scratch buffers for min/max decimation, reused across frames.
		this._cols = 0;
		this._colMin = CHANNELS.map(() => new Float32Array(0));
		this._colMax = CHANNELS.map(() => new Float32Array(0));
		this._colHas = new Uint8Array(0);
		// Per-channel window stats, updated in place.
		this._stats = CHANNELS.map(() => ({ min: 0, max: 0, avg: 0, n: 0 }));
		this._scaleMax = [1, 1, 1];

		this._resizeObserver = new ResizeObserver(() => this._resize());
		this._resizeObserver.observe(canvas.parentElement);
		this._resize();

		this._onMouseMove = (e) => {
			const r = canvas.getBoundingClientRect();
			this._cursor.x = e.clientX - r.left;
			this._cursor.y = e.clientY - r.top;
			this._cursor.inside = true;
			this._dirty = true;
		};
		this._onMouseLeave = () => {
			this._cursor.inside = false;
			this._dirty = true;
		};
		canvas.addEventListener("mousemove", this._onMouseMove);
		canvas.addEventListener("mouseleave", this._onMouseLeave);

		const loop = (now) => {
			if (this._destroyed) return;
			this._raf = requestAnimationFrame(loop);
			if (document.hidden) return;
			const live = !this.paused && this.buffer.count > 0;
			if (!this._dirty && !live) return;
			if (now - this._lastDraw < MIN_FRAME_MS) return;
			this._lastDraw = now;
			this._dirty = false;
			this._draw();
		};
		this._raf = requestAnimationFrame(loop);
	}

	destroy() {
		this._destroyed = true;
		cancelAnimationFrame(this._raf);
		this._resizeObserver.disconnect();
		this.canvas.removeEventListener("mousemove", this._onMouseMove);
		this.canvas.removeEventListener("mouseleave", this._onMouseLeave);
	}

	invalidate() { this._dirty = true; }

	setPaused(paused) {
		this.paused = paused;
		if (paused) this._pausedAt = Date.now();
		this._dirty = true;
	}

	/** @returns {Promise<Blob>} current rendering as PNG */
	exportPNG() {
		return new Promise((resolve, reject) => {
			this._draw();
			this.canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("toBlob failed")), "image/png");
		});
	}

	_resize() {
		const parent = this.canvas.parentElement;
		if (!parent) return;
		const w = parent.clientWidth;
		const h = parent.clientHeight;
		if (w === 0 || h === 0) return;
		this._dpr = window.devicePixelRatio || 1;
		this._cssW = w;
		this._cssH = h;
		this.canvas.width = Math.round(w * this._dpr);
		this.canvas.height = Math.round(h * this._dpr);
		this.canvas.style.width = w + "px";
		this.canvas.style.height = h + "px";
		this._dirty = true;
	}

	_plotRect() {
		const headerH = 26;
		const axisW = 46;
		let left = 10, right = 10;
		if (this.show.v) left += axisW;
		if (this.show.i) left += axisW;
		if (this.show.p) right += axisW;
		return { x: left, y: headerH, w: Math.max(10, this._cssW - left - right), h: Math.max(10, this._cssH - headerH - 26) };
	}

	_ensureCols(n) {
		if (this._cols === n) return;
		this._cols = n;
		for (let c = 0; c < 3; c++) {
			this._colMin[c] = new Float32Array(n);
			this._colMax[c] = new Float32Array(n);
		}
		this._colHas = new Uint8Array(n);
	}

	_draw() {
		const ctx = this.ctx;
		const { buffer } = this;
		ctx.setTransform(this._dpr, 0, 0, this._dpr, 0, 0);
		ctx.clearRect(0, 0, this._cssW, this._cssH);
		ctx.font = FONT;

		const plot = this._plotRect();
		const tEnd = this.paused ? this._pausedAt : Date.now();
		const t0 = tEnd - this.duration * 1000;

		const from = buffer.indexOfTime(t0);
		const to = this.paused ? buffer.indexOfTime(tEnd + 1) : buffer.count;
		const count = to - from;

		// Single pass: per-column min/max + per-channel stats over the window.
		const plotW = Math.max(1, Math.round(plot.w));
		this._ensureCols(plotW);
		this._colHas.fill(0);
		const sums = [0, 0, 0];
		const mins = [Infinity, Infinity, Infinity];
		const maxs = [-Infinity, -Infinity, -Infinity];
		const tScale = plotW / (tEnd - t0);
		for (let k = from; k < to; k++) {
			const t = buffer.timeAt(k);
			let col = ((t - t0) * tScale) | 0;
			if (col < 0) col = 0;
			else if (col >= plotW) col = plotW - 1;
			const vals = [buffer.vAt(k), buffer.iAt(k), buffer.pAt(k)];
			const first = !this._colHas[col];
			this._colHas[col] = 1;
			for (let c = 0; c < 3; c++) {
				const x = vals[c];
				sums[c] += x;
				if (x < mins[c]) mins[c] = x;
				if (x > maxs[c]) maxs[c] = x;
				if (first || x < this._colMin[c][col]) this._colMin[c][col] = x;
				if (first || x > this._colMax[c][col]) this._colMax[c][col] = x;
			}
		}
		for (let c = 0; c < 3; c++) {
			const s = this._stats[c];
			s.n = count;
			s.min = count ? mins[c] : 0;
			s.max = count ? maxs[c] : 0;
			s.avg = count ? sums[c] / count : 0;
			this._scaleMax[c] = niceCeil((count ? maxs[c] : 0) * 1.05);
		}

		this._drawGrid(plot, t0, tEnd);
		this._drawAxes(plot);
		for (let c = 0; c < 3; c++) {
			if (!this.show[CHANNELS[c].key]) continue;
			this._drawTrace(c, plot, t0, tEnd, from, to, count, plotW);
		}
		this._drawHeader(plot, count);
		if (this._cursor.inside && count > 0) this._drawCursor(plot, t0, tEnd, from, to);
		if (this.paused) this._drawPausedTag(plot);
	}

	_drawGrid(plot, t0, tEnd) {
		const ctx = this.ctx;
		ctx.strokeStyle = COLORS.grid;
		ctx.lineWidth = 1;
		ctx.beginPath();
		for (let j = 0; j <= DIVISIONS; j++) {
			const y = Math.round(plot.y + plot.h - (plot.h * j) / DIVISIONS) + 0.5;
			ctx.moveTo(plot.x, y);
			ctx.lineTo(plot.x + plot.w, y);
		}

		// Time ticks: pick a step that keeps labels at least ~70 px apart.
		const durS = (tEnd - t0) / 1000;
		let step = TIME_STEPS[TIME_STEPS.length - 1];
		for (const s of TIME_STEPS) {
			if ((plot.w / (durS / s)) >= 70) { step = s; break; }
		}
		const stepMs = step * 1000;
		ctx.fillStyle = COLORS.text;
		ctx.textAlign = "center";
		ctx.textBaseline = "top";
		const firstTick = Math.ceil(t0 / stepMs) * stepMs;
		for (let t = firstTick; t <= tEnd; t += stepMs) {
			const x = Math.round(plot.x + ((t - t0) / (tEnd - t0)) * plot.w) + 0.5;
			ctx.moveTo(x, plot.y);
			ctx.lineTo(x, plot.y + plot.h);
			ctx.fillText(fmtClock(t), x, plot.y + plot.h + 6);
		}
		ctx.stroke();
	}

	_drawAxes(plot) {
		const ctx = this.ctx;
		ctx.strokeStyle = COLORS.axis;
		ctx.beginPath();
		ctx.moveTo(plot.x + 0.5, plot.y);
		ctx.lineTo(plot.x + 0.5, plot.y + plot.h);
		ctx.moveTo(plot.x + plot.w - 0.5, plot.y);
		ctx.lineTo(plot.x + plot.w - 0.5, plot.y + plot.h);
		ctx.stroke();

		ctx.textBaseline = "middle";
		let leftSlot = 0;
		for (let c = 0; c < 3; c++) {
			const ch = CHANNELS[c];
			if (!this.show[ch.key]) continue;
			const isRight = c === 2;
			const x = isRight ? plot.x + plot.w + 8 : plot.x - 8 - leftSlot * 46;
			if (!isRight) leftSlot++;
			ctx.fillStyle = ch.color;
			ctx.textAlign = isRight ? "left" : "right";
			for (let j = 0; j <= DIVISIONS; j++) {
				const val = (this._scaleMax[c] * j) / DIVISIONS;
				const y = plot.y + plot.h - (plot.h * j) / DIVISIONS;
				ctx.fillText(this._fmtTick(val), x, y);
			}
			// Axis unit label above the column
			ctx.fillText(ch.label, x, plot.y - 10);
		}
	}

	_fmtTick(v) {
		if (v === 0) return "0";
		if (v >= 100) return v.toFixed(0);
		if (v >= 10) return v.toFixed(1);
		return v.toFixed(2);
	}

	_drawTrace(c, plot, t0, tEnd, from, to, count, plotW) {
		const ctx = this.ctx;
		const ch = CHANNELS[c];
		const yMax = this._scaleMax[c];
		const yOf = (v) => plot.y + plot.h - (v / yMax) * plot.h;

		ctx.save();
		ctx.beginPath();
		ctx.rect(plot.x, plot.y, plot.w, plot.h);
		ctx.clip();
		ctx.strokeStyle = ch.color;
		ctx.lineWidth = 1.5;
		ctx.lineJoin = "round";
		ctx.beginPath();

		if (count <= plotW) {
			// Few samples: draw the actual polyline.
			const at = c === 0 ? (k) => this.buffer.vAt(k) : c === 1 ? (k) => this.buffer.iAt(k) : (k) => this.buffer.pAt(k);
			let started = false;
			const tSpan = tEnd - t0;
			for (let k = from; k < to; k++) {
				const x = plot.x + ((this.buffer.timeAt(k) - t0) / tSpan) * plot.w;
				const y = yOf(at(k));
				if (!started) { ctx.moveTo(x, y); started = true; }
				else ctx.lineTo(x, y);
			}
		} else {
			// Dense: min/max band per pixel column.
			const min = this._colMin[c], max = this._colMax[c], has = this._colHas;
			let started = false;
			for (let col = 0; col < plotW; col++) {
				if (!has[col]) continue;
				const x = plot.x + col + 0.5;
				const y1 = yOf(max[col]);
				const y2 = yOf(min[col]);
				if (!started) { ctx.moveTo(x, y1); started = true; }
				else ctx.lineTo(x, y1);
				if (y2 - y1 > 0.5) ctx.lineTo(x, y2);
			}
		}
		ctx.stroke();
		ctx.restore();
	}

	_drawHeader(plot, count) {
		const ctx = this.ctx;
		ctx.textBaseline = "middle";
		ctx.textAlign = "left";
		let x = plot.x;
		const y = 12;
		for (let c = 0; c < 3; c++) {
			const ch = CHANNELS[c];
			if (!this.show[ch.key]) continue;
			const s = this._stats[c];
			ctx.fillStyle = ch.color;
			const label = `${ch.label} ${ch.fmt(s.min)} ⌀${ch.fmt(s.avg)} ↑${ch.fmt(s.max)}`;
			ctx.fillText(label, x, y);
			x += ctx.measureText(label).width + 24;
		}
		if (count === 0) {
			ctx.fillStyle = COLORS.textDim;
			ctx.textAlign = "center";
			ctx.fillText("waiting for data…", plot.x + plot.w / 2, plot.y + plot.h / 2);
		}
	}

	_drawCursor(plot, t0, tEnd, from, to) {
		const cx = this._cursor.x;
		if (cx < plot.x || cx > plot.x + plot.w) return;
		const ctx = this.ctx;
		const t = t0 + ((cx - plot.x) / plot.w) * (tEnd - t0);

		// Nearest sample to the cursor time.
		let k = this.buffer.indexOfTime(t);
		if (k >= to) k = to - 1;
		if (k > from && k > 0 && Math.abs(this.buffer.timeAt(k - 1) - t) < Math.abs(this.buffer.timeAt(k) - t)) k--;
		if (k < from || k >= to) return;

		const st = this.buffer.timeAt(k);
		const sx = plot.x + ((st - t0) / (tEnd - t0)) * plot.w;

		ctx.strokeStyle = COLORS.cursor;
		ctx.lineWidth = 1;
		ctx.setLineDash([4, 4]);
		ctx.beginPath();
		ctx.moveTo(Math.round(sx) + 0.5, plot.y);
		ctx.lineTo(Math.round(sx) + 0.5, plot.y + plot.h);
		ctx.stroke();
		ctx.setLineDash([]);

		const vals = [this.buffer.vAt(k), this.buffer.iAt(k), this.buffer.pAt(k)];
		const lines = [fmtClock(st)];
		for (let c = 0; c < 3; c++) {
			if (!this.show[CHANNELS[c].key]) continue;
			lines.push(`${CHANNELS[c].label} ${CHANNELS[c].fmt(vals[c])}`);
			// Marker dot on the trace.
			const y = plot.y + plot.h - (vals[c] / this._scaleMax[c]) * plot.h;
			ctx.fillStyle = CHANNELS[c].color;
			ctx.beginPath();
			ctx.arc(sx, Math.max(plot.y, Math.min(plot.y + plot.h, y)), 3, 0, Math.PI * 2);
			ctx.fill();
		}

		// Tooltip box, flipped to the left near the right edge.
		const boxW = 86, lineH = 15, boxH = lines.length * lineH + 10;
		let bx = sx + 10;
		if (bx + boxW > plot.x + plot.w) bx = sx - 10 - boxW;
		let by = Math.max(plot.y + 4, Math.min(this._cursor.y - boxH / 2, plot.y + plot.h - boxH - 4));
		ctx.fillStyle = COLORS.tooltipBg;
		ctx.strokeStyle = COLORS.tooltipBorder;
		ctx.beginPath();
		ctx.roundRect(bx, by, boxW, boxH, 5);
		ctx.fill();
		ctx.stroke();
		ctx.textAlign = "left";
		let ly = by + 12;
		let li = 0;
		ctx.fillStyle = COLORS.text;
		ctx.fillText(lines[0], bx + 8, ly);
		ly += lineH;
		for (let c = 0; c < 3; c++) {
			if (!this.show[CHANNELS[c].key]) continue;
			li++;
			ctx.fillStyle = CHANNELS[c].color;
			ctx.fillText(lines[li], bx + 8, ly);
			ly += lineH;
		}
	}

	_drawPausedTag(plot) {
		const ctx = this.ctx;
		ctx.fillStyle = "rgba(255,145,0,0.15)";
		ctx.strokeStyle = "#ff9100";
		const w = 62, h = 20;
		const x = plot.x + plot.w - w - 8, y = plot.y + 8;
		ctx.beginPath();
		ctx.roundRect(x, y, w, h, 4);
		ctx.fill();
		ctx.stroke();
		ctx.fillStyle = "#ff9100";
		ctx.textAlign = "center";
		ctx.textBaseline = "middle";
		ctx.fillText("PAUSED", x + w / 2, y + h / 2 + 1);
	}
}
