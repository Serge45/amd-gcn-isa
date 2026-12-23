export type DataFormatGroup = '32-bit' | '16-bit' | '8-bit' | 'Sub-byte';

export type DataFormatId =
  | 'hex32'
  | 'uint32'
  | 'int32'
  | 'fp32'
  | 'hex16'
  | 'uint16'
  | 'int16'
  | 'fp16'
  | 'bf16'
  | 'hex8'
  | 'uint8'
  | 'int8'
  | 'fp8_e4m3'
  | 'fp8_e4m3fnuz'
  | 'bf8_e5m2'
  | 'bf8_e5m2fnuz'
  | 'fp6_e2m3'
  | 'fp6_e3m2'
  | 'fp4_e2m1'
  | 'int4';

export interface DecodedScalar {
  formatted: string;
  numericValue?: number;
}

export interface DataFormatDescriptor {
  id: DataFormatId;
  label: string;
  group: DataFormatGroup;
  bitWidth: number;
  decode(rawBits: number): DecodedScalar;
}

export interface DecodedElement {
  index: number;
  bitOffset: number;
  byteOffset: number;
  rawBits: number;
  rawHex: string;
  formatted: string;
  numericValue?: number;
}

export type SrdArch = 'gfx9' | 'gfx10' | 'gfx11' | 'gfx12';
export type SrdArchSetting = 'auto' | SrdArch;

export interface SrdField {
  label: string;
  value: string;
}

export interface SrdDecoded {
  arch: SrdArch;
  baseAddress: string;
  stride: number;
  numRecords: number;
  word3Hex: string;
  rawDwords: [string, string, string, string];
  fields: SrdField[];
}

const _f32Buf = new ArrayBuffer(4);
const _f32U32 = new Uint32Array(_f32Buf);
const _f32F32 = new Float32Array(_f32Buf);

function padHex(value: number, bitWidth: number): string {
  const digits = Math.ceil(bitWidth / 4);
  const mask = bitWidth >= 32 ? 0xffffffff : (1 << bitWidth) - 1;
  const unsigned = (value & mask) >>> 0;
  return '0x' + unsigned.toString(16).padStart(digits, '0');
}

function formatFloat(val: number, maxDecimals = 4): string {
  if (Number.isNaN(val)) {
    return 'NaN';
  }
  if (!Number.isFinite(val)) {
    return val > 0 ? '+Inf' : '-Inf';
  }
  if (Object.is(val, -0)) {
    return '-0';
  }
  if (val === 0) {
    return '0';
  }
  const abs = Math.abs(val);
  if (abs >= 1e5 || abs < 1e-4) {
    return val.toExponential(3);
  }
  const fixed = val.toFixed(maxDecimals);
  return fixed.replace(/\.?0+$/, '');
}

function signExtend(value: number, bitWidth: number): number {
  const shift = 32 - bitWidth;
  return (value << shift) >> shift;
}

function decodeFp32(bits: number): DecodedScalar {
  _f32U32[0] = bits >>> 0;
  const val = _f32F32[0];
  return { formatted: formatFloat(val, 6), numericValue: val };
}

function decodeFp16(bits: number): DecodedScalar {
  const sign = (bits >>> 15) & 0x1;
  const exp = (bits >>> 10) & 0x1f;
  const frac = bits & 0x3ff;
  let val: number;
  if (exp === 0) {
    val = (sign ? -1 : 1) * (frac / 1024) * Math.pow(2, -14);
  } else if (exp === 31) {
    val = frac === 0 ? (sign ? -Infinity : Infinity) : NaN;
  } else {
    val = (sign ? -1 : 1) * (1 + frac / 1024) * Math.pow(2, exp - 15);
  }
  return { formatted: formatFloat(val, 5), numericValue: val };
}

function decodeBf16(bits: number): DecodedScalar {
  _f32U32[0] = ((bits & 0xffff) << 16) >>> 0;
  const val = _f32F32[0];
  return { formatted: formatFloat(val, 5), numericValue: val };
}

/**
 * OCP FP8 E4M3FN: 1 sign, 4 exp (bias 7), 3 mantissa.
 * No Inf; 0x7f (+0x7f) and 0xff (-0x7f) are NaN.
 */
function decodeFp8E4M3(bits: number): DecodedScalar {
  const b = bits & 0xff;
  if (b === 0x7f || b === 0xff) {
    return { formatted: 'NaN', numericValue: NaN };
  }
  const sign = (b >>> 7) & 0x1;
  const exp = (b >>> 3) & 0xf;
  const frac = b & 0x7;
  let val: number;
  if (exp === 0) {
    val = (sign ? -1 : 1) * (frac / 8) * Math.pow(2, -6);
  } else {
    val = (sign ? -1 : 1) * (1 + frac / 8) * Math.pow(2, exp - 7);
  }
  return { formatted: formatFloat(val, 4), numericValue: val };
}

/**
 * AMD CDNA3/MI300 FP8 E4M3FNUZ: 1 sign, 4 exp (bias 8), 3 mantissa.
 * No Inf, no negative zero; 0x80 is NaN.
 */
function decodeFp8E4M3Fnuz(bits: number): DecodedScalar {
  const b = bits & 0xff;
  if (b === 0x80) {
    return { formatted: 'NaN', numericValue: NaN };
  }
  if (b === 0x00) {
    return { formatted: '0', numericValue: 0 };
  }
  const sign = (b >>> 7) & 0x1;
  const exp = (b >>> 3) & 0xf;
  const frac = b & 0x7;
  let val: number;
  if (exp === 0) {
    val = (sign ? -1 : 1) * (frac / 8) * Math.pow(2, -7);
  } else {
    val = (sign ? -1 : 1) * (1 + frac / 8) * Math.pow(2, exp - 8);
  }
  return { formatted: formatFloat(val, 4), numericValue: val };
}

/**
 * OCP BF8 E5M2: 1 sign, 5 exp (bias 15), 2 mantissa.
 * exp=31, frac=0 -> +/-Inf; exp=31, frac!=0 -> NaN.
 */
function decodeBf8E5M2(bits: number): DecodedScalar {
  const b = bits & 0xff;
  const sign = (b >>> 7) & 0x1;
  const exp = (b >>> 2) & 0x1f;
  const frac = b & 0x3;
  let val: number;
  if (exp === 0) {
    val = (sign ? -1 : 1) * (frac / 4) * Math.pow(2, -14);
  } else if (exp === 31) {
    val = frac === 0 ? (sign ? -Infinity : Infinity) : NaN;
  } else {
    val = (sign ? -1 : 1) * (1 + frac / 4) * Math.pow(2, exp - 15);
  }
  return { formatted: formatFloat(val, 4), numericValue: val };
}

/**
 * AMD CDNA3/MI300 BF8 E5M2FNUZ: 1 sign, 5 exp (bias 16), 2 mantissa.
 * No Inf, no negative zero; 0x80 is NaN.
 */
function decodeBf8E5M2Fnuz(bits: number): DecodedScalar {
  const b = bits & 0xff;
  if (b === 0x80) {
    return { formatted: 'NaN', numericValue: NaN };
  }
  if (b === 0x00) {
    return { formatted: '0', numericValue: 0 };
  }
  const sign = (b >>> 7) & 0x1;
  const exp = (b >>> 2) & 0x1f;
  const frac = b & 0x3;
  let val: number;
  if (exp === 0) {
    val = (sign ? -1 : 1) * (frac / 4) * Math.pow(2, -15);
  } else {
    val = (sign ? -1 : 1) * (1 + frac / 4) * Math.pow(2, exp - 16);
  }
  return { formatted: formatFloat(val, 4), numericValue: val };
}

/**
 * OCP MX FP6 E2M3: 1 sign, 2 exp (bias 1), 3 mantissa. No Inf/NaN.
 * Range: [-7.5, 7.5].
 */
function decodeFp6E2M3(bits: number): DecodedScalar {
  const b = bits & 0x3f;
  const sign = (b >>> 5) & 0x1;
  const exp = (b >>> 3) & 0x3;
  const frac = b & 0x7;
  let val: number;
  if (exp === 0) {
    val = (sign ? -1 : 1) * (frac / 8); // * 2^(1-1) = 1
  } else {
    val = (sign ? -1 : 1) * (1 + frac / 8) * Math.pow(2, exp - 1);
  }
  return { formatted: formatFloat(val, 4), numericValue: val };
}

/**
 * OCP MX FP6 E3M2: 1 sign, 3 exp (bias 3), 2 mantissa. No Inf/NaN.
 * Range: [-28.0, 28.0].
 */
function decodeFp6E3M2(bits: number): DecodedScalar {
  const b = bits & 0x3f;
  const sign = (b >>> 5) & 0x1;
  const exp = (b >>> 2) & 0x7;
  const frac = b & 0x3;
  let val: number;
  if (exp === 0) {
    val = (sign ? -1 : 1) * (frac / 4) * Math.pow(2, -2);
  } else {
    val = (sign ? -1 : 1) * (1 + frac / 4) * Math.pow(2, exp - 3);
  }
  return { formatted: formatFloat(val, 4), numericValue: val };
}

const FP4_E2M1_MAGNITUDES = [0, 0.5, 1, 1.5, 2, 3, 4, 6];

/**
 * OCP MX FP4 E2M1: 1 sign, 2 exp (bias 1), 1 mantissa. No Inf/NaN.
 * Magnitudes: [0, 0.5, 1, 1.5, 2, 3, 4, 6].
 */
function decodeFp4E2M1(bits: number): DecodedScalar {
  const b = bits & 0xf;
  const sign = (b >>> 3) & 0x1;
  const mag = FP4_E2M1_MAGNITUDES[b & 0x7];
  const val = sign ? -mag : mag;
  return { formatted: formatFloat(val, 2), numericValue: val };
}

export const DATA_FORMATS: readonly DataFormatDescriptor[] = [
  // 32-bit
  {
    id: 'hex32',
    label: 'HEX32',
    group: '32-bit',
    bitWidth: 32,
    decode: (bits) => ({ formatted: padHex(bits, 32), numericValue: bits >>> 0 }),
  },
  {
    id: 'uint32',
    label: 'UINT32',
    group: '32-bit',
    bitWidth: 32,
    decode: (bits) => {
      const v = bits >>> 0;
      return { formatted: v.toString(10), numericValue: v };
    },
  },
  {
    id: 'int32',
    label: 'INT32',
    group: '32-bit',
    bitWidth: 32,
    decode: (bits) => {
      const v = bits | 0;
      return { formatted: v.toString(10), numericValue: v };
    },
  },
  {
    id: 'fp32',
    label: 'FP32',
    group: '32-bit',
    bitWidth: 32,
    decode: decodeFp32,
  },

  // 16-bit
  {
    id: 'hex16',
    label: 'HEX16',
    group: '16-bit',
    bitWidth: 16,
    decode: (bits) => ({ formatted: padHex(bits, 16), numericValue: bits & 0xffff }),
  },
  {
    id: 'uint16',
    label: 'UINT16',
    group: '16-bit',
    bitWidth: 16,
    decode: (bits) => {
      const v = bits & 0xffff;
      return { formatted: v.toString(10), numericValue: v };
    },
  },
  {
    id: 'int16',
    label: 'INT16',
    group: '16-bit',
    bitWidth: 16,
    decode: (bits) => {
      const v = signExtend(bits, 16);
      return { formatted: v.toString(10), numericValue: v };
    },
  },
  {
    id: 'fp16',
    label: 'FP16',
    group: '16-bit',
    bitWidth: 16,
    decode: decodeFp16,
  },
  {
    id: 'bf16',
    label: 'BF16',
    group: '16-bit',
    bitWidth: 16,
    decode: decodeBf16,
  },

  // 8-bit
  {
    id: 'hex8',
    label: 'HEX8',
    group: '8-bit',
    bitWidth: 8,
    decode: (bits) => ({ formatted: padHex(bits, 8), numericValue: bits & 0xff }),
  },
  {
    id: 'uint8',
    label: 'UINT8',
    group: '8-bit',
    bitWidth: 8,
    decode: (bits) => {
      const v = bits & 0xff;
      return { formatted: v.toString(10), numericValue: v };
    },
  },
  {
    id: 'int8',
    label: 'INT8',
    group: '8-bit',
    bitWidth: 8,
    decode: (bits) => {
      const v = signExtend(bits, 8);
      return { formatted: v.toString(10), numericValue: v };
    },
  },
  {
    id: 'fp8_e4m3',
    label: 'FP8 (E4M3)',
    group: '8-bit',
    bitWidth: 8,
    decode: decodeFp8E4M3,
  },
  {
    id: 'fp8_e4m3fnuz',
    label: 'FP8 (E4M3FNUZ)',
    group: '8-bit',
    bitWidth: 8,
    decode: decodeFp8E4M3Fnuz,
  },
  {
    id: 'bf8_e5m2',
    label: 'BF8 (E5M2)',
    group: '8-bit',
    bitWidth: 8,
    decode: decodeBf8E5M2,
  },
  {
    id: 'bf8_e5m2fnuz',
    label: 'BF8 (E5M2FNUZ)',
    group: '8-bit',
    bitWidth: 8,
    decode: decodeBf8E5M2Fnuz,
  },

  // Sub-byte (FP6, FP4, INT4)
  {
    id: 'fp6_e2m3',
    label: 'FP6 (E2M3)',
    group: 'Sub-byte',
    bitWidth: 6,
    decode: decodeFp6E2M3,
  },
  {
    id: 'fp6_e3m2',
    label: 'FP6 (E3M2)',
    group: 'Sub-byte',
    bitWidth: 6,
    decode: decodeFp6E3M2,
  },
  {
    id: 'fp4_e2m1',
    label: 'FP4 (E2M1)',
    group: 'Sub-byte',
    bitWidth: 4,
    decode: decodeFp4E2M1,
  },
  {
    id: 'int4',
    label: 'INT4',
    group: 'Sub-byte',
    bitWidth: 4,
    decode: (bits) => {
      const v = signExtend(bits, 4);
      return { formatted: v.toString(10), numericValue: v };
    },
  },
];

const DATA_FORMAT_MAP = new Map<DataFormatId, DataFormatDescriptor>(
  DATA_FORMATS.map((f) => [f.id, f])
);

export function getDataFormat(id: DataFormatId): DataFormatDescriptor {
  const fmt = DATA_FORMAT_MAP.get(id);
  if (!fmt) {
    throw new Error(`Unknown data format: ${id}`);
  }
  return fmt;
}

/**
 * Extracts `bitWidth` (1..32) bits starting at `bitOffset` in little-endian bit order.
 */
export function extractBitsLE(
  bytes: Uint8Array,
  bitOffset: number,
  bitWidth: number
): number {
  let result = 0;
  let bitsCollected = 0;
  let currentBit = bitOffset;

  while (bitsCollected < bitWidth) {
    const byteIdx = Math.floor(currentBit / 8);
    if (byteIdx >= bytes.length) {
      break;
    }
    const bitInByte = currentBit % 8;
    const take = Math.min(8 - bitInByte, bitWidth - bitsCollected);
    const mask = (1 << take) - 1;
    const chunk = (bytes[byteIdx] >>> bitInByte) & mask;
    result |= chunk << bitsCollected;
    bitsCollected += take;
    currentBit += take;
  }

  return result >>> 0;
}

/**
 * Decodes a raw byte buffer into an array of formatted elements using the requested format descriptor.
 */
export function decodeMemory(
  bytes: Uint8Array,
  formatId: DataFormatId
): DecodedElement[] {
  const fmt = getDataFormat(formatId);
  const totalBits = bytes.length * 8;
  const count = Math.floor(totalBits / fmt.bitWidth);
  const elements: DecodedElement[] = new Array(count);

  for (let i = 0; i < count; i++) {
    const bitOffset = i * fmt.bitWidth;
    const rawBits = extractBitsLE(bytes, bitOffset, fmt.bitWidth);
    const decoded = fmt.decode(rawBits);
    elements[i] = {
      index: i,
      bitOffset,
      byteOffset: Math.floor(bitOffset / 8),
      rawBits,
      rawHex: padHex(rawBits, fmt.bitWidth),
      formatted: decoded.formatted,
      numericValue: decoded.numericValue,
    };
  }

  return elements;
}

/**
 * Returns a boolean mask indicating which elements changed rawBits compared to `prev`.
 */
export function diffDecodedElements(
  prev: readonly DecodedElement[] | undefined,
  curr: readonly DecodedElement[]
): boolean[] {
  if (!prev || prev.length === 0) {
    return curr.map(() => false);
  }
  return curr.map((el, i) => (i < prev.length ? el.rawBits !== prev[i].rawBits : true));
}

const DST_SEL_NAMES = ['0', '1', 'X', 'Y', 'Z', 'W', 'R', 'R'];
const GFX9_ELEMENT_SIZES = [2, 4, 8, 16];
const INDEX_STRIDES = [8, 16, 32, 64];
const OOB_SELECT_NAMES = [
  'Structured+Offset',
  'Structured',
  'Disabled',
  'Complete',
];

/**
 * Maps a target/architecture string (e.g. from `rocgdb`'s `show architecture`,
 * such as `"amdgcn:gfx90a"`) to an SRD descriptor layout family.
 */
export function detectSrdArchFromTarget(targetStr: string): SrdArch | undefined {
  const s = targetStr.toLowerCase();
  if (/gfx12\d*|rdna\s*4/.test(s)) {
    return 'gfx12';
  }
  if (/gfx11\d*|rdna\s*3/.test(s)) {
    return 'gfx11';
  }
  if (/gfx10\d*|rdna\s*[12]/.test(s)) {
    return 'gfx10';
  }
  if (/gfx9\d*|cdna\s*\d*/.test(s)) {
    return 'gfx9';
  }
  return undefined;
}

/**
 * Decodes an AMD Buffer Resource Descriptor (SRD / V# / 4 consecutive SGPRs)
 * using the architecture-specific layout for GFX9/CDNA, GFX10/RDNA1-2,
 * GFX11/RDNA3, or GFX12/RDNA4.
 */
export function decodeSrd(
  dwords: [number, number, number, number],
  arch: SrdArch = 'gfx9'
): SrdDecoded {
  const w0 = dwords[0] >>> 0;
  const w1 = dwords[1] >>> 0;
  const w2 = dwords[2] >>> 0;
  const w3 = dwords[3] >>> 0;

  // 48-bit base address: bits [47:0] = w0 | ((w1 & 0xffff) << 32)
  const baseLo = BigInt(w0);
  const baseHi = BigInt(w1 & 0xffff);
  const baseAddr = baseLo | (baseHi << 32n);

  // 14-bit stride: w1 bits [29:16]
  const stride = (w1 >>> 16) & 0x3fff;

  // Word 2: num_records
  const numRecords = w2;

  // Common Word 3 fields
  const dstSelX = DST_SEL_NAMES[w3 & 0x7];
  const dstSelY = DST_SEL_NAMES[(w3 >>> 3) & 0x7];
  const dstSelZ = DST_SEL_NAMES[(w3 >>> 6) & 0x7];
  const dstSelW = DST_SEL_NAMES[(w3 >>> 9) & 0x7];
  const dstSel = `${dstSelX},${dstSelY},${dstSelZ},${dstSelW}`;
  const indexStrideIdx = (w3 >>> 21) & 0x3;
  const addTidEnable = ((w3 >>> 23) & 0x1) === 1;
  const typeField = (w3 >>> 30) & 0x3;

  const fields: SrdField[] = [];

  if (arch === 'gfx9') {
    const cacheSwizzle = (w1 >>> 30) & 0x1;
    const swizzleEnable = (w1 >>> 31) & 0x1;
    const numFormat = (w3 >>> 12) & 0x7;
    const dataFormat = (w3 >>> 15) & 0xf;
    const elemSizeIdx = (w3 >>> 19) & 0x3;
    const atc = (w3 >>> 24) & 0x1;
    const mtype = (w3 >>> 27) & 0x7;

    fields.push(
      { label: 'CACHE_SWIZZLE', value: String(cacheSwizzle) },
      { label: 'SWIZZLE_ENABLE', value: String(swizzleEnable) },
      { label: 'DST_SEL', value: dstSel },
      { label: 'NUM_FORMAT', value: String(numFormat) },
      { label: 'DATA_FORMAT', value: String(dataFormat) },
      { label: 'ELEMENT_SIZE', value: `${elemSizeIdx} (${GFX9_ELEMENT_SIZES[elemSizeIdx]}B)` },
      { label: 'INDEX_STRIDE', value: `${indexStrideIdx} (${INDEX_STRIDES[indexStrideIdx]})` },
      { label: 'ADD_TID_ENABLE', value: addTidEnable ? '1 (true)' : '0 (false)' },
      { label: 'ATC', value: String(atc) },
      { label: 'MTYPE', value: String(mtype) },
      { label: 'TYPE', value: String(typeField) }
    );
  } else {
    // GFX10 (RDNA1-2), GFX11 (RDNA3/3.5), GFX12 (RDNA4)
    const swizzleEnable = (w1 >>> 30) & 0x1;
    const format = (w3 >>> 12) & 0x7f;
    const oobSelect = (w3 >>> 28) & 0x3;

    fields.push({ label: 'SWIZZLE_ENABLE', value: String(swizzleEnable) });
    if (arch === 'gfx10') {
      const cacheSwizzle = (w1 >>> 31) & 0x1;
      fields.push({ label: 'CACHE_SWIZZLE', value: String(cacheSwizzle) });
    }
    fields.push(
      { label: 'DST_SEL', value: dstSel },
      { label: 'FORMAT', value: `${format} (0x${format.toString(16)})` },
      { label: 'INDEX_STRIDE', value: `${indexStrideIdx} (${INDEX_STRIDES[indexStrideIdx]})` },
      { label: 'ADD_TID_ENABLE', value: addTidEnable ? '1 (true)' : '0 (false)' }
    );
    if (arch === 'gfx10') {
      const resourceLevel = (w3 >>> 24) & 0x1;
      fields.push({ label: 'RESOURCE_LEVEL', value: String(resourceLevel) });
    }
    fields.push(
      { label: 'OOB_SELECT', value: `${oobSelect} (${OOB_SELECT_NAMES[oobSelect]})` },
      { label: 'TYPE', value: String(typeField) }
    );
  }

  return {
    arch,
    baseAddress: '0x' + baseAddr.toString(16),
    stride,
    numRecords,
    word3Hex: padHex(w3, 32),
    rawDwords: [
      padHex(w0, 32),
      padHex(w1, 32),
      padHex(w2, 32),
      padHex(w3, 32),
    ],
    fields,
  };
}
