/**
 * DPS-150 Control — main application.
 *
 * Zero-dependency vanilla JS. Design rules that keep it fast and leak-free:
 *  - all telemetry goes into a preallocated ring buffer (no per-sample allocation)
 *  - DOM writes are dirty-checked and batched into one rAF pass
 *  - every listener/timer is registered exactly once at boot; connection
 *    setup/teardown never adds listeners
 *  - all serial writes flow through the DPS150 TX queue, so UI actions can
 *    never collide on the writer lock (button presses always land)
 */

import { DPS150, VOLTAGE_SET, CURRENT_SET, GROUP1_VOLTAGE_SET, GROUP1_CURRENT_SET, OVP, OCP, OPP, OTP, LVP, BRIGHTNESS, VOLUME } from "./dps-150.js";
import { SampleBuffer } from "./ring-buffer.js";
import { ScopeChart } from "./chart.js";
import { compileProgram, ProgramRunner, PROGRAM_EXAMPLES } from "./program.js";
import { DemoPort } from "./demo.js";
import { fmtVA, fmtW, fmtDateTime, fmtClock, downloadBlob, timestampSlug, clamp } from "./utils.js";

const _elCache = new Map();
const $ = (id) => {
	let el = _elCache.get(id);
	if (!el) {
		el = document.getElementById(id);
		_elCache.set(id, el);
	}
	return el;
};

// ── State ─────────────────────────────────────────────────────────────────
const device = {
	inputVoltage: 0, setVoltage: 0, setCurrent: 0, outputVoltage: 0,
	outputCurrent: 0, outputPower: 0, temperature: 0,
	group1setVoltage: 0, group1setCurrent: 0, group2setVoltage: 0, group2setCurrent: 0,
	group3setVoltage: 0, group3setCurrent: 0, group4setVoltage: 0, group4setCurrent: 0,
	group5setVoltage: 0, group5setCurrent: 0, group6setVoltage: 0, group6setCurrent: 0,
	overVoltageProtection: 0, overCurrentProtection: 0, overPowerProtection: 0,
	overTemperatureProtection: 0, lowVoltageProtection: 0, brightness: 0, volume: 0,
	meteringClosed: false, outputCapacity: 0, outputEnergy: 0, outputClosed: false,
	protectionState: "", mode: "CV", upperLimitVoltage: 30, upperLimitCurrent: 5,
	modelName: "", firmwareVersion: "", hardwareVersion: "",
};

let dps = null;
let currentPort = null;
let isDemo = false;
let connecting = false;
const connected = () => dps !== null && !connecting;

const buffer = new SampleBuffer();
const groupsPending = Array.from({ length: 6 }, () => ({ v: null, i: null }));

// ── Preferences (localStorage) ────────────────────────────────────────────
const PREFS_KEY = "dps150-prefs";
const prefs = Object.assign({
	autoConnect: true,
	tab: "memory",
	chartDuration: 30,
	traces: { v: true, i: true, p: true },
	stepV: 0.1,
	stepI: 0.01,
	program: null,
}, loadPrefs());

function loadPrefs() {
	try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; }
	catch { return {}; }
}
let prefsSaveTimer = 0;
function savePrefs() {
	clearTimeout(prefsSaveTimer);
	prefsSaveTimer = setTimeout(() => {
		try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* storage full/blocked */ }
	}, 250);
}

// ── Dirty-checked DOM writes ──────────────────────────────────────────────
const lastWrites = new WeakMap();
function setText(el, text) {
	if (lastWrites.get(el) !== text) {
		lastWrites.set(el, text);
		el.textContent = text;
	}
}
function setClass(el, className) {
	if (el.className !== className) el.className = className;
}
const lastHtmlWrites = new WeakMap();
function setHTML(el, html) {
	if (lastHtmlWrites.get(el) !== html) {
		lastHtmlWrites.set(el, html);
		el.innerHTML = html;
	}
}

let renderScheduled = false;
function scheduleRender() {
	if (renderScheduled) return;
	renderScheduled = true;
	requestAnimationFrame(() => {
		renderScheduled = false;
		render();
	});
}

// ── Chart ─────────────────────────────────────────────────────────────────
const chart = new ScopeChart($("chart"), buffer);
chart.duration = prefs.chartDuration;
chart.show = { ...prefs.traces };

// ── Notifications ─────────────────────────────────────────────────────────
let notifTimer = 0;
function notify(msg, type = "ok") {
	const el = $("notif");
	el.textContent = msg;
	el.className = `notif ${type}`;
	el.hidden = false;
	clearTimeout(notifTimer);
	notifTimer = setTimeout(() => { el.hidden = true; }, 3000);
}

// ── Numpad dialog ─────────────────────────────────────────────────────────
const dialog = {
	open: false,
	input: "",
	prev: "0.000",
	units: [], // [{label, mult}]
	resolve: null,
};

function openNumberInput({ title, description = "", unit = "", units = [], initial = 0 }) {
	dialog.open = true;
	dialog.input = "";
	dialog.prev = typeof initial === "number" ? initial.toFixed(3) : String(initial ?? "0");
	dialog.units = units;
	setText($("dialogTitle"), title);
	setText($("dialogDesc"), description);
	setText($("dialogUnit"), unit);
	buildNumpad();
	updateDialogDisplay();
	$("dialogBackdrop").hidden = false;
	return new Promise((resolve) => { dialog.resolve = resolve; });
}

function closeDialog(result) {
	if (!dialog.open) return;
	dialog.open = false;
	$("dialogBackdrop").hidden = true;
	dialog.resolve?.(result);
	dialog.resolve = null;
}

function buildNumpad() {
	const pad = $("numpad");
	pad.textContent = "";
	const rows = [["7", "8", "9"], ["4", "5", "6"], ["1", "2", "3"], ["0", ".", "⌫"]];
	rows.forEach((row, r) => {
		for (const key of row) {
			const b = document.createElement("button");
			b.className = "numpad-btn" + (key === "⌫" ? " del" : "");
			b.textContent = key;
			b.addEventListener("click", () => dialogKey(key));
			pad.appendChild(b);
		}
		const unit = dialog.units[r];
		const u = document.createElement("button");
		if (unit) {
			u.className = "numpad-btn unit";
			u.textContent = unit.label;
			u.addEventListener("click", () => confirmDialog(unit.mult));
		} else {
			u.className = "numpad-btn empty";
			u.tabIndex = -1;
		}
		pad.appendChild(u);
	});
}

function updateDialogDisplay() {
	const el = $("dialogVal");
	setText(el, dialog.input || dialog.prev);
	setClass(el, "dialog-display-val" + (dialog.input ? "" : " placeholder"));
}

function confirmDialog(mult) {
	const raw = dialog.input || dialog.prev;
	const val = parseFloat(raw) * mult;
	closeDialog(Number.isFinite(val) ? val : null);
}

function dialogKey(key) {
	if (/^[0-9]$/.test(key)) {
		if (dialog.input.length < 8) dialog.input += key;
	} else if (key === ".") {
		if (!dialog.input.includes(".")) dialog.input += dialog.input ? "." : "0.";
	} else if (key === "⌫" || key === "Backspace") {
		if (dialog.input) dialog.input = dialog.input.slice(0, -1);
		else return closeDialog(null);
	} else if (key === "Escape") {
		return closeDialog(null);
	} else if (key === "Enter") {
		// Enter confirms in the base unit (mult 1), or the last unit offered.
		const base = dialog.units.find((u) => u.mult === 1) ?? dialog.units[dialog.units.length - 1];
		if (base) return confirmDialog(base.mult);
	} else if (key === "m") {
		const milli = dialog.units.find((u) => u.mult === 1e-3);
		if (milli) return confirmDialog(milli.mult);
	} else {
		return;
	}
	updateDialogDisplay();
}

const UNITS_V = [{ label: "mV", mult: 1e-3 }, { label: "V", mult: 1 }];
const UNITS_A = [{ label: "mA", mult: 1e-3 }, { label: "A", mult: 1 }];
const UNITS_W = [{ label: "mW", mult: 1e-3 }, { label: "W", mult: 1 }];
const UNITS_C = [{ label: "°C", mult: 1 }];
const UNITS_PLAIN = [{ label: "OK", mult: 1 }];

// ── Serial command helpers ────────────────────────────────────────────────
let getAllTimer = 0;
function scheduleGetAll() {
	clearTimeout(getAllTimer);
	getAllTimer = setTimeout(() => {
		dps?.getAll().catch(() => { /* disconnected mid-request */ });
	}, 300);
}

/**
 * Coalesce rapid value changes (wheel / stepper spam): at most one command in
 * flight, only the latest requested value is sent next. Keeps the TX queue
 * short so the UI always reflects the freshest intent.
 */
function coalescedSetter(send) {
	let busy = false;
	let next = null;
	return (value) => {
		next = value;
		if (busy) return;
		busy = true;
		(async () => {
			try {
				while (next !== null && dps) {
					const v = next;
					next = null;
					await send(v);
				}
			} catch (e) {
				console.error(e);
			} finally {
				busy = false;
				next = null;
				scheduleGetAll();
			}
		})();
	};
}

const sendSetVoltage = coalescedSetter((v) => dps.setFloatValue(VOLTAGE_SET, v));
const sendSetCurrent = coalescedSetter((v) => dps.setFloatValue(CURRENT_SET, v));

function stepVoltage(sign) {
	if (!connected()) return;
	const v = clamp(device.setVoltage + sign * prefs.stepV, 0, device.upperLimitVoltage);
	device.setVoltage = Math.round(v * 1000) / 1000;
	sendSetVoltage(device.setVoltage);
	scheduleRender();
}

function stepCurrent(sign) {
	if (!connected()) return;
	const v = clamp(device.setCurrent + sign * prefs.stepI, 0, device.upperLimitCurrent);
	device.setCurrent = Math.round(v * 1000) / 1000;
	sendSetCurrent(device.setCurrent);
	scheduleRender();
}

// ── Telemetry ─────────────────────────────────────────────────────────────
function onDeviceData(data) {
	Object.assign(device, data);
	if (typeof data.outputVoltage === "number") {
		buffer.push(Date.now(), data.outputVoltage, data.outputCurrent, data.outputPower);
	}
	scheduleRender();
}

// ── Connection lifecycle ──────────────────────────────────────────────────
async function startConnection(port, { demo = false } = {}) {
	if (connecting || dps) return;
	connecting = true;
	$("overlayErr").textContent = "";
	setText($("btnOverlayConnect"), "Connecting…");
	try {
		const d = new DPS150(port, onDeviceData, {
			onDisconnect: () => handleDisconnected("Device disconnected"),
		});
		await d.start();
		dps = d;
		currentPort = port;
		isDemo = demo;
		$("overlay").hidden = true;
		notify(demo ? "Simulator connected" : "Connected");
	} catch (e) {
		console.error("connect failed:", e);
		$("overlayErr").textContent = e?.message || String(e);
		$("overlay").hidden = false;
		try { await port.close(); } catch { /* never opened */ }
	} finally {
		connecting = false;
		setText($("btnOverlayConnect"), "Initialize Connection");
		scheduleRender();
	}
}

async function connectInteractive() {
	if (!navigator.serial) {
		$("overlayErr").textContent = "Web Serial API not supported in this browser. Use Chrome or Edge.";
		return;
	}
	try {
		const port = await navigator.serial.requestPort();
		await startConnection(port);
	} catch (e) {
		if (e.name !== "NotFoundError" && e.name !== "NotAllowedError") {
			$("overlayErr").textContent = e.message || String(e);
		}
	}
}

async function disconnect() {
	const d = dps;
	if (!d) return;
	handleDisconnected(null);
	try { await d.stop(); } catch (e) { console.error(e); }
	notify("Disconnected", "err");
}

/** Idempotent teardown of connection state (never touches listeners). */
function handleDisconnected(message) {
	if (!dps && !currentPort) return;
	dps = null;
	currentPort = null;
	isDemo = false;
	if (programRunner?.running) programRunner.abort();
	$("overlay").hidden = false;
	if (message) notify(message, "err");
	scheduleRender();
}

// ── Value editors ─────────────────────────────────────────────────────────
async function editVoltage() {
	if (!connected()) return;
	const v = await openNumberInput({
		title: "Set Voltage",
		description: `Range: 0 – ${fmtVA(device.upperLimitVoltage)}V`,
		units: UNITS_V, unit: "V", initial: device.setVoltage,
	});
	if (v !== null && dps) {
		device.setVoltage = clamp(v, 0, device.upperLimitVoltage);
		sendSetVoltage(device.setVoltage);
		scheduleRender();
	}
}

async function editCurrent() {
	if (!connected()) return;
	const v = await openNumberInput({
		title: "Set Current",
		description: `Range: 0 – ${fmtVA(device.upperLimitCurrent)}A`,
		units: UNITS_A, unit: "A", initial: device.setCurrent,
	});
	if (v !== null && dps) {
		device.setCurrent = clamp(v, 0, device.upperLimitCurrent);
		sendSetCurrent(device.setCurrent);
		scheduleRender();
	}
}

async function editProtection(id, title, units, unit, key) {
	if (!connected()) return;
	const v = await openNumberInput({ title, units, unit, initial: device[key] });
	if (v !== null && dps) {
		await dps.setFloatValue(id, v).catch(console.error);
		scheduleGetAll();
	}
}

async function editByteSetting(id, title, key) {
	if (!connected()) return;
	const v = await openNumberInput({ title, description: "Range: 0–10", units: UNITS_PLAIN, unit: "/10", initial: device[key] });
	if (v !== null && dps) {
		await dps.setByteValue(id, clamp(Math.round(v), 0, 10)).catch(console.error);
		scheduleGetAll();
	}
}

// ── Memory groups ─────────────────────────────────────────────────────────
const groupEls = [];
function buildGroups() {
	const container = $("groups");
	for (let n = 1; n <= 6; n++) {
		const row = document.createElement("div");
		row.className = "group-row";
		const num = document.createElement("div");
		num.className = "group-num";
		num.textContent = `M${n}`;
		const valV = document.createElement("button");
		valV.className = "group-val v";
		valV.title = "Click to edit";
		const valI = document.createElement("button");
		valI.className = "group-val a";
		valI.title = "Click to edit";
		const apply = document.createElement("button");
		apply.className = "group-apply same";
		apply.textContent = "▶";
		apply.title = "Apply to output + save slot";
		row.append(num, valV, valI, apply);
		container.appendChild(row);

		const idx = n - 1;
		valV.addEventListener("click", async () => {
			const v = await openNumberInput({ title: `M${n} Voltage`, units: UNITS_V, unit: "V", initial: groupValue(idx, "v") });
			if (v !== null) { groupsPending[idx].v = v; scheduleRender(); }
		});
		valI.addEventListener("click", async () => {
			const v = await openNumberInput({ title: `M${n} Current`, units: UNITS_A, unit: "A", initial: groupValue(idx, "i") });
			if (v !== null) { groupsPending[idx].i = v; scheduleRender(); }
		});
		apply.addEventListener("click", () => applyGroup(idx));
		groupEls.push({ row, valV, valI, apply });
	}
}

function groupValue(idx, ch) {
	const pending = groupsPending[idx][ch];
	if (pending !== null) return pending;
	return device[`group${idx + 1}set${ch === "v" ? "Voltage" : "Current"}`];
}

function groupChanged(idx) {
	const p = groupsPending[idx];
	return (p.v !== null && p.v !== device[`group${idx + 1}setVoltage`]) ||
		(p.i !== null && p.i !== device[`group${idx + 1}setCurrent`]);
}

async function applyGroup(idx) {
	if (!connected()) return;
	const v = groupValue(idx, "v");
	const i = groupValue(idx, "i");
	try {
		await dps.setFloatValue(VOLTAGE_SET, v);
		await dps.setFloatValue(CURRENT_SET, i);
		await dps.setFloatValue(GROUP1_VOLTAGE_SET + idx * 2, v);
		await dps.setFloatValue(GROUP1_CURRENT_SET + idx * 2, i);
		groupsPending[idx].v = null;
		groupsPending[idx].i = null;
		scheduleGetAll();
		notify(`M${idx + 1} applied: ${fmtVA(v)}V ${fmtVA(i)}A`);
	} catch (e) {
		console.error(e);
		notify("Failed to apply group", "err");
	}
	scheduleRender();
}

// ── Program ───────────────────────────────────────────────────────────────
let programRunner = null;

async function runProgram() {
	if (!connected() || programRunner?.running) return;
	let queue;
	try {
		queue = await compileProgram($("programEditor").value, {
			setVoltage: device.setVoltage,
			setCurrent: device.setCurrent,
		});
	} catch (e) {
		notify("Program error: " + (e?.message || e), "err");
		return;
	}
	if (queue.length === 0) {
		notify("Program produced no commands", "err");
		return;
	}
	programRunner = new ProgramRunner(dps);
	$("btnProgRun").hidden = true;
	$("btnProgAbort").hidden = false;
	$("progProgress").hidden = false;
	try {
		const completed = await programRunner.run(queue, (n) => {
			setText($("progProgress"), `${n} steps`);
		});
		notify(completed ? "Program complete" : "Program aborted", completed ? "ok" : "err");
	} catch (e) {
		console.error(e);
		notify("Program failed: " + (e?.message || e), "err");
	} finally {
		programRunner = null;
		$("btnProgRun").hidden = false;
		$("btnProgAbort").hidden = true;
		$("progProgress").hidden = true;
		scheduleRender();
	}
}

function buildExamples() {
	const dropdown = $("exampleDropdown");
	for (const ex of PROGRAM_EXAMPLES) {
		const b = document.createElement("button");
		b.className = "example-item";
		b.textContent = ex.name;
		b.addEventListener("click", () => {
			$("programEditor").value = ex.code;
			prefs.program = ex.code;
			savePrefs();
			dropdown.hidden = true;
		});
		dropdown.appendChild(b);
	}
}

// ── Log table (pooled rows, updated at 1 Hz when visible) ─────────────────
const LOG_ROWS = 100;
const logRows = [];
function buildLogTable() {
	const body = $("logBody");
	for (let r = 0; r < LOG_ROWS; r++) {
		const tr = document.createElement("tr");
		tr.hidden = true;
		const tds = [];
		for (let c = 0; c < 4; c++) {
			const td = document.createElement("td");
			td.className = ["", "cv", "ca", "cw"][c];
			tds.push(td);
			tr.appendChild(td);
		}
		body.appendChild(tr);
		logRows.push({ tr, tds });
	}
}

let lastLoggedCount = -1;
function renderLog(force = false) {
	if (prefs.tab !== "log") return;
	if (!force && buffer.count === lastLoggedCount) return;
	lastLoggedCount = buffer.count;
	setText($("logCount"), `${buffer.count.toLocaleString()} samples`);
	const n = Math.min(LOG_ROWS, buffer.count);
	for (let r = 0; r < LOG_ROWS; r++) {
		const row = logRows[r];
		if (r >= n) {
			row.tr.hidden = true;
			continue;
		}
		row.tr.hidden = false;
		const k = buffer.count - 1 - r; // newest first
		setText(row.tds[0], fmtClock(buffer.timeAt(k)));
		setText(row.tds[1], fmtVA(buffer.vAt(k)));
		setText(row.tds[2], fmtVA(buffer.iAt(k)));
		setText(row.tds[3], fmtW(buffer.pAt(k)));
	}
}

function exportCsv() {
	if (buffer.count === 0) return;
	const lines = new Array(buffer.count + 1);
	lines[0] = "Time,Voltage,Current,Power";
	for (let k = 0; k < buffer.count; k++) {
		lines[k + 1] = `${new Date(buffer.timeAt(k)).toISOString()},${buffer.vAt(k).toFixed(4)},${buffer.iAt(k).toFixed(4)},${buffer.pAt(k).toFixed(4)}`;
	}
	downloadBlob(new Blob([lines.join("\n")], { type: "text/csv" }), `dps150_${timestampSlug()}.csv`);
	notify(`Exported ${buffer.count.toLocaleString()} samples`);
}

// ── Rendering ─────────────────────────────────────────────────────────────
function render() {
	const on = connected();

	// Topbar
	$("deviceInfo").hidden = !on;
	if (on) {
		setText($("infoModel"), device.modelName || "—");
		setText($("infoFw"), device.firmwareVersion || "—");
		setText($("infoHw"), device.hardwareVersion || "—");
	}
	setText($("chipTemp"), `${device.temperature.toFixed(0)}°C`);
	setClass($("chipTemp"), "topbar-chip" + (device.temperature > 60 ? " err" : device.temperature > 45 ? " warn" : ""));
	setText($("chipInput"), `IN ${fmtVA(device.inputVoltage)}V`);
	setClass($("chipInput"), "topbar-chip" + (device.protectionState === "LVP" ? " err" : device.inputVoltage > 0 && on ? " ok" : ""));
	$("btnConnect").hidden = on;
	$("btnDisconnect").hidden = !on;

	// Meters
	const outOn = device.outputClosed;
	setClass($("statusDot"), "status-dot" + (device.protectionState ? " error" : outOn ? " active" : ""));
	setText($("statusText"), outOn ? "OUTPUT ON" : "OUTPUT OFF");
	setText($("meterV"), on ? fmtVA(device.outputVoltage) : "—.———");
	setText($("meterI"), on ? fmtVA(device.outputCurrent) : "—.———");
	setText($("meterP"), on ? fmtW(device.outputPower) : "—.———");
	$("meterV").parentElement.classList.toggle("dim", !on);
	$("meterI").parentElement.classList.toggle("dim", !on);
	$("meterP").parentElement.classList.toggle("dim", !on);
	setText($("setV"), fmtVA(device.setVoltage));
	setText($("setI"), fmtVA(device.setCurrent));
	setClass($("badgeMode"), "badge " + (device.mode === "CV" ? "mode-cv" : "mode-cc"));
	setText($("badgeMode"), device.mode);
	setClass($("badgeProt"), "badge " + (device.protectionState ? "prot-err" : "prot-ok"));
	setText($("badgeProt"), device.protectionState || "OK");

	// Output toggle
	const btnOut = $("btnOutput");
	btnOut.disabled = !on;
	setClass(btnOut, "output-toggle " + (outOn ? "on" : "off"));
	setText(btnOut, outOn ? "⏸ Disable Output" : "▶ Enable Output");

	// Input & metering
	setText($("statInput"), on ? fmtVA(device.inputVoltage) : "—");
	setText($("statTemp"), on ? device.temperature.toFixed(1) : "—");
	const cap = device.outputCapacity;
	const eng = device.outputEnergy;
	setHTML($("statCapacity"), cap < 1
		? `${(cap * 1000).toFixed(3)}<span class="u">mAh</span>`
		: `${cap.toFixed(3)}<span class="u">Ah</span>`);
	setHTML($("statEnergy"), eng < 1
		? `${(eng * 1000).toFixed(3)}<span class="u">mWh</span>`
		: `${eng.toFixed(3)}<span class="u">Wh</span>`);
	const meteringOn = !device.meteringClosed;
	$("btnMeterStart").hidden = meteringOn;
	$("btnMeterStop").hidden = !meteringOn;
	$("btnMeterStart").disabled = !on;
	$("btnMeterStop").disabled = !on;
	$("btnMeterReset").disabled = !on;

	// Steppers
	for (const id of ["stepVDown", "stepVUp", "stepIDown", "stepIUp"]) $(id).disabled = !on;

	// Groups
	for (let idx = 0; idx < 6; idx++) {
		const g = groupEls[idx];
		const changed = groupChanged(idx);
		setClass(g.row, "group-row" + (changed ? " changed" : ""));
		setText(g.valV, `${fmtVA(groupValue(idx, "v"))}V`);
		setText(g.valI, `${fmtVA(groupValue(idx, "i"))}A`);
		setClass(g.apply, "group-apply " + (changed ? "changed" : "same"));
	}

	// Protections
	setText($("protOVP"), `${fmtVA(device.overVoltageProtection)}V`);
	setText($("protOCP"), `${fmtVA(device.overCurrentProtection)}A`);
	setText($("protOPP"), `${fmtW(device.overPowerProtection)}W`);
	setText($("protOTP"), `${device.overTemperatureProtection.toFixed(0)}°C`);
	setText($("protLVP"), `${fmtVA(device.lowVoltageProtection)}V`);
	setText($("protULV"), `${fmtVA(device.upperLimitVoltage)}V`);
	setText($("protULI"), `${fmtVA(device.upperLimitCurrent)}A`);

	// Settings
	setHTML($("setBrightness"), `${on ? device.brightness : "—"}<span class="u">/10</span>`);
	setHTML($("setVolume"), `${on ? device.volume : "—"}<span class="u">/10</span>`);
	$("btnForget").disabled = !on || isDemo;

	// Program / log buttons
	$("btnProgRun").disabled = !on;
	$("btnCsv").disabled = buffer.count === 0;
	$("btnClearLog").disabled = buffer.count === 0;
}

// ── 1 Hz housekeeping (log table, buffer stats, window title) ─────────────
setInterval(() => {
	renderLog();
	setText($("setBufferUsage"), `${buffer.count.toLocaleString()} / ${buffer.capacity.toLocaleString()} samples`);
	document.title = connected() && device.outputClosed
		? `▶ ${fmtVA(device.outputVoltage)}V ${fmtVA(device.outputCurrent)}A — DPS-150`
		: "DPS-150 Control";
}, 1000);

// ── Event wiring (all listeners registered exactly once) ──────────────────
function wireEvents() {
	$("btnConnect").addEventListener("click", connectInteractive);
	$("btnOverlayConnect").addEventListener("click", connectInteractive);
	$("btnDisconnect").addEventListener("click", disconnect);
	$("btnDemo").addEventListener("click", () => startConnection(new DemoPort(), { demo: true }));

	// Output & metering
	$("btnOutput").addEventListener("click", async () => {
		if (!connected()) return;
		try {
			if (device.outputClosed) await dps.disable();
			else await dps.enable();
			scheduleGetAll();
		} catch (e) { console.error(e); }
	});
	$("btnMeterStart").addEventListener("click", async () => { await dps?.startMetering().catch(console.error); scheduleGetAll(); });
	$("btnMeterStop").addEventListener("click", async () => { await dps?.stopMetering().catch(console.error); scheduleGetAll(); });
	$("btnMeterReset").addEventListener("click", async () => {
		if (!connected()) return;
		try {
			await dps.stopMetering();
			await dps.startMetering();
			scheduleGetAll();
		} catch (e) { console.error(e); }
	});

	// Meter editing & stepping
	$("rowVoltage").addEventListener("click", (e) => {
		if (e.target.closest(".step-btn, .step-select")) return;
		editVoltage();
	});
	$("rowCurrent").addEventListener("click", (e) => {
		if (e.target.closest(".step-btn, .step-select")) return;
		editCurrent();
	});
	$("stepVUp").addEventListener("click", () => stepVoltage(1));
	$("stepVDown").addEventListener("click", () => stepVoltage(-1));
	$("stepIUp").addEventListener("click", () => stepCurrent(1));
	$("stepIDown").addEventListener("click", () => stepCurrent(-1));
	$("stepVSize").value = String(prefs.stepV);
	$("stepISize").value = String(prefs.stepI);
	$("stepVSize").addEventListener("change", (e) => { prefs.stepV = parseFloat(e.target.value); savePrefs(); });
	$("stepISize").addEventListener("change", (e) => { prefs.stepI = parseFloat(e.target.value); savePrefs(); });
	$("rowVoltage").addEventListener("wheel", (e) => { e.preventDefault(); stepVoltage(e.deltaY < 0 ? 1 : -1); }, { passive: false });
	$("rowCurrent").addEventListener("wheel", (e) => { e.preventDefault(); stepCurrent(e.deltaY < 0 ? 1 : -1); }, { passive: false });

	// Chart controls
	const legends = { v: $("legendV"), i: $("legendI"), p: $("legendP") };
	const syncLegends = () => {
		for (const [k, el] of Object.entries(legends)) {
			el.classList.toggle("off", !chart.show[k]);
		}
	};
	for (const [k, el] of Object.entries(legends)) {
		el.addEventListener("click", () => {
			chart.show[k] = !chart.show[k];
			prefs.traces = { ...chart.show };
			savePrefs();
			syncLegends();
			chart.invalidate();
		});
	}
	syncLegends();
	const durationSel = $("chartDuration");
	durationSel.value = String(prefs.chartDuration);
	durationSel.addEventListener("change", () => {
		chart.duration = parseInt(durationSel.value, 10);
		prefs.chartDuration = chart.duration;
		savePrefs();
		chart.invalidate();
	});
	$("btnPause").addEventListener("click", togglePause);
	$("btnPng").addEventListener("click", async () => {
		try {
			const blob = await chart.exportPNG();
			downloadBlob(blob, `dps150_${timestampSlug()}.png`);
		} catch (e) { notify("PNG export failed", "err"); console.error(e); }
	});

	// Tabs
	$("tabsNav").addEventListener("click", (e) => {
		const btn = e.target.closest(".tab-btn");
		if (!btn) return;
		selectTab(btn.dataset.tab);
	});

	// Protections
	$("protOVP").addEventListener("click", () => editProtection(OVP, "Over Voltage Protection", UNITS_V, "V", "overVoltageProtection"));
	$("protOCP").addEventListener("click", () => editProtection(OCP, "Over Current Protection", UNITS_A, "A", "overCurrentProtection"));
	$("protOPP").addEventListener("click", () => editProtection(OPP, "Over Power Protection", UNITS_W, "W", "overPowerProtection"));
	$("protOTP").addEventListener("click", () => editProtection(OTP, "Over Temperature Protection", UNITS_C, "°C", "overTemperatureProtection"));
	$("protLVP").addEventListener("click", () => editProtection(LVP, "Low Voltage Protection", UNITS_V, "V", "lowVoltageProtection"));

	// Program
	$("btnProgRun").addEventListener("click", runProgram);
	$("btnProgAbort").addEventListener("click", () => programRunner?.abort());
	$("btnExamples").addEventListener("click", (e) => {
		e.stopPropagation();
		$("exampleDropdown").hidden = !$("exampleDropdown").hidden;
	});
	document.addEventListener("click", () => { $("exampleDropdown").hidden = true; });
	let programSaveTimer = 0;
	$("programEditor").addEventListener("input", (e) => {
		clearTimeout(programSaveTimer);
		programSaveTimer = setTimeout(() => {
			prefs.program = e.target.value;
			savePrefs();
		}, 500);
	});

	// Log
	$("btnCsv").addEventListener("click", exportCsv);
	$("btnClearLog").addEventListener("click", () => {
		buffer.clear();
		lastLoggedCount = -1;
		renderLog(true);
		chart.invalidate();
		scheduleRender();
	});

	// Settings
	$("setBrightness").addEventListener("click", () => editByteSetting(BRIGHTNESS, "Display Brightness", "brightness"));
	$("setVolume").addEventListener("click", () => editByteSetting(VOLUME, "Volume", "volume"));
	$("setAutoConnect").checked = prefs.autoConnect;
	$("setAutoConnect").addEventListener("change", (e) => { prefs.autoConnect = e.target.checked; savePrefs(); });
	$("btnForget").addEventListener("click", async () => {
		const port = currentPort;
		await disconnect();
		try { await port?.forget(); notify("Device forgotten"); } catch (e) { console.error(e); }
	});

	// Dialog
	$("dialogClose").addEventListener("click", () => closeDialog(null));
	$("dialogBackdrop").addEventListener("mousedown", (e) => {
		if (e.target === e.currentTarget) closeDialog(null);
	});

	// Keyboard: one global handler for the dialog and shortcuts.
	document.addEventListener("keydown", (e) => {
		if (dialog.open) {
			if (e.key === "Enter" || e.key === "Escape" || e.key === "Backspace") e.preventDefault();
			dialogKey(e.key);
			return;
		}
		const t = e.target;
		if (t instanceof Element && t.closest("input, textarea, select")) return;
		if (e.ctrlKey || e.metaKey || e.altKey) return;
		switch (e.key) {
			case " ":
				e.preventDefault();
				$("btnOutput").click();
				break;
			case "v": case "V": editVoltage(); break;
			case "c": case "C": editCurrent(); break;
			case "p": case "P": togglePause(); break;
		}
	});

	// Web Serial plug/unplug (registered once for the app's lifetime).
	if (navigator.serial) {
		navigator.serial.addEventListener("disconnect", (e) => {
			if (e.target === currentPort) handleDisconnected("Device unplugged");
		});
		navigator.serial.addEventListener("connect", (e) => {
			if (!dps && !connecting && prefs.autoConnect) {
				notify("Device plugged in — connecting…");
				startConnection(e.target);
			}
		});
	}
}

function togglePause() {
	chart.setPaused(!chart.paused);
	setText($("btnPause"), chart.paused ? "▶ Resume" : "⏸ Pause");
	$("btnPause").classList.toggle("btn-ghost", !chart.paused);
	$("btnPause").classList.toggle("btn-accent", chart.paused);
}

function selectTab(tab) {
	prefs.tab = tab;
	savePrefs();
	for (const btn of document.querySelectorAll(".tab-btn")) {
		btn.classList.toggle("active", btn.dataset.tab === tab);
	}
	for (const pane of document.querySelectorAll("[data-pane]")) {
		pane.hidden = pane.dataset.pane !== tab;
	}
	if (tab === "log") renderLog(true);
}

// ── Boot ──────────────────────────────────────────────────────────────────
async function boot() {
	buildGroups();
	buildLogTable();
	buildExamples();
	wireEvents();
	$("programEditor").value = prefs.program ?? PROGRAM_EXAMPLES[0].code;
	selectTab(prefs.tab);
	setText($("setSerialAvail"), navigator.serial ? "Available" : "Unavailable");
	render();

	if (new URLSearchParams(location.search).has("demo")) {
		startConnection(new DemoPort(), { demo: true });
		return;
	}
	if (!navigator.serial) {
		$("overlayErr").textContent = "Web Serial API not supported in this browser. Use Chrome or Edge.";
		return;
	}
	if (prefs.autoConnect) {
		try {
			const ports = await navigator.serial.getPorts();
			if (ports.length > 0) await startConnection(ports[0]);
		} catch (e) {
			console.warn("Auto-connect failed:", e);
		}
	}
}

boot();

// Debug/testing hook (also handy in DevTools): window.dpsDebug.device etc.
window.dpsDebug = {
	device, buffer, chart,
	connected,
	render,
	getDps: () => dps,
};
