import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  DATA_FORMATS,
  decodeMemory,
  decodeSrd,
  detectSrdArchFromTarget,
  diffDecodedElements,
  extractBitsLE,
  getDataFormat,
} from '../src/memoryDecoder';

function bytesFromU32(values: number[]): Uint8Array {
  const buf = new ArrayBuffer(values.length * 4);
  const view = new DataView(buf);
  values.forEach((v, i) => view.setUint32(i * 4, v >>> 0, true));
  return new Uint8Array(buf);
}

describe('memoryDecoder', () => {
  it('registers all expected formats including fp8, bf8, int8, fp6, and fp4', () => {
    const ids = new Set(DATA_FORMATS.map((f) => f.id));
    for (const required of [
      'hex32',
      'uint32',
      'int32',
      'fp32',
      'fp16',
      'bf16',
      'int8',
      'fp8_e4m3',
      'fp8_e4m3fnuz',
      'bf8_e5m2',
      'bf8_e5m2fnuz',
      'fp6_e2m3',
      'fp6_e3m2',
      'fp4_e2m1',
      'int4',
    ]) {
      assert.ok(ids.has(required as never), `Missing format ${required}`);
    }
    assert.equal(getDataFormat('fp6_e2m3').bitWidth, 6);
    assert.equal(getDataFormat('fp4_e2m1').bitWidth, 4);
  });

  it('decodes 32-bit and 16-bit floating-point formats accurately', () => {
    // 1.0f = 0x3f800000, -2.5f = 0xc0200000
    const fp32 = decodeMemory(bytesFromU32([0x3f800000, 0xc0200000]), 'fp32');
    assert.equal(fp32[0].formatted, '1');
    assert.equal(fp32[1].formatted, '-2.5');

    // FP16: 1.0 = 0x3c00, -0.5 = 0xb800, +Inf = 0x7c00, NaN = 0x7e00
    const fp16 = decodeMemory(
      new Uint8Array([0x00, 0x3c, 0x00, 0xb8, 0x00, 0x7c, 0x00, 0x7e]),
      'fp16'
    );
    assert.equal(fp16[0].formatted, '1');
    assert.equal(fp16[1].formatted, '-0.5');
    assert.equal(fp16[2].formatted, '+Inf');
    assert.equal(fp16[3].formatted, 'NaN');

    // BF16: 1.0 = 0x3f80, -3.0 = 0xc040
    const bf16 = decodeMemory(new Uint8Array([0x80, 0x3f, 0x40, 0xc0]), 'bf16');
    assert.equal(bf16[0].formatted, '1');
    assert.equal(bf16[1].formatted, '-3');
  });

  it('decodes int8, FP8 (E4M3 / E4M3FNUZ), and BF8 (E5M2 / E5M2FNUZ)', () => {
    const int8 = decodeMemory(new Uint8Array([0x00, 0x7f, 0x80, 0xff]), 'int8');
    assert.deepEqual(
      int8.map((e) => e.formatted),
      ['0', '127', '-128', '-1']
    );

    // FP8 E4M3FN (bias 7): 0x38 = 1.0, 0x40 = 2.0, 0x7e = 448, 0x7f = NaN, 0xff = NaN
    const e4m3 = decodeMemory(
      new Uint8Array([0x38, 0x40, 0x7e, 0x7f, 0xff]),
      'fp8_e4m3'
    );
    assert.deepEqual(
      e4m3.map((e) => e.formatted),
      ['1', '2', '448', 'NaN', 'NaN']
    );

    // FP8 E4M3FNUZ (bias 8): 0x40 = 1.0, 0x80 = NaN, 0x00 = 0
    const e4m3fnuz = decodeMemory(new Uint8Array([0x40, 0x80, 0x00]), 'fp8_e4m3fnuz');
    assert.deepEqual(
      e4m3fnuz.map((e) => e.formatted),
      ['1', 'NaN', '0']
    );

    // BF8 E5M2 (bias 15): 0x3c = 1.0, 0x7c = +Inf, 0xfc = -Inf, 0x7d = NaN
    const e5m2 = decodeMemory(
      new Uint8Array([0x3c, 0x7c, 0xfc, 0x7d]),
      'bf8_e5m2'
    );
    assert.deepEqual(
      e5m2.map((e) => e.formatted),
      ['1', '+Inf', '-Inf', 'NaN']
    );

    // BF8 E5M2FNUZ (bias 16): 0x40 = 1.0, 0x80 = NaN
    const e5m2fnuz = decodeMemory(new Uint8Array([0x40, 0x80]), 'bf8_e5m2fnuz');
    assert.deepEqual(
      e5m2fnuz.map((e) => e.formatted),
      ['1', 'NaN']
    );
  });

  it('unpacks and decodes sub-byte FP6 (E2M3 / E3M2), FP4 (E2M1), and INT4', () => {
    // Pack four 6-bit values into 3 bytes (24 bits), LE bitstream:
    // v0 = 0b001000 (1.0 in E2M3), v1 = 0b011111 (7.5 max in E2M3),
    // v2 = 0b111111 (-7.5 in E2M3), v3 = 0b000000 (0.0 in E2M3)
    const packed =
      (0b001000) | (0b011111 << 6) | (0b111111 << 12) | (0b000000 << 18);
    const b6 = new Uint8Array([
      packed & 0xff,
      (packed >>> 8) & 0xff,
      (packed >>> 16) & 0xff,
    ]);
    assert.equal(extractBitsLE(b6, 6, 6), 0b011111);

    const fp6e2m3 = decodeMemory(b6, 'fp6_e2m3');
    assert.equal(fp6e2m3.length, 4);
    assert.deepEqual(
      fp6e2m3.map((e) => e.formatted),
      ['1', '7.5', '-7.5', '0']
    );

    // E3M2: 0b001100 (exp=3, frac=0 -> 1.0), 0b011111 (exp=7, frac=3 -> 28.0), 0b111111 (-28.0), 0b000000 (0)
    const packedE3M2 =
      (0b001100) | (0b011111 << 6) | (0b111111 << 12) | (0b000000 << 18);
    const fp6e3m2 = decodeMemory(
      new Uint8Array([
        packedE3M2 & 0xff,
        (packedE3M2 >>> 8) & 0xff,
        (packedE3M2 >>> 16) & 0xff,
      ]),
      'fp6_e3m2'
    );
    assert.deepEqual(
      fp6e3m2.map((e) => e.formatted),
      ['1', '28', '-28', '0']
    );

    // FP4 E2M1 low-nibble first: [0x2 (1), 0x7 (6), 0xf (-6), 0x9 (-0.5)]
    const fp4 = decodeMemory(new Uint8Array([0x72, 0x9f]), 'fp4_e2m1');
    assert.deepEqual(
      fp4.map((e) => e.formatted),
      ['1', '6', '-6', '-0.5']
    );

    // INT4 low-nibble first: [0x7 (7), 0x8 (-8), 0xf (-1), 0x0 (0)]
    const int4 = decodeMemory(new Uint8Array([0x87, 0x0f]), 'int4');
    assert.deepEqual(
      int4.map((e) => e.formatted),
      ['7', '-8', '-1', '0']
    );
  });

  it('computes Step Diff masks and decodes SRD descriptors', () => {
    const a = decodeMemory(bytesFromU32([1, 2, 3]), 'uint32');
    const b = decodeMemory(bytesFromU32([1, 9, 3]), 'uint32');
    assert.deepEqual(diffDecodedElements(undefined, a), [false, false, false]);
    assert.deepEqual(diffDecodedElements(a, b), [false, true, false]);

    // Base = 0x00007ffb_e5800000, stride = 16, numRecords = 1024
    assert.equal(detectSrdArchFromTarget('amdgcn:gfx90a'), 'gfx9');
    assert.equal(detectSrdArchFromTarget('amdgcn:gfx1030'), 'gfx10');
    assert.equal(detectSrdArchFromTarget('amdgcn:gfx1100'), 'gfx11');
    assert.equal(detectSrdArchFromTarget('amdgcn:gfx1201'), 'gfx12');

    // GFX9 layout: w1 bit31 = SWIZZLE_ENABLE, w3 has NUM_FORMAT & DATA_FORMAT & MTYPE
    const w1Gfx9 = (1 << 31) | (16 << 16) | 0x7ffb;
    const w3Gfx9 = (2 << 12) | (4 << 15) | (1 << 19) | (3 << 27);
    const srd9 = decodeSrd([0xe5800000, w1Gfx9, 1024, w3Gfx9], 'gfx9');
    assert.equal(srd9.arch, 'gfx9');
    assert.equal(srd9.baseAddress, '0x7ffbe5800000');
    assert.equal(srd9.stride, 16);
    assert.equal(srd9.numRecords, 1024);
    const f9 = new Map(srd9.fields.map((f) => [f.label, f.value]));
    assert.equal(f9.get('SWIZZLE_ENABLE'), '1');
    assert.equal(f9.get('CACHE_SWIZZLE'), '0');
    assert.equal(f9.get('NUM_FORMAT'), '2');
    assert.equal(f9.get('DATA_FORMAT'), '4');
    assert.equal(f9.get('ELEMENT_SIZE'), '1 (4B)');
    assert.equal(f9.get('MTYPE'), '3');

    // GFX10/11/12 layout: w1 bit30 = SWIZZLE_ENABLE, w3 has unified FORMAT & OOB_SELECT
    const w1Rdna = (1 << 30) | (16 << 16) | 0x7ffb;
    const w3Rdna = (0x24 << 12) | (2 << 28);
    const srd11 = decodeSrd([0xe5800000, w1Rdna, 1024, w3Rdna], 'gfx11');
    assert.equal(srd11.arch, 'gfx11');
    const f11 = new Map(srd11.fields.map((f) => [f.label, f.value]));
    assert.equal(f11.get('SWIZZLE_ENABLE'), '1');
    assert.equal(f11.get('FORMAT'), '36 (0x24)');
    assert.equal(f11.get('OOB_SELECT'), '2 (Disabled)');
    assert.equal(f11.has('NUM_FORMAT'), false);
    assert.equal(f11.has('CACHE_SWIZZLE'), false);

    const srd10 = decodeSrd([0xe5800000, w1Rdna | (1 << 31), 1024, w3Rdna | (1 << 24)], 'gfx10');
    const f10 = new Map(srd10.fields.map((f) => [f.label, f.value]));
    assert.equal(f10.get('CACHE_SWIZZLE'), '1');
    assert.equal(f10.get('RESOURCE_LEVEL'), '1');

    const srd12 = decodeSrd([0xe5800000, w1Rdna, 1024, w3Rdna], 'gfx12');
    assert.equal(srd12.arch, 'gfx12');
    const f12 = new Map(srd12.fields.map((f) => [f.label, f.value]));
    assert.equal(f12.get('OOB_SELECT'), '2 (Disabled)');
    assert.equal(f12.has('RESOURCE_LEVEL'), false);
  });
});
