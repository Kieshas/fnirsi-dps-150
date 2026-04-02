export async function sleep(n) {
	return new Promise(resolve => setTimeout(resolve, n));
}

const HEADER_INPUT  = 0xf0;
const HEADER_OUTPUT = 0xf1;
const CMD_GET     = 0xa1;
const CMD_XXX_176 = 0xb0;
const CMD_SET     = 0xb1;
const CMD_XXX_192 = 0xc0;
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

const METERING_ENABLE = 216;
const OUTPUT_ENABLE = 219;

export const BRIGHTNESS = 214;
export const VOLUME = 215;

const MODEL_NAME = 222;
const HARDWARE_VERSION = 223;
const FIRMWARE_VERSION = 224;
const ALL = 255;

const PROTECTION_STATES = ["", "OVP", "OCP", "OPP", "OTP", "LVP", "REP"];

export class DPS150 {
	constructor(port, callback) {
		this.port = port;
		this.callback = callback;
	}

	async start() {
		await this.port.open({
			baudRate: 115200, bufferSize: 1024, dataBits: 8,
			stopBits: 1, flowControl: 'hardware', parity: 'none'
		});
		this.startReader();
		await this.initCommand();
	}

	async stop() {
		await this.sendCommand(HEADER_OUTPUT, CMD_XXX_193, 0, 0);
		await this.reader.cancel();
		await this.port.close();
	}

	async startReader() {
		let buffer = new Uint8Array();
		while (this.port.readable) {
			const reader = this.port.readable.getReader();
			this.reader = reader;
			try {
				while (true) {
					const { value, done } = await reader.read();
					if (done) return;

					// Append incoming bytes to buffer
					const b = new Uint8Array(buffer.length + value.length);
					b.set(buffer);
					b.set(value, buffer.length);
					buffer = b;

					// Process all complete packets in buffer
					let i = 0;
					while (i < buffer.length) {
						// Find packet header 0xf0 0xa1
						if (buffer[i] !== 0xf0 || buffer[i + 1] !== 0xa1) {
							i++;
							continue;
						}

						// Need at least header (4 bytes) + checksum (1 byte)
						if (i + 4 >= buffer.length) break; // wait for more data

						const c1 = buffer[i];
						const c2 = buffer[i + 1];
						const c3 = buffer[i + 2];
						const c4 = buffer[i + 3];

						// Check we have the full payload + checksum
						if (i + 4 + c4 >= buffer.length) break; // wait for more data

						const c5 = new Uint8Array(buffer.subarray(i + 4, i + 4 + c4));
						const c6 = buffer[i + 4 + c4];

						// Verify checksum
						let s6 = c3 + c4;
						for (let j = 0; j < c4; j++) s6 += c5[j];
						s6 %= 0x100;

						if (s6 === c6) {
							this.parseData(c1, c2, c3, c4, c5, c6);
						}

						// Advance past this packet (valid or not)
						i += 4 + c4 + 1;
					}

					// Keep only unprocessed bytes
					buffer = buffer.slice(i);

					// Prevent buffer from growing unbounded if we get garbage
					if (buffer.length > 4096) buffer = new Uint8Array();
				}
			} catch (error) {
				console.error('Reader error:', error);
			} finally {
				reader.releaseLock();
			}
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

	async sendCommand(c1, c2, c3, c5) {
		if (typeof c5 === 'number') c5 = [c5];
		
		const c4 = c5.length;
		let c6 = c3 + c4;
		for (let i = 0; i < c4; i++) c6 += c5[i];
		
		const c = new Uint8Array(c5.length + 5);
		c[0] = c1; c[1] = c2; c[2] = c3; c[3] = c4;
		for (let i = 0; i < c4; i++) c[4 + i] = c5[i];
		c[c.length - 1] = c6;
		
		await this.sendCommandRaw(c);
	}

	async sendCommandFloat(c1, c2, c3, c5) {
		const v = new DataView(new ArrayBuffer(4));
		v.setFloat32(0, c5, true);
		await this.sendCommand(c1, c2, c3, new Uint8Array(v.buffer));
	}

	async sendCommandRaw(command) {
		const writer = this.port.writable.getWriter();
		try {
			await writer.write(command);
			await sleep(50);
		} finally {
			writer.releaseLock();
		}
	}

	parseData(c1, c2, c3, c4, c5) {
		const { callback } = this;
		const view = new DataView(c5.buffer);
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

	async getAll() { await this.sendCommand(HEADER_OUTPUT, CMD_GET, ALL, 0); }
	async setFloatValue(type, value) { await this.sendCommandFloat(HEADER_OUTPUT, CMD_SET, type, value); }
	async setByteValue(type, value) { await this.sendCommand(HEADER_OUTPUT, CMD_SET, type, value); }
	async enable() { await this.setByteValue(OUTPUT_ENABLE, 1); }
	async disable() { await this.setByteValue(OUTPUT_ENABLE, 0); }
	async startMetering() { await this.setByteValue(METERING_ENABLE, 1); }
	async stopMetering() { await this.setByteValue(METERING_ENABLE, 0); }
}