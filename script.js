import { sprintf } from 'https://cdn.jsdelivr.net/npm/sprintf-js@1.1.3/+esm';
import * as Comlink from "https://cdn.jsdelivr.net/npm/comlink@4.4.2/dist/esm/comlink.min.mjs";

import { sleep, functionWithTimeout } from "./utils.js";
import {
	VOLTAGE_SET, CURRENT_SET, GROUP1_VOLTAGE_SET, GROUP1_CURRENT_SET,
	GROUP2_VOLTAGE_SET, GROUP2_CURRENT_SET, GROUP3_VOLTAGE_SET, GROUP3_CURRENT_SET,
	GROUP4_VOLTAGE_SET, GROUP4_CURRENT_SET, GROUP5_VOLTAGE_SET, GROUP5_CURRENT_SET,
	GROUP6_VOLTAGE_SET, GROUP6_CURRENT_SET, BRIGHTNESS, VOLUME, OVP, OCP, OTP, LVP, OPP,
} from "./dps-150.js";

function makeBackend() {
	const Backend = Comlink.wrap(new Worker("worker.js", { type: "module" }));
	return new Backend();
}

Vue.createApp({
	data() {
		return {
			port: null,
			connecting: false,
			connectError: '',
			showOverlay: true,

			device: {
				inputVoltage: 0, setVoltage: 0, setCurrent: 0, outputVoltage: 0,
				outputCurrent: 0, outputPower: 0, temperature: 0,
				group1setVoltage: 0, group1setCurrent: 0, group2setVoltage: 0, group2setCurrent: 0,
				group3setVoltage: 0, group3setCurrent: 0, group4setVoltage: 0, group4setCurrent: 0,
				group5setVoltage: 0, group5setCurrent: 0, group6setVoltage: 0, group6setCurrent: 0,
				overVoltageProtection: 0, overCurrentProtection: 0, overPowerProtection: 0,
				overTemperatureProtection: 0, lowVoltageProtection: 0, brightness: 0, volume: 0,
				meteringClosed: false, outputCapacity: 0, outputEnergy: 0, outputClosed: false,
				protectionState: "", mode: "CV", upperLimitVoltage: 0, upperLimitCurrent: 0,
				modelName: "", firmwareVersion: "", hardwareVersion: "",
			},

			history: [],
			tableHistory: [],

			groupsInput: Object.fromEntries([1, 2, 3, 4, 5, 6].map(i => [i, { setVoltage: null, setCurrent: null }])),

			graphOptions: { voltage: true, current: true, power: true, duration: 30 },

			showNumberInput: false,
			numberInput: { result: null, title: '', description: '', unit: '', units: [], input: '', prev: '' },
			_numberInputResolve: null,

			tab: 'memory',
			showExamples: false,

			program: '',
			programRunning: false,
			programRemaining: 0,
			programExamples: [
				{
					name: "Sweep Voltage",
					code: "const START = 1;\nconst END = 10;\nconst STEP = 0.1;\nV(START)\nON()\nSLEEP(1000)\nwhile (V() + STEP < END) {\n  V(V() + STEP)\n  SLEEP(100)\n}\nSLEEP(1000)\nOFF()"
				},
				{
					name: "Sweep Current",
					code: "const START = 0.1;\nconst END = 1;\nconst STEP = 0.01;\nI(START)\nON()\nSLEEP(1000)\nwhile (I() + STEP < END) {\n  I(I() + STEP)\n  SLEEP(100)\n}\nSLEEP(1000)\nOFF()"
				},
				{
					name: "Sine Wave",
					code: "const CENTER = 10;\nconst RIPPLE = 2;\nV(CENTER)\nON()\nSLEEP(1000)\ntimes(1000, (i) => {\n  V(Math.sin(i / 20) * RIPPLE + CENTER)\n  SLEEP(50)\n})\nOFF()"
				},
				{
					name: "Battery Charge Sim",
					code: "// Simulate CC-CV charging\nconst CV = 4.2;\nconst CC = 1.0;\nconst CUTOFF = 0.05;\nV(CV)\nI(CC)\nON()\nSLEEP(1000)\n// Run until current drops to cutoff\ntimes(3600, () => {\n  SLEEP(1000)\n})\nOFF()"
				},
			],

			notif: { show: false, msg: '', type: 'ok' },

			lastGraphUpdate: 0,
		};
	},

	computed: {
		groups() {
			return [1, 2, 3, 4, 5, 6].map(i => ({
				n: i,
				setVoltage: this.device[`group${i}setVoltage`],
				setCurrent: this.device[`group${i}setCurrent`],
			}));
		},
		tempClass() {
			if (this.device.temperature > 60) return 'err';
			if (this.device.temperature > 45) return 'warn';
			return '';
		},
		inputClass() {
			if (this.device.protectionState === 'LVP') return 'err';
			if (this.device.inputVoltage > 0) return 'ok';
			return '';
		},
	},

	watch: {
		graphOptions: {
			handler() { this.updateGraph(); },
			deep: true,
		},
	},

	mounted() {
		this.program = this.programExamples[0].code;
		this.updateGraph();
		this.init();

		window.addEventListener('keydown', e => {
			if (this.showNumberInput) this.numpadChar(e.key === 'Backspace' ? '⌫' : e.key === 'Enter' ? this.numberInput.units[3] || this.numberInput.units[2] || this.numberInput.units[1] || this.numberInput.units[0] || '' : e.key);
		});
	},

	methods: {
		// ─── INIT & CONNECTION ──────────────────────────────────────────────
		async init() {
			if (!navigator.serial) {
				this.connectError = 'Web Serial API not supported in this browser. Use Chrome/Edge.';
				return;
			}
			// Try auto-connecting to a previously-authorized port
			try {
				const ports = await navigator.serial.getPorts();
				if (ports.length > 0) {
					await this.startConnection(ports[0]);
				}
			} catch (e) {
				console.warn('Auto-connect failed:', e);
			}
		},

		async connect() {
			if (this.connecting) return;
			this.connectError = '';
			try {
				const port = await navigator.serial.requestPort();
				await this.startConnection(port);
			} catch (e) {
				if (e.name !== 'NotAllowedError') {
					this.connectError = e.message || String(e);
				}
			}
		},

		async startConnection(port) {
			if (this.connecting) return;
			this.connecting = true;
			this.connectError = '';

			// Always create a fresh backend instance to avoid stale worker state
			try {
				this.dps = await makeBackend();
			} catch (e) {
				this.connecting = false;
				this.connectError = 'Failed to initialize worker: ' + e;
				return;
			}

			const portInfo = port.getInfo();
			try {
				await this.dps.startSerialPort(
					{ usbVendorId: portInfo.usbVendorId, usbProductId: portInfo.usbProductId },
					Comlink.proxy((data) => this.onDeviceData(data))
				);
				this.port = Vue.markRaw(port);
				this.showOverlay = false;
				this.notify('Connected', 'ok');
			} catch (e) {
				console.error('startSerialPort error:', e);
				this.connectError = typeof e === 'string' ? e : (e.message || 'Connection failed');
				this.port = null;
				this.showOverlay = true;
				// Terminate the broken worker
				try { this.dps = null; } catch (_) {}
			} finally {
				this.connecting = false;
			}
		},

		async disconnect() {
			if (!this.port) return;
			try {
				await this.dps.stopSerialPort();
			} catch (e) {
				console.error('stopSerialPort error:', e);
			}
			this.port = null;
			this.dps = null;
			this.showOverlay = true;
			this.notify('Disconnected', 'err');
		},

		onDeviceData(data) {
			// null signals device disconnected
			if (!data) {
				this.port = null;
				this.dps = null;
				this.showOverlay = true;
				this.notify('Device disconnected', 'err');
				return;
			}

			Object.assign(this.device, data);

			if (typeof data.outputVoltage === 'number') {
				// Collapse consecutive all-zero entries to save memory
				if (
					this.history.length >= 2 &&
					data.outputVoltage === 0 && data.outputCurrent === 0 && data.outputPower === 0 &&
					this.history[0].v === 0 && this.history[0].i === 0 && this.history[0].p === 0 &&
					this.history[1].v === 0 && this.history[1].i === 0 && this.history[1].p === 0
				) {
					this.history[0].time = new Date();
				} else {
					this.history.unshift({ time: new Date(), v: data.outputVoltage, i: data.outputCurrent, p: data.outputPower });
				}
				// Cap history to 10000 but only trim every 100 entries for perf
				if (this.history.length > 10100) this.history.length = 10000;

				const now = performance.now();
				if (now - this.lastGraphUpdate > 250) {
					this.updateGraph();
					this.tableHistory = this.history.slice(0, 200);
					this.lastGraphUpdate = now;
				}
			}
		},

		// ─── OUTPUT CONTROL ─────────────────────────────────────────────────
		async toggleOutput() {
			if (this.device.outputClosed) await this.dps.disable();
			else await this.dps.enable();
		},

		async startMetering() { await this.dps.startMetering(); await this.dps.getAll(); },
		async stopMetering() { await this.dps.stopMetering(); await this.dps.getAll(); },
		async resetMetering() {
			// Stop + start resets the counters on the device
			await this.dps.stopMetering();
			await sleep(100);
			await this.dps.startMetering();
			await this.dps.getAll();
		},

		// ─── VOLTAGE / CURRENT CHANGE ────────────────────────────────────────
		async changeVoltage() {
			if (!this.port) return;
			const voltage = await this.openNumberInput({
				title: "Set Voltage",
				description: `Range: 0 – ${this.fmtV(this.device.upperLimitVoltage)}V`,
				units: ['mV', 'V'],
				input: this.device.setVoltage,
				unit: "V",
			});
			if (voltage !== null) {
				const clamped = Math.max(0, Math.min(voltage, this.device.upperLimitVoltage));
				await this.dps.setFloatValue(VOLTAGE_SET, clamped);
				await this.dps.getAll();
			}
		},

		async changeCurrent() {
			if (!this.port) return;
			const current = await this.openNumberInput({
				title: "Set Current",
				description: `Range: 0 – ${this.fmtA(this.device.upperLimitCurrent)}A`,
				units: ['mA', 'A'],
				input: this.device.setCurrent,
				unit: "A",
			});
			if (current !== null) {
				const clamped = Math.max(0, Math.min(current, this.device.upperLimitCurrent));
				await this.dps.setFloatValue(CURRENT_SET, clamped);
				await this.dps.getAll();
			}
		},

		// ─── PROTECTIONS ────────────────────────────────────────────────────
		async changeOVP() {
			const v = await this.openNumberInput({ title: "Over Voltage Protection", units: ['mV', 'V'], input: this.device.overVoltageProtection, unit: "V" });
			if (v !== null) { await this.dps.setFloatValue(OVP, v); await this.dps.getAll(); }
		},
		async changeOCP() {
			const v = await this.openNumberInput({ title: "Over Current Protection", units: ['mA', 'A'], input: this.device.overCurrentProtection, unit: "A" });
			if (v !== null) { await this.dps.setFloatValue(OCP, v); await this.dps.getAll(); }
		},
		async changeOPP() {
			const v = await this.openNumberInput({ title: "Over Power Protection", units: ['mW', 'W'], input: this.device.overPowerProtection, unit: "W" });
			if (v !== null) { await this.dps.setFloatValue(OPP, v); await this.dps.getAll(); }
		},
		async changeOTP() {
			const v = await this.openNumberInput({ title: "Over Temperature Protection", units: ['', '°C'], input: this.device.overTemperatureProtection, unit: "°C" });
			if (v !== null) { await this.dps.setFloatValue(OTP, v); await this.dps.getAll(); }
		},
		async changeLVP() {
			const v = await this.openNumberInput({ title: "Low Voltage Protection", units: ['mV', 'V'], input: this.device.lowVoltageProtection, unit: "V" });
			if (v !== null) { await this.dps.setFloatValue(LVP, v); await this.dps.getAll(); }
		},

		// ─── MEMORY GROUPS ───────────────────────────────────────────────────
		async setGroup(group) {
			if (!this.port) return;
			const setVoltage = this.groupsInput[group.n].setVoltage ?? group.setVoltage;
			const setCurrent = this.groupsInput[group.n].setCurrent ?? group.setCurrent;
			const cmdVoltage = GROUP1_VOLTAGE_SET + (group.n - 1) * 2;
			const cmdCurrent = GROUP1_CURRENT_SET + (group.n - 1) * 2;

			await this.dps.setFloatValue(VOLTAGE_SET, setVoltage);
			await this.dps.setFloatValue(CURRENT_SET, setCurrent);
			await this.dps.setFloatValue(cmdVoltage, setVoltage);
			await this.dps.setFloatValue(cmdCurrent, setCurrent);
			await this.dps.getAll();

			this.groupsInput[group.n].setVoltage = null;
			this.groupsInput[group.n].setCurrent = null;
			this.notify(`M${group.n} applied: ${this.fmtV(setVoltage)}V ${this.fmtA(setCurrent)}A`, 'ok');
		},

		async editGroupVoltage(group) {
			const v = await this.openNumberInput({ title: `M${group.n} Voltage`, units: ['mV', 'V'], input: group.setVoltage, unit: "V" });
			if (v !== null) this.groupsInput[group.n].setVoltage = v;
		},

		async editGroupCurrent(group) {
			const v = await this.openNumberInput({ title: `M${group.n} Current`, units: ['mA', 'A'], input: group.setCurrent, unit: "A" });
			if (v !== null) this.groupsInput[group.n].setCurrent = v;
		},

		groupChanged(group, type) {
			const input = this.groupsInput[group.n];
			if ((!type || type === 'V') && input.setVoltage !== null && input.setVoltage !== group.setVoltage) return true;
			if ((!type || type === 'I') && input.setCurrent !== null && input.setCurrent !== group.setCurrent) return true;
			return false;
		},

		// ─── SETTINGS ────────────────────────────────────────────────────────
		async editBrightness() {
			const v = await this.openNumberInput({ title: "Display Brightness", description: "Range: 0–10", units: ['', 'x1'], input: this.device.brightness, unit: "/10" });
			if (v !== null) { await this.dps.setByteValue(BRIGHTNESS, Math.max(0, Math.min(10, Math.round(v)))); await this.dps.getAll(); }
		},
		async editVolume() {
			const v = await this.openNumberInput({ title: "Volume", description: "Range: 0–10", units: ['', 'x1'], input: this.device.volume, unit: "/10" });
			if (v !== null) { await this.dps.setByteValue(VOLUME, Math.max(0, Math.min(10, Math.round(v)))); await this.dps.getAll(); }
		},

		// ─── NUMBER INPUT ────────────────────────────────────────────────────
		openNumberInput(opts) {
			this.numberInput = {
				result: null,
				title: opts.title || '',
				description: opts.description || '',
				unit: opts.unit || '',
				units: (opts.units || []).filter(Boolean),  // remove empty strings
				input: '',
				prev: typeof opts.input === 'number' ? opts.input.toFixed(3) : (opts.input || '0'),
			};
			this.showNumberInput = true;
			return new Promise(resolve => { this._numberInputResolve = resolve; });
		},

		cancelNumberInput() {
			this.showNumberInput = false;
			if (this._numberInputResolve) { this._numberInputResolve(null); this._numberInputResolve = null; }
		},

		numpadChar(char) {
			const ni = this.numberInput;

			// Check if char matches one of our unit buttons
			const unitMultipliers = {
				'mV': 1e-3, 'V': 1, 'mA': 1e-3, 'A': 1,
				'mW': 1e-3, 'W': 1, '°C': 1, '℃': 1,
				'x1': 1, 'k': 1e3, 'm': 1e-3,
			};

			if (ni.units.includes(char) && unitMultipliers[char] !== undefined) {
				const baseStr = ni.input || ni.prev || '0';
				const val = parseFloat(baseStr) * unitMultipliers[char];
				if (this._numberInputResolve) { this._numberInputResolve(isNaN(val) ? null : val); this._numberInputResolve = null; }
				this.showNumberInput = false;
				return;
			}

			if (/^[0-9]$/.test(char)) {
				ni.input += char;
			} else if (char === '.' && !ni.input.includes('.')) {
				ni.input += char;
			} else if (char === '⌫' || char === 'Backspace') {
				if (ni.input.length > 0) ni.input = ni.input.slice(0, -1);
				else this.cancelNumberInput();
			} else if (char === 'Escape') {
				this.cancelNumberInput();
			} else if (char === 'Enter') {
				// Enter with no unit selection = treat as the last unit (most natural)
				const lastUnit = ni.units[ni.units.length - 1];
				if (lastUnit) this.numpadChar(lastUnit);
			}
		},

		formatNumberForInput(n) {
			if (n === '' || n === undefined || n === null) return '0.000';
			const s = typeof n === 'number' ? n.toFixed(3) : String(n);
			return s;
		},

		// ─── FORMAT HELPERS ──────────────────────────────────────────────────
		fmtV(n) { return sprintf(n < 10 ? "%05.3f" : "%05.2f", n || 0); },
		fmtA(n) { return sprintf(n < 10 ? "%05.3f" : "%05.2f", n || 0); },
		fmtW(n) { return sprintf(n < 100 ? "%06.3f" : "%06.2f", n || 0); },
		fmtN(n) { return sprintf("%.3f", n || 0); },

		formatDateTime(date) {
			return date.toISOString().replace('T', ' ').substring(0, 19);
		},

		// ─── GRAPH ───────────────────────────────────────────────────────────
		updateGraph() {
			const el = this.$refs.graphEl;
			if (!el) return;

			const duration = this.graphOptions.duration * 1000;
			const now = new Date();
			const cutoff = new Date(now - duration);

			// Filter history to window
			const windowData = this.history.filter(h => h.time >= cutoff);

			const mkTrace = (key, name, color, yaxis) => ({
				mode: 'lines',
				x: windowData.map(h => h.time),
				y: windowData.map(h => h[key]),
				name, yaxis,
				line: { width: 2, color, shape: 'linear' },
				hovertemplate: `%{y:.3f}`,
			});

			const data = [];
			if (this.graphOptions.voltage) data.push(mkTrace('v', 'V', '#00d4ff', 'y'));
			if (this.graphOptions.current) data.push(mkTrace('i', 'A', '#ff9100', 'y2'));
			if (this.graphOptions.power)   data.push(mkTrace('p', 'W', '#00e676', 'y3'));

			const layout = {
				title: { text: '' },
				showlegend: false,
				margin: { t: 10, b: 40, l: 0, r: 0 },
				plot_bgcolor: 'rgba(0,0,0,0)',
				paper_bgcolor: 'rgba(0,0,0,0)',
				font: { family: "'Space Mono', monospace", size: 10, color: '#7878a0' },
				xaxis: {
					domain: [0.1, 0.9],
					type: 'date',
					range: [cutoff, now],
					tickformat: '%H:%M:%S',
					gridcolor: 'rgba(255,255,255,0.05)',
					linecolor: 'rgba(255,255,255,0.08)',
					tickcolor: 'rgba(255,255,255,0.08)',
					tickfont: { color: '#7878a0', size: 9 },
				},
				yaxis: {
					title: { text: 'V', font: { color: '#00d4ff', size: 10 } },
					tickfont: { color: '#00d4ff', size: 9 },
					minallowed: 0, rangemode: 'tozero', autorange: 'max',
					gridcolor: 'rgba(0,212,255,0.08)',
					linecolor: 'rgba(0,212,255,0.15)',
					visible: this.graphOptions.voltage,
				},
				yaxis2: {
					title: { text: 'A', font: { color: '#ff9100', size: 10 } },
					tickfont: { color: '#ff9100', size: 9 },
					anchor: 'free', overlaying: 'y', side: 'left', position: 0.04,
					minallowed: 0, rangemode: 'tozero', autorange: 'max', showgrid: false,
					visible: this.graphOptions.current,
				},
				yaxis3: {
					title: { text: 'W', font: { color: '#00e676', size: 10 } },
					tickfont: { color: '#00e676', size: 9 },
					anchor: 'x', overlaying: 'y', side: 'right',
					minallowed: 0, rangemode: 'tozero', autorange: 'max', showgrid: false,
					visible: this.graphOptions.power,
				},
			};

			Plotly.react(el, data, layout, { displayModeBar: false, responsive: true });
		},

		// ─── PROGRAM ─────────────────────────────────────────────────────────
		async evaluateDSL(text) {
			const dslFunction = await functionWithTimeout((tempV, tempI, text) => {
				const queue = [];
				const scope = {
					V: (v) => { if (v !== undefined) { tempV = v; queue.push({ type: 'V', args: [v] }); } else return tempV; },
					I: (i) => { if (i !== undefined) { tempI = i; queue.push({ type: 'I', args: [i] }); } else return tempI; },
					ON: () => queue.push({ type: 'ON' }),
					OFF: () => queue.push({ type: 'OFF' }),
					SLEEP: (n) => queue.push({ type: 'SLEEP', args: [n] }),
					times: (n, f) => { for (let i = 0; i < n; i++) f(i); },
				};
				const keys = Object.keys(scope);
				const vals = keys.map(k => scope[k]);
				Function.apply(null, keys.concat(text)).apply(null, vals);
				return queue;
			}, 1000);

			let queue;
			try {
				queue = await dslFunction(this.device.setVoltage, this.device.setCurrent, text);
			} catch (e) {
				this.notify('Program error: ' + (e.message || e), 'err');
				return;
			}

			this.programRunning = true;
			this.programRemaining = queue.length;

			try {
				await this.dps.executeCommands(queue, Comlink.proxy(n => { this.programRemaining = n; }));
			} finally {
				this.programRunning = false;
				this.notify('Program complete', 'ok');
			}
		},

		runProgram() { this.evaluateDSL(this.program); },
		abortProgram() { this.dps.abortExecuteCommands(); },

		// ─── HISTORY ─────────────────────────────────────────────────────────
		resetHistory() { this.history = []; this.tableHistory = []; this.updateGraph(); },

		downloadHistory() {
			const rows = [['Time', 'Voltage', 'Current', 'Power'].join(',')];
			for (const h of this.history) {
				rows.push([h.time.toISOString(), h.v.toFixed(4), h.i.toFixed(4), h.p.toFixed(4)].join(','));
			}
			const blob = new Blob([rows.join('\n')], { type: 'text/csv' });
			const a = document.createElement('a');
			a.href = URL.createObjectURL(blob);
			a.download = `dps150_${new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)}.csv`;
			a.click();
			URL.revokeObjectURL(a.href);
		},

		// ─── NOTIFICATIONS ───────────────────────────────────────────────────
		notify(msg, type = 'ok') {
			this.notif = { show: true, msg, type };
			clearTimeout(this._notifTimer);
			this._notifTimer = setTimeout(() => { this.notif.show = false; }, 3000);
		},
	},
}).mount("#app");
