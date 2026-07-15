import { describe, it, expect } from 'vitest';
import { SampleBuffer } from '../ring-buffer.js';

describe('SampleBuffer', () => {
  it('stores and retrieves samples in order', () => {
    const buf = new SampleBuffer(10);
    buf.push(1000, 5.0, 1.0, 5.0);
    buf.push(1100, 5.1, 1.1, 5.61);
    expect(buf.count).toBe(2);
    expect(buf.timeAt(0)).toBe(1000);
    expect(buf.vAt(1)).toBeCloseTo(5.1, 5);
    expect(buf.iAt(0)).toBeCloseTo(1.0, 5);
    expect(buf.pAt(1)).toBeCloseTo(5.61, 5);
  });

  it('overwrites oldest samples when full', () => {
    const buf = new SampleBuffer(3);
    for (let k = 0; k < 5; k++) buf.push(k, k * 10, 0, 0);
    expect(buf.count).toBe(3);
    expect(buf.timeAt(0)).toBe(2); // samples 0 and 1 evicted
    expect(buf.timeAt(2)).toBe(4);
    expect(buf.vAt(0)).toBe(20);
  });

  it('last() returns the newest sample and null when empty', () => {
    const buf = new SampleBuffer(4);
    expect(buf.last()).toBeNull();
    buf.push(1, 1, 2, 3);
    buf.push(2, 4, 5, 6);
    expect(buf.last()).toEqual({ t: 2, v: 4, i: 5, p: 6 });
  });

  it('clear() empties the buffer', () => {
    const buf = new SampleBuffer(4);
    buf.push(1, 1, 1, 1);
    buf.clear();
    expect(buf.count).toBe(0);
    expect(buf.last()).toBeNull();
  });

  it('indexOfTime performs a lower-bound search', () => {
    const buf = new SampleBuffer(16);
    for (const t of [100, 200, 300, 400]) buf.push(t, 0, 0, 0);
    expect(buf.indexOfTime(50)).toBe(0);
    expect(buf.indexOfTime(200)).toBe(1);
    expect(buf.indexOfTime(250)).toBe(2);
    expect(buf.indexOfTime(400)).toBe(3);
    expect(buf.indexOfTime(500)).toBe(4); // past the end
  });

  it('indexOfTime works after wraparound', () => {
    const buf = new SampleBuffer(4);
    for (const t of [1, 2, 3, 4, 5, 6]) buf.push(t, 0, 0, 0);
    // Buffer now holds times [3, 4, 5, 6]
    expect(buf.indexOfTime(3)).toBe(0);
    expect(buf.indexOfTime(5)).toBe(2);
  });

  it('computes stats over an index range', () => {
    const buf = new SampleBuffer(8);
    buf.push(1, 1.0, 10, 100);
    buf.push(2, 2.0, 20, 200);
    buf.push(3, 3.0, 30, 300);
    const v = buf.stats('v', 0, 3);
    expect(v.min).toBeCloseTo(1.0, 5);
    expect(v.max).toBeCloseTo(3.0, 5);
    expect(v.avg).toBeCloseTo(2.0, 5);
    expect(v.n).toBe(3);
    const i = buf.stats('i', 1, 3);
    expect(i.min).toBeCloseTo(20, 5);
    expect(i.avg).toBeCloseTo(25, 5);
  });

  it('stats returns null for an empty range', () => {
    const buf = new SampleBuffer(4);
    buf.push(1, 1, 1, 1);
    expect(buf.stats('v', 1, 1)).toBeNull();
    expect(buf.stats('v', 5, 9)).toBeNull();
  });

  it('handles sustained pushes without growing (leak regression)', () => {
    const buf = new SampleBuffer(100);
    for (let k = 0; k < 100000; k++) buf.push(k, k, k, k);
    expect(buf.count).toBe(100);
    expect(buf.timeAt(99)).toBe(99999);
    expect(buf.timeAt(0)).toBe(99900);
  });
});
