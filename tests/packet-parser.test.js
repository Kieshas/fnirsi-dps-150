import { describe, it, expect, beforeEach, vi } from 'vitest';
import { PacketParser } from '../dps-150.js';
import { createFloatResponsePacket, createResponsePacket } from './helpers/packet.js';

describe('PacketParser', () => {
  let packets;
  let parser;

  beforeEach(() => {
    packets = [];
    parser = new PacketParser((type, payload) => packets.push({ type, payload }));
  });

  it('parses a complete packet in a single chunk', () => {
    parser.push(createFloatResponsePacket(192, 12.5));
    expect(packets).toHaveLength(1);
    expect(packets[0].type).toBe(192);
    const view = new DataView(packets[0].payload.buffer);
    expect(view.getFloat32(0, true)).toBeCloseTo(12.5, 5);
  });

  it('parses a packet delivered byte-by-byte', () => {
    const packet = createFloatResponsePacket(196, 25.5);
    for (const byte of packet) parser.push(new Uint8Array([byte]));
    expect(packets).toHaveLength(1);
    expect(packets[0].type).toBe(196);
  });

  it('parses multiple packets in one chunk', () => {
    const a = createFloatResponsePacket(192, 15.0);
    const b = createFloatResponsePacket(196, 25.5);
    const merged = new Uint8Array([...a, ...b]);
    parser.push(merged);
    expect(packets.map(p => p.type)).toEqual([192, 196]);
  });

  it('skips garbage bytes between packets', () => {
    const a = createFloatResponsePacket(192, 5.0);
    const b = createFloatResponsePacket(196, 30.0);
    parser.push(new Uint8Array([0x00, 0xff, 0x42, ...a, 0x13, 0x37, ...b, 0x99]));
    expect(packets.map(p => p.type)).toEqual([192, 196]);
  });

  it('resynchronizes after a corrupted packet without losing the next one', () => {
    const bad = createFloatResponsePacket(192, 12.5);
    bad[bad.length - 1] ^= 0xff; // corrupt checksum
    const good = createFloatResponsePacket(196, 30.0);
    parser.push(new Uint8Array([...bad, ...good]));
    expect(packets).toHaveLength(1);
    expect(packets[0].type).toBe(196);
  });

  it('handles a packet split across the header boundary', () => {
    const packet = createFloatResponsePacket(217, 1.25);
    parser.push(packet.slice(0, 3)); // header + command + type only
    expect(packets).toHaveLength(0);
    parser.push(packet.slice(3));
    expect(packets).toHaveLength(1);
    expect(packets[0].type).toBe(217);
  });

  it('parses zero-length payload packets', () => {
    parser.push(createResponsePacket(219, new Uint8Array(0)));
    expect(packets).toHaveLength(1);
    expect(packets[0].payload).toHaveLength(0);
  });

  it('caps its buffer under a garbage flood', () => {
    // 10x the max buffer of pure garbage must not throw or grow memory.
    for (let i = 0; i < 10; i++) {
      parser.push(new Uint8Array(PacketParser.MAX_BUFFER).fill(0x55));
    }
    expect(parser._len).toBeLessThanOrEqual(PacketParser.MAX_BUFFER);
    // And a valid packet afterwards still parses.
    parser.push(createFloatResponsePacket(192, 3.3));
    expect(packets).toHaveLength(1);
  });

  it('recovers when a valid packet follows a truncated one after the flood cap', () => {
    // A lone header byte held in the buffer must not block future parsing.
    parser.push(new Uint8Array([0xf0]));
    parser.push(new Uint8Array([0xa1]));
    const packet = createFloatResponsePacket(196, 42.0);
    // Complete the partial header into nonsense, then send a real packet.
    parser.push(new Uint8Array([0x05, 0x00, 0xff, ...packet]));
    expect(packets.some(p => p.type === 196)).toBe(true);
  });
});
