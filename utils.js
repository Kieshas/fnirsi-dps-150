export async function sleep(n) {
	return new Promise((resolve) => {
		setTimeout(resolve, n);
	});
}

/**
 * Wraps a pure function so it runs inside a throwaway Web Worker with a hard
 * timeout — used to evaluate user program code without being able to hang or
 * touch the page. The worker and its blob URL are always cleaned up.
 */
export function functionWithTimeout(fn, timeout) {
	const workerCode = `
		self.onmessage = (event) => {
		 postMessage( (${fn.toString()}).apply(null, event.data) );
		};
	`;

	return async function (...args) {
		return await new Promise((resolve, reject) => {
			const blobUrl = URL.createObjectURL(new Blob([workerCode], { type: "application/javascript" }));
			const worker = new Worker(blobUrl, {
				type: 'module',
				name: 'evaluator',
			});

			const cleanup = () => {
				clearTimeout(timer);
				worker.terminate();
				URL.revokeObjectURL(blobUrl);
			};

			const timer = setTimeout(() => {
				cleanup();
				reject(new Error('timeout'));
			}, timeout);

			worker.addEventListener('message', (event) => {
				cleanup();
				resolve(event.data);
			});

			worker.addEventListener('error', (event) => {
				console.log('error', event);
				cleanup();
				reject(event);
			});

			worker.postMessage(args);
		});
	};
}

/** Fixed-width volt/ampere readout: 3 decimals below 10, 2 above (5 chars). */
export function fmtVA(n) {
	n = Number.isFinite(n) ? n : 0;
	return n < 10 ? n.toFixed(3) : n.toFixed(2);
}

/** Fixed-width watt readout: 3 decimals below 100, 2 above. */
export function fmtW(n) {
	n = Number.isFinite(n) ? n : 0;
	return n < 100 ? n.toFixed(3) : n.toFixed(2);
}

/** "YYYY-MM-DD HH:MM:SS" in local time. */
export function fmtDateTime(date) {
	const p = (x, w = 2) => String(x).padStart(w, "0");
	return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ` +
		`${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

/** "HH:MM:SS" in local time from an epoch-ms timestamp. */
export function fmtClock(ms) {
	const d = new Date(ms);
	const p = (x) => String(x).padStart(2, "0");
	return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Trigger a client-side download of a Blob. */
export function downloadBlob(blob, filename) {
	const a = document.createElement("a");
	a.href = URL.createObjectURL(blob);
	a.download = filename;
	a.click();
	URL.revokeObjectURL(a.href);
}

/** Filename-safe local timestamp: "2026-07-15_10-30-59". */
export function timestampSlug(date = new Date()) {
	return fmtDateTime(date).replace(" ", "_").replaceAll(":", "-");
}

/** Clamp n into [min, max]. */
export function clamp(n, min, max) {
	return Math.min(max, Math.max(min, n));
}
