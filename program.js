/**
 * User program ("DSL") support.
 *
 * Programs are plain JavaScript evaluated inside a sandboxed, throwaway Web
 * Worker with a hard timeout — the code cannot touch the page or hang the
 * app. Evaluation produces a flat command queue which the ProgramRunner then
 * executes against the device, with abort support.
 *
 * Available in programs:
 *   V(v)      set voltage      V()  read last set voltage
 *   I(i)      set current      I()  read last set current
 *   ON()      enable output    OFF() disable output
 *   SLEEP(ms) wait             times(n, fn) loop helper
 */

import { functionWithTimeout } from "./utils.js";
import { VOLTAGE_SET, CURRENT_SET } from "./dps-150.js";

const MAX_QUEUE = 100000;

/**
 * Compile program source into a command queue.
 * @returns {Promise<Array<{type: string, args?: number[]}>>}
 * @throws on syntax errors, runtime errors, evaluation timeout, or too many commands
 */
export async function compileProgram(source, { setVoltage = 0, setCurrent = 0, timeoutMs = 2000 } = {}) {
	const evaluate = functionWithTimeout((tempV, tempI, text, maxQueue) => {
		const queue = [];
		const push = (cmd) => {
			if (queue.length >= maxQueue) throw new Error("program produces too many commands (max " + maxQueue + ")");
			queue.push(cmd);
		};
		const scope = {
			V: (v) => { if (v !== undefined) { tempV = v; push({ type: "V", args: [v] }); } else return tempV; },
			I: (i) => { if (i !== undefined) { tempI = i; push({ type: "I", args: [i] }); } else return tempI; },
			ON: () => push({ type: "ON" }),
			OFF: () => push({ type: "OFF" }),
			SLEEP: (n) => push({ type: "SLEEP", args: [n] }),
			times: (n, f) => { for (let i = 0; i < n; i++) f(i); },
		};
		const keys = Object.keys(scope);
		const vals = keys.map((k) => scope[k]);
		Function.apply(null, keys.concat(text)).apply(null, vals);
		return queue;
	}, timeoutMs);

	const queue = await evaluate(setVoltage, setCurrent, source, MAX_QUEUE);
	if (!Array.isArray(queue)) throw new Error("program evaluation failed");
	return queue;
}

/** Executes a compiled command queue against a DPS150, abortable at any step. */
export class ProgramRunner {
	constructor(dps) {
		this.dps = dps;
		this._abort = null;
	}

	get running() { return this._abort !== null; }

	/**
	 * @param {Array} queue compiled commands
	 * @param {(remaining: number) => void} [onProgress]
	 * @returns {Promise<boolean>} true if completed, false if aborted
	 */
	async run(queue, onProgress) {
		if (this._abort) throw new Error("a program is already running");
		const ac = new AbortController();
		this._abort = ac;
		const { signal } = ac;
		try {
			for (let n = 0; n < queue.length; n++) {
				if (signal.aborted) break;
				onProgress?.(queue.length - n);
				const cmd = queue[n];
				switch (cmd.type) {
					case "V": await this.dps.setFloatValue(VOLTAGE_SET, cmd.args[0]); break;
					case "I": await this.dps.setFloatValue(CURRENT_SET, cmd.args[0]); break;
					case "ON": await this.dps.enable(); break;
					case "OFF": await this.dps.disable(); break;
					case "SLEEP": await abortableSleep(cmd.args[0], signal); break;
				}
			}
			onProgress?.(0);
			if (signal.aborted) {
				// Safety: an aborted program leaves the output off.
				try { await this.dps.disable(); } catch { /* device may be gone */ }
				return false;
			}
			return true;
		} finally {
			this._abort = null;
			try { await this.dps.getAll(); } catch { /* device may be gone */ }
		}
	}

	abort() {
		this._abort?.abort();
	}
}

function abortableSleep(ms, signal) {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

export const PROGRAM_EXAMPLES = [
	{
		name: "Sweep Voltage",
		code: "const START = 1;\nconst END = 10;\nconst STEP = 0.1;\nV(START)\nON()\nSLEEP(1000)\nwhile (V() + STEP < END) {\n  V(V() + STEP)\n  SLEEP(100)\n}\nSLEEP(1000)\nOFF()",
	},
	{
		name: "Sweep Current",
		code: "const START = 0.1;\nconst END = 1;\nconst STEP = 0.01;\nI(START)\nON()\nSLEEP(1000)\nwhile (I() + STEP < END) {\n  I(I() + STEP)\n  SLEEP(100)\n}\nSLEEP(1000)\nOFF()",
	},
	{
		name: "Sine Wave",
		code: "const CENTER = 10;\nconst RIPPLE = 2;\nV(CENTER)\nON()\nSLEEP(1000)\ntimes(1000, (i) => {\n  V(Math.sin(i / 20) * RIPPLE + CENTER)\n  SLEEP(50)\n})\nOFF()",
	},
	{
		name: "Battery Charge Sim",
		code: "// Simulate CC-CV charging\nconst CV = 4.2;\nconst CC = 1.0;\nV(CV)\nI(CC)\nON()\nSLEEP(1000)\n// Run for up to an hour\ntimes(3600, () => {\n  SLEEP(1000)\n})\nOFF()",
	},
	{
		name: "Pulse Train",
		code: "const HIGH = 5;\nconst LOW = 0.5;\nconst PULSES = 20;\nV(LOW)\nON()\nSLEEP(500)\ntimes(PULSES, () => {\n  V(HIGH)\n  SLEEP(250)\n  V(LOW)\n  SLEEP(250)\n})\nOFF()",
	},
];
