/**
 * FNIRSI DPS-150 serial protocol implementation (Web Serial API).
 *
 * Packet format (both directions):
 *   [0]    header      0xf1 (host -> device) or 0xf0 (device -> host)
 *   [1]    command     0xa1 get, 0xb1 set, 0xb0/0xc0/0xc1 control
 *   [2]    type        field id
 *   [3]    length      payload length in bytes
 *   [4..n] payload
 *   [n+1]  checksum    (type + length + payload bytes) % 256
 *
 * All floats are IEEE-754 single precision, little endian.
 */

import { sleep } from "./utils.js";

const HEADER_INPUT  = 0xf0;
const HEADER_OUTPUT = 0xf1;
const CMD_GET     = 0xa1;
const CMD_XXX_176 = 0xb0;
const CMD_SET     = 0xb1;
const CMD_XXX_193 = 0xc1;

export const VOLTAGE_SET = 193;
export const CURRENT_SET = 194;
export const GROUP1_VOLTAGE_SET = 197;
export const GROUP1_CURRENT_SET = 198;
export const GROUP2_VOLTAGE_SET = 199;
export const GROUP2_CURRENT_SET = 200;
export const GROUP3_VOLTAGE_SET = 201;
export const GROUP3_CURRENT_SET = 202;
export const GROUP4_VOLTAGE_SET = 203;
export const GROUP4_CURRENT_SET = 204;
export const GROUP5_VOLTAGE_SET = 205;
export const GROUP5_CURRENT_SET = 206;
export const GROUP6_VOLTAGE_SET = 207;
export const GROUP6_CURRENT_SET = 208;

export const OVP = 209;
export const OCP = 210;
export const OPP = 211;
export const OTP = 212;
export const LVP = 213;

export const BRIGHTNESS = 214;
export const VOLUME = 215;

const METERING_ENABLE = 216;
const OUTPUT_ENABLE = 219;

const MODEL_NAME = 222;
const HARDWARE_VERSION = 223;
const FIRMWARE_VERSION = 224;
const ALL = 255;

const PROTECTION_STATES = ["", "OVP", "OCP", "OPP", "OTP", "LVP", "REP"];

/**
 * Incremental packet framer. Feed it raw chunks from the serial stream;
 * it invokes onPacket(type, payload) for every packet with a valid checksum.
 * Resynchronizes byte-by-byte after corruption, keeps partial packets
 * across push() calls, and caps its internal buffer so garbage floods
 * cannot grow memory unboundedly.
 */
export class PacketParser {
	static MAX_BUFFER = 4096;

	constructor(onPacket) {
		this.onPacket = onPacket;
		this._buf = new Uint8Array(PacketParser.MAX_BUFFER);
		this._len = 0;
	}

	push(chunk) {
		// Drop oldest bytes if a garbage flood would overflow the buffer.
		if (this._len + chunk.length > this._buf.length) {
			const keep = Math.max(0, this._buf.length - chunk.length);
			this._buf.copyWithin(0, this._len - keep, this._len);
			this._len = keep;
		}
		if (chunk.length > this._buf.length) {
			chunk = chunk.subarray(chunk.length - this._buf.length);
		}
		this._buf.set(chunk, this._len);
		this._len += chunk.length;

		const b = this._buf;
		const n = this._len;
		let i = 0;
		while (i < n) {
			if (b[i] !== HEADER_INPUT) { i++; continue; }
			if (i + 1 >= n) break; // need command byte
			if (b[i + 1] !== CMD_GET) { i++; continue; }
			if (i + 4 > n) break; // need type + length bytes
			const type = b[i + 2];
			const len = b[i + 3];
			const end = i + 4 + len + 1; // exclusive, includes checksum
			if (end > n) break; // incomplete packet, wait for more data

			let sum = type + len;
			for (let j = 0; j < len; j++) sum += b[i + 4 + j];
			if ((sum & 0xff) === b[i + 4 + len]) {
				this.onPacket(type, b.slice(i + 4, i + 4 + len));
				i = end;
			} else {
				i++; // bad checksum: resync from the next byte
			}
		}
		if (i > 0) {
			b.copyWithin(0, i, n);
			this._len = n - i;
		}
	}
}

export class DPS150 {
	/**
	 * @param {SerialPort} port
	 * @param {(data: object) => void} callback receives parsed telemetry
	 * @param {{ txGap?: number, onDisconnect?: () => void }} [options]
	 *   txGap: pause after each write in ms (device needs pacing)
	 *   onDisconnect: called once if the stream dies without stop()
	 */
	constructor(port, callback, options = {}) {
		this.port = port;
		this.callback = callback;
		this.txGap = options.txGap ?? 50;
		this.onDisconnect = options.onDisconnect ?? null;
		this.reader = null;
		this._writer = null;
		this._txQueue = Promise.resolve();
		this._stopped = false;
		this._readLoopPromise = null;
		this._parser = new PacketParser((type, payload) => {
			try {
				this.parseData(HEADER_INPUT, CMD_GET, type, payload.length, payload);
			} catch (e) {
				console.error("DPS150: failed to parse packet type", type, e);
			}
		});
	}

	async start() {
		await this.port.open({
			baudRate: 115200, bufferSize: 1024, dataBits: 8,
			stopBits: 1, flowControl: "hardware", parity: "none",
		});
		this._stopped = false;
		this._readLoopPromise = this.startReader();
		await this.initCommand();
	}

	/** Graceful teardown. Safe to call more than once. */
	async stop() {
		if (this._stopped) return;
		this._stopped = true;
		try { await this.sendCommand(HEADER_OUTPUT, CMD_XXX_193, 0, 0); } catch { /* device may be gone */ }
		try { await this.reader?.cancel(); } catch { /* already cancelled */ }
		try { await this._readLoopPromise; } catch { /* logged in loop */ }
		try { this._writer?.releaseLock(); } catch { /* already released */ }
		this._writer = null;
		try { await this.port.close(); } catch { /* already closed */ }
	}

	/**
	 * Read loop. Recovers from transient read errors (e.g. buffer overrun)
	 * by reacquiring a reader; exits on stop() or when the stream ends.
	 */
	async startReader() {
		while (!this._stopped && this.port.readable) {
			const reader = this.port.readable.getReader();
			this.reader = reader;
			let streamEnded = false;
			try {
				for (;;) {
					const { value, done } = await reader.read();
					if (done) { streamEnded = true; break; }
					if (value && value.length) this._parser.push(value);
				}
			} catch (e) {
				if (!this._stopped) console.warn("DPS150: read error, reacquiring reader:", e);
			} finally {
				reader.releaseLock();
				this.reader = null;
			}
			if (streamEnded) break;
		}
		if (!this._stopped) {
			this._stopped = true;
			try { this.onDisconnect?.(); } catch (e) { console.error(e); }
		}
	}

	async initCommand() {
		await this.sendCommand(HEADER_OUTPUT, CMD_XXX_193, 0, 1);
		await this.sendCommand(HEADER_OUTPUT, CMD_XXX_176, 0, 5);
		await this.sendCommand(HEADER_OUTPUT, CMD_GET, MODEL_NAME, 0);
		await this.sendCommand(HEADER_OUTPUT, CMD_GET, HARDWARE_VERSION, 0);
		await this.sendCommand(HEADER_OUTPUT, CMD_GET, FIRMWARE_VERSION, 0);
		await this.getAll();
	}

	sendCommand(c1, c2, c3, c5) {
		if (typeof c5 === "number") c5 = [c5];
		const c4 = c5.length;
		let c6 = c3 + c4;
		for (let i = 0; i < c4; i++) c6 += c5[i];

		const c = new Uint8Array(c4 + 5);
		c[0] = c1; c[1] = c2; c[2] = c3; c[3] = c4;
		for (let i = 0; i < c4; i++) c[4 + i] = c5[i];
		c[c.length - 1] = c6 & 0xff;

		return this.sendCommandRaw(c);
	}

	sendCommandFloat(c1, c2, c3, value) {
		const v = new DataView(new ArrayBuffer(4));
		v.setFloat32(0, value, true);
		return this.sendCommand(c1, c2, c3, new Uint8Array(v.buffer));
	}

	/**
	 * All writes are funneled through a serialized queue: concurrent callers
	 * never contend for the writer lock (the cause of silently dropped
	 * commands in the previous implementation), and the device gets a txGap
	 * pause after every packet.
	 */
	sendCommandRaw(command) {
		const task = this._txQueue.then(async () => {
			if (this._stopped && !this.port.writable) throw new Error("port closed");
			if (!this._writer) this._writer = this.port.writable.getWriter();
			await this._writer.write(command);
			if (this.txGap > 0) await sleep(this.txGap);
		});
		// Keep the chain alive even when a task fails.
		this._txQueue = task.catch(() => {});
		return task;
	}

	parseData(c1, c2, c3, c4, c5) {
		const { callback } = this;
		const view = new DataView(c5.buffer, c5.byteOffset, c5.byteLength);
		switch (c3) {
			case 192: callback({ inputVoltage: view.getFloat32(0, true) }); break;
			case 195: callback({ outputVoltage: view.getFloat32(0, true), outputCurrent: view.getFloat32(4, true), outputPower: view.getFloat32(8, true) }); break;
			case 196: callback({ temperature: view.getFloat32(0, true) }); break;
			case 217: callback({ outputCapacity: view.getFloat32(0, true) }); break;
			case 218: callback({ outputEnergy: view.getFloat32(0, true) }); break;
			case 219: callback({ outputClosed: c5[0] === 1 }); break;
			case 220: callback({ protectionState: PROTECTION_STATES[c5[0]] }); break;
			case 221: callback({ mode: c5[0] === 0 ? "CC" : "CV" }); break;
			case 222: callback({ modelName: String.fromCharCode(...c5) }); break;
			case 223: callback({ hardwareVersion: String.fromCharCode(...c5) }); break;
			case 224: callback({ firmwareVersion: String.fromCharCode(...c5) }); break;
			case 226: callback({ upperLimitVoltage: view.getFloat32(0, true) }); break;
			case 227: callback({ upperLimitCurrent: view.getFloat32(0, true) }); break;
			case 255:
				callback({
					inputVoltage: view.getFloat32(0, true), setVoltage: view.getFloat32(4, true), setCurrent: view.getFloat32(8, true),
					outputVoltage: view.getFloat32(12, true), outputCurrent: view.getFloat32(16, true), outputPower: view.getFloat32(20, true),
					temperature: view.getFloat32(24, true),
					group1setVoltage: view.getFloat32(28, true), group1setCurrent: view.getFloat32(32, true),
					group2setVoltage: view.getFloat32(36, true), group2setCurrent: view.getFloat32(40, true),
					group3setVoltage: view.getFloat32(44, true), group3setCurrent: view.getFloat32(48, true),
					group4setVoltage: view.getFloat32(52, true), group4setCurrent: view.getFloat32(56, true),
					group5setVoltage: view.getFloat32(60, true), group5setCurrent: view.getFloat32(64, true),
					group6setVoltage: view.getFloat32(68, true), group6setCurrent: view.getFloat32(72, true),
					overVoltageProtection: view.getFloat32(76, true), overCurrentProtection: view.getFloat32(80, true),
					overPowerProtection: view.getFloat32(84, true), overTemperatureProtection: view.getFloat32(88, true),
					lowVoltageProtection: view.getFloat32(92, true),
					brightness: c5[96], volume: c5[97], meteringClosed: c5[98] === 0,
					outputCapacity: view.getFloat32(99, true), outputEnergy: view.getFloat32(103, true),
					outputClosed: c5[107] === 1, protectionState: PROTECTION_STATES[c5[108]], mode: c5[109] === 0 ? "CC" : "CV",
					upperLimitVoltage: view.getFloat32(111, true), upperLimitCurrent: view.getFloat32(115, true),
				});
				break;
		}
	}

	getAll() { return this.sendCommand(HEADER_OUTPUT, CMD_GET, ALL, 0); }
	setFloatValue(type, value) { return this.sendCommandFloat(HEADER_OUTPUT, CMD_SET, type, value); }
	setByteValue(type, value) { return this.sendCommand(HEADER_OUTPUT, CMD_SET, type, value); }
	enable() { return this.setByteValue(OUTPUT_ENABLE, 1); }
	disable() { return this.setByteValue(OUTPUT_ENABLE, 0); }
	startMetering() { return this.setByteValue(METERING_ENABLE, 1); }
	stopMetering() { return this.setByteValue(METERING_ENABLE, 0); }
}
