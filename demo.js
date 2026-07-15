/**
 * Simulated DPS-150 behind the SerialPort interface — lets the whole app run
 * without hardware (development, UI testing, demos). Activated from the
 * connect overlay or with ?demo in the URL.
 *
 * The simulation speaks the real wire protocol: it frames incoming host
 * packets, answers GET requests, applies SET commands, and streams telemetry
 * at 10 Hz. Output behavior models a resistive load with CV/CC crossover,
 * noise, temperature drift, and OVP/OCP protection trips.
 */

const PROT = { NONE: 0, OVP: 1, OCP: 2, OPP: 3, OTP: 4, LVP: 5 };

function packet(type, payload) {
	const p = new Uint8Array(5 + payload.length);
	p[0] = 0xf0;
	p[1] = 0xa1;
	p[2] = type;
	p[3] = payload.length;
	p.set(payload, 4);
	let sum = type + payload.length;
	for (const b of payload) sum += b;
	p[p.length - 1] = sum & 0xff;
	return p;
}

function floatPayload(...values) {
	const buf = new Uint8Array(values.length * 4);
	const view = new DataView(buf.buffer);
	values.forEach((v, i) => view.setFloat32(i * 4, v, true));
	return buf;
}

function strPayload(s) {
	return new Uint8Array([...s].map((c) => c.charCodeAt(0)));
}

export class DemoPort {
	constructor() {
		this.readable = null;
		this.writable = null;
		this._controller = null;
		this._timer = 0;
		this._tick = 0;
		this._rx = new Uint8Array(0);

		this.state = {
			setV: 5.0, setI: 1.0,
			outV: 0, outI: 0, outP: 0,
			inputV: 19.86, temp: 26.0,
			on: false, metering: true, mode: 1 /* CV */,
			protection: PROT.NONE,
			capacity: 0, energy: 0,
			brightness: 5, volume: 3,
			ovp: 31.0, ocp: 5.1, opp: 155.0, otp: 80.0, lvp: 4.8,
			upperV: 30.0, upperI: 5.0,
			groups: [[3.3, 1.0], [5.0, 2.0], [9.0, 2.0], [12.0, 3.0], [15.0, 3.0], [20.0, 5.0]],
			loadOhms: 6.0,
		};
	}

	getInfo() {
		return { usbVendorId: 0x2e3c, usbProductId: 0x0150 };
	}

	async open(_options) {
		if (this.readable) throw new Error("Port is already open");
		this.readable = new ReadableStream({
			start: (controller) => { this._controller = controller; },
			cancel: () => { this._controller = null; },
		});
		this.writable = new WritableStream({
			write: (chunk) => this._receive(chunk),
		});
		this._timer = setInterval(() => this._simTick(), 100);
	}

	async close() {
		clearInterval(this._timer);
		this._timer = 0;
		try { this._controller?.close(); } catch { /* already closed */ }
		this._controller = null;
		this.readable = null;
		this.writable = null;
	}

	async forget() {}

	_emit(bytes) {
		try { this._controller?.enqueue(bytes); } catch { /* stream closed */ }
	}

	// ── Host -> device command handling ────────────────────────────────────
	_receive(chunk) {
		const merged = new Uint8Array(this._rx.length + chunk.length);
		merged.set(this._rx);
		merged.set(chunk, this._rx.length);
		let i = 0;
		while (i < merged.length) {
			if (merged[i] !== 0xf1) { i++; continue; }
			if (i + 4 > merged.length) break;
			const cmd = merged[i + 1], type = merged[i + 2], len = merged[i + 3];
			if (i + 5 + len > merged.length) break;
			const payload = merged.slice(i + 4, i + 4 + len);
			this._handle(cmd, type, payload);
			i += 5 + len;
		}
		this._rx = merged.slice(i);
	}

	_handle(cmd, type, payload) {
		const s = this.state;
		const view = payload.length >= 4 ? new DataView(payload.buffer, payload.byteOffset, payload.byteLength) : null;
		const f = () => view ? view.getFloat32(0, true) : 0;

		if (cmd === 0xa1) { // GET
			switch (type) {
				case 222: this._emit(packet(222, strPayload("DPS-150"))); break;
				case 223: this._emit(packet(223, strPayload("V1.0 (demo)"))); break;
				case 224: this._emit(packet(224, strPayload("V2.1 (demo)"))); break;
				case 255: this._emit(packet(255, this._allPayload())); break;
			}
			return;
		}
		if (cmd !== 0xb1) return; // SET only below

		if (type === 193) s.setV = f();
		else if (type === 194) s.setI = f();
		else if (type >= 197 && type <= 208) {
			const g = Math.floor((type - 197) / 2);
			s.groups[g][(type - 197) % 2] = f();
		}
		else if (type === 209) s.ovp = f();
		else if (type === 210) s.ocp = f();
		else if (type === 211) s.opp = f();
		else if (type === 212) s.otp = f();
		else if (type === 213) s.lvp = f();
		else if (type === 214) s.brightness = payload[0];
		else if (type === 215) s.volume = payload[0];
		else if (type === 216) {
			const on = payload[0] === 1;
			if (on && !s.metering) { s.capacity = 0; s.energy = 0; }
			s.metering = on;
		}
		else if (type === 219) {
			s.on = payload[0] === 1;
			if (s.on) s.protection = PROT.NONE;
			this._emit(packet(219, new Uint8Array([s.on ? 1 : 0])));
		}
	}

	// ── Physics + telemetry stream ──────────────────────────────────────────
	_simTick() {
		const s = this.state;
		this._tick++;
		const noise = () => 1 + (Math.random() - 0.5) * 0.004;

		if (s.on && s.protection === PROT.NONE) {
			// Resistive load: CV until the current limit is hit, then CC.
			const demandI = s.setV / s.loadOhms;
			if (demandI <= s.setI) {
				s.mode = 1; // CV
				s.outV = s.setV * noise();
				s.outI = demandI * noise();
			} else {
				s.mode = 0; // CC
				s.outI = s.setI * noise();
				s.outV = s.setI * s.loadOhms * noise();
			}
			s.outP = s.outV * s.outI;

			if (s.outV > s.ovp) this._trip(PROT.OVP);
			else if (s.outI > s.ocp) this._trip(PROT.OCP);
			else if (s.outP > s.opp) this._trip(PROT.OPP);

			if (s.metering) {
				const dtH = 0.1 / 3600;
				s.capacity += s.outI * dtH;
				s.energy += s.outP * dtH;
			}
			s.temp = Math.min(90, s.temp + s.outP * 0.0004);
		} else {
			s.outV = 0; s.outI = 0; s.outP = 0;
			s.temp = Math.max(26, s.temp - 0.02);
		}

		this._emit(packet(195, floatPayload(s.outV, s.outI, s.outP)));
		if (this._tick % 5 === 0) {
			this._emit(packet(196, floatPayload(s.temp)));
			this._emit(packet(192, floatPayload(s.inputV * noise())));
		}
		if (this._tick % 20 === 0) {
			this._emit(packet(255, this._allPayload()));
		}
	}

	_trip(prot) {
		const s = this.state;
		s.protection = prot;
		s.on = false;
		this._emit(packet(220, new Uint8Array([prot])));
		this._emit(packet(219, new Uint8Array([0])));
	}

	_allPayload() {
		const s = this.state;
		const data = new Uint8Array(139);
		const view = new DataView(data.buffer);
		view.setFloat32(0, s.inputV, true);
		view.setFloat32(4, s.setV, true);
		view.setFloat32(8, s.setI, true);
		view.setFloat32(12, s.outV, true);
		view.setFloat32(16, s.outI, true);
		view.setFloat32(20, s.outP, true);
		view.setFloat32(24, s.temp, true);
		for (let g = 0; g < 6; g++) {
			view.setFloat32(28 + g * 8, s.groups[g][0], true);
			view.setFloat32(32 + g * 8, s.groups[g][1], true);
		}
		view.setFloat32(76, s.ovp, true);
		view.setFloat32(80, s.ocp, true);
		view.setFloat32(84, s.opp, true);
		view.setFloat32(88, s.otp, true);
		view.setFloat32(92, s.lvp, true);
		data[96] = s.brightness;
		data[97] = s.volume;
		data[98] = s.metering ? 1 : 0;
		view.setFloat32(99, s.capacity, true);
		view.setFloat32(103, s.energy, true);
		data[107] = s.on ? 1 : 0;
		data[108] = s.protection;
		data[109] = s.mode;
		view.setFloat32(111, s.upperV, true);
		view.setFloat32(115, s.upperI, true);
		return data;
	}
}
