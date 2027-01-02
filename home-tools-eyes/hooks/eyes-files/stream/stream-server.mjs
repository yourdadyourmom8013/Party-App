// server/stream-server.mjs
import { createServer } from "node:http";
import { mkdirSync as mkdirSync3 } from "node:fs";
import { tmpdir } from "node:os";
import { join as join4 } from "node:path";
import { fileURLToPath } from "node:url";

// src/config.js
var APP_VERSION = "3.6.0";

// server/push-core.mjs
import { createHash } from "node:crypto";

// ../../boyband-340/src/node_modules/@noble/hashes/utils.js
/*! noble-hashes - MIT License (c) 2022 Paul Miller (paulmillr.com) */
function isBytes(a) {
  return a instanceof Uint8Array || ArrayBuffer.isView(a) && a.constructor.name === "Uint8Array";
}
function anumber(n, title = "") {
  if (!Number.isSafeInteger(n) || n < 0) {
    const prefix = title && `"${title}" `;
    throw new Error(`${prefix}expected integer >= 0, got ${n}`);
  }
}
function abytes(value, length, title = "") {
  const bytes = isBytes(value);
  const len = value?.length;
  const needsLen = length !== void 0;
  if (!bytes || needsLen && len !== length) {
    const prefix = title && `"${title}" `;
    const ofLen = needsLen ? ` of length ${length}` : "";
    const got = bytes ? `length=${len}` : `type=${typeof value}`;
    throw new Error(prefix + "expected Uint8Array" + ofLen + ", got " + got);
  }
  return value;
}
function aexists(instance, checkFinished = true) {
  if (instance.destroyed)
    throw new Error("Hash instance has been destroyed");
  if (checkFinished && instance.finished)
    throw new Error("Hash#digest() has already been called");
}
function aoutput(out, instance) {
  abytes(out, void 0, "digestInto() output");
  const min = instance.outputLen;
  if (out.length < min) {
    throw new Error('"digestInto() output" expected to be of length >=' + min);
  }
}
function clean(...arrays) {
  for (let i2 = 0; i2 < arrays.length; i2++) {
    arrays[i2].fill(0);
  }
}
function createView(arr) {
  return new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
}
function rotr(word, shift) {
  return word << 32 - shift | word >>> shift;
}
var hasHexBuiltin = /* @__PURE__ */ (() => (
  // @ts-ignore
  typeof Uint8Array.from([]).toHex === "function" && typeof Uint8Array.fromHex === "function"
))();
var hexes = /* @__PURE__ */ Array.from({ length: 256 }, (_, i2) => i2.toString(16).padStart(2, "0"));
function bytesToHex(bytes) {
  abytes(bytes);
  if (hasHexBuiltin)
    return bytes.toHex();
  let hex = "";
  for (let i2 = 0; i2 < bytes.length; i2++) {
    hex += hexes[bytes[i2]];
  }
  return hex;
}
var asciis = { _0: 48, _9: 57, A: 65, F: 70, a: 97, f: 102 };
function asciiToBase16(ch) {
  if (ch >= asciis._0 && ch <= asciis._9)
    return ch - asciis._0;
  if (ch >= asciis.A && ch <= asciis.F)
    return ch - (asciis.A - 10);
  if (ch >= asciis.a && ch <= asciis.f)
    return ch - (asciis.a - 10);
  return;
}
function hexToBytes(hex) {
  if (typeof hex !== "string")
    throw new Error("hex string expected, got " + typeof hex);
  if (hasHexBuiltin)
    return Uint8Array.fromHex(hex);
  const hl = hex.length;
  const al = hl / 2;
  if (hl % 2)
    throw new Error("hex string expected, got unpadded hex of length " + hl);
  const array = new Uint8Array(al);
  for (let ai = 0, hi = 0; ai < al; ai++, hi += 2) {
    const n1 = asciiToBase16(hex.charCodeAt(hi));
    const n2 = asciiToBase16(hex.charCodeAt(hi + 1));
    if (n1 === void 0 || n2 === void 0) {
      const char = hex[hi] + hex[hi + 1];
      throw new Error('hex string expected, got non-hex character "' + char + '" at index ' + hi);
    }
    array[ai] = n1 * 16 + n2;
  }
  return array;
}
function concatBytes(...arrays) {
  let sum = 0;
  for (let i2 = 0; i2 < arrays.length; i2++) {
    const a = arrays[i2];
    abytes(a);
    sum += a.length;
  }
  const res = new Uint8Array(sum);
  for (let i2 = 0, pad = 0; i2 < arrays.length; i2++) {
    const a = arrays[i2];
    res.set(a, pad);
    pad += a.length;
  }
  return res;
}
function createHasher(hashCons, info = {}) {
  const hashC = (msg, opts) => hashCons(opts).update(msg).digest();
  const tmp = hashCons(void 0);
  hashC.outputLen = tmp.outputLen;
  hashC.blockLen = tmp.blockLen;
  hashC.create = (opts) => hashCons(opts);
  Object.assign(hashC, info);
  return Object.freeze(hashC);
}
function randomBytes(bytesLength = 32) {
  const cr = typeof globalThis === "object" ? globalThis.crypto : null;
  if (typeof cr?.getRandomValues !== "function")
    throw new Error("crypto.getRandomValues must be defined");
  return cr.getRandomValues(new Uint8Array(bytesLength));
}
var oidNist = (suffix) => ({
  oid: Uint8Array.from([6, 9, 96, 134, 72, 1, 101, 3, 4, 2, suffix])
});

// ../../boyband-340/src/node_modules/@noble/hashes/_md.js
function Chi(a, b, c) {
  return a & b ^ ~a & c;
}
function Maj(a, b, c) {
  return a & b ^ a & c ^ b & c;
}
var HashMD = class {
  blockLen;
  outputLen;
  padOffset;
  isLE;
  // For partial updates less than block size
  buffer;
  view;
  finished = false;
  length = 0;
  pos = 0;
  destroyed = false;
  constructor(blockLen, outputLen, padOffset, isLE) {
    this.blockLen = blockLen;
    this.outputLen = outputLen;
    this.padOffset = padOffset;
    this.isLE = isLE;
    this.buffer = new Uint8Array(blockLen);
    this.view = createView(this.buffer);
  }
  update(data) {
    aexists(this);
    abytes(data);
    const { view, buffer, blockLen } = this;
    const len = data.length;
    for (let pos = 0; pos < len; ) {
      const take = Math.min(blockLen - this.pos, len - pos);
      if (take === blockLen) {
        const dataView = createView(data);
        for (; blockLen <= len - pos; pos += blockLen)
          this.process(dataView, pos);
        continue;
      }
      buffer.set(data.subarray(pos, pos + take), this.pos);
      this.pos += take;
      pos += take;
      if (this.pos === blockLen) {
        this.process(view, 0);
        this.pos = 0;
      }
    }
    this.length += data.length;
    this.roundClean();
    return this;
  }
  digestInto(out) {
    aexists(this);
    aoutput(out, this);
    this.finished = true;
    const { buffer, view, blockLen, isLE } = this;
    let { pos } = this;
    buffer[pos++] = 128;
    clean(this.buffer.subarray(pos));
    if (this.padOffset > blockLen - pos) {
      this.process(view, 0);
      pos = 0;
    }
    for (let i2 = pos; i2 < blockLen; i2++)
      buffer[i2] = 0;
    view.setBigUint64(blockLen - 8, BigInt(this.length * 8), isLE);
    this.process(view, 0);
    const oview = createView(out);
    const len = this.outputLen;
    if (len % 4)
      throw new Error("_sha2: outputLen must be aligned to 32bit");
    const outLen = len / 4;
    const state = this.get();
    if (outLen > state.length)
      throw new Error("_sha2: outputLen bigger than state");
    for (let i2 = 0; i2 < outLen; i2++)
      oview.setUint32(4 * i2, state[i2], isLE);
  }
  digest() {
    const { buffer, outputLen } = this;
    this.digestInto(buffer);
    const res = buffer.slice(0, outputLen);
    this.destroy();
    return res;
  }
  _cloneInto(to) {
    to ||= new this.constructor();
    to.set(...this.get());
    const { blockLen, buffer, length, finished, destroyed, pos } = this;
    to.destroyed = destroyed;
    to.finished = finished;
    to.length = length;
    to.pos = pos;
    if (length % blockLen)
      to.buffer.set(buffer);
    return to;
  }
  clone() {
    return this._cloneInto();
  }
};
var SHA256_IV = /* @__PURE__ */ Uint32Array.from([
  1779033703,
  3144134277,
  1013904242,
  2773480762,
  1359893119,
  2600822924,
  528734635,
  1541459225
]);

// ../../boyband-340/src/node_modules/@noble/hashes/sha2.js
var SHA256_K = /* @__PURE__ */ Uint32Array.from([
  1116352408,
  1899447441,
  3049323471,
  3921009573,
  961987163,
  1508970993,
  2453635748,
  2870763221,
  3624381080,
  310598401,
  607225278,
  1426881987,
  1925078388,
  2162078206,
  2614888103,
  3248222580,
  3835390401,
  4022224774,
  264347078,
  604807628,
  770255983,
  1249150122,
  1555081692,
  1996064986,
  2554220882,
  2821834349,
  2952996808,
  3210313671,
  3336571891,
  3584528711,
  113926993,
  338241895,
  666307205,
  773529912,
  1294757372,
  1396182291,
  1695183700,
  1986661051,
  2177026350,
  2456956037,
  2730485921,
  2820302411,
  3259730800,
  3345764771,
  3516065817,
  3600352804,
  4094571909,
  275423344,
  430227734,
  506948616,
  659060556,
  883997877,
  958139571,
  1322822218,
  1537002063,
  1747873779,
  1955562222,
  2024104815,
  2227730452,
  2361852424,
  2428436474,
  2756734187,
  3204031479,
  3329325298
]);
var SHA256_W = /* @__PURE__ */ new Uint32Array(64);
var SHA2_32B = class extends HashMD {
  constructor(outputLen) {
    super(64, outputLen, 8, false);
  }
  get() {
    const { A, B, C, D, E, F, G, H } = this;
    return [A, B, C, D, E, F, G, H];
  }
  // prettier-ignore
  set(A, B, C, D, E, F, G, H) {
    this.A = A | 0;
    this.B = B | 0;
    this.C = C | 0;
    this.D = D | 0;
    this.E = E | 0;
    this.F = F | 0;
    this.G = G | 0;
    this.H = H | 0;
  }
  process(view, offset) {
    for (let i2 = 0; i2 < 16; i2++, offset += 4)
      SHA256_W[i2] = view.getUint32(offset, false);
    for (let i2 = 16; i2 < 64; i2++) {
      const W15 = SHA256_W[i2 - 15];
      const W2 = SHA256_W[i2 - 2];
      const s0 = rotr(W15, 7) ^ rotr(W15, 18) ^ W15 >>> 3;
      const s1 = rotr(W2, 17) ^ rotr(W2, 19) ^ W2 >>> 10;
      SHA256_W[i2] = s1 + SHA256_W[i2 - 7] + s0 + SHA256_W[i2 - 16] | 0;
    }
    let { A, B, C, D, E, F, G, H } = this;
    for (let i2 = 0; i2 < 64; i2++) {
      const sigma1 = rotr(E, 6) ^ rotr(E, 11) ^ rotr(E, 25);
      const T1 = H + sigma1 + Chi(E, F, G) + SHA256_K[i2] + SHA256_W[i2] | 0;
      const sigma0 = rotr(A, 2) ^ rotr(A, 13) ^ rotr(A, 22);
      const T2 = sigma0 + Maj(A, B, C) | 0;
      H = G;
      G = F;
      F = E;
      E = D + T1 | 0;
      D = C;
      C = B;
      B = A;
      A = T1 + T2 | 0;
    }
    A = A + this.A | 0;
    B = B + this.B | 0;
    C = C + this.C | 0;
    D = D + this.D | 0;
    E = E + this.E | 0;
    F = F + this.F | 0;
    G = G + this.G | 0;
    H = H + this.H | 0;
    this.set(A, B, C, D, E, F, G, H);
  }
  roundClean() {
    clean(SHA256_W);
  }
  destroy() {
    this.set(0, 0, 0, 0, 0, 0, 0, 0);
    clean(this.buffer);
  }
};
var _SHA256 = class extends SHA2_32B {
  // We cannot use array here since array allows indexing by variable
  // which means optimizer/compiler cannot use registers.
  A = SHA256_IV[0] | 0;
  B = SHA256_IV[1] | 0;
  C = SHA256_IV[2] | 0;
  D = SHA256_IV[3] | 0;
  E = SHA256_IV[4] | 0;
  F = SHA256_IV[5] | 0;
  G = SHA256_IV[6] | 0;
  H = SHA256_IV[7] | 0;
  constructor() {
    super(32);
  }
};
var sha256 = /* @__PURE__ */ createHasher(
  () => new _SHA256(),
  /* @__PURE__ */ oidNist(1)
);

// ../../boyband-340/src/node_modules/@noble/curves/utils.js
/*! noble-curves - MIT License (c) 2022 Paul Miller (paulmillr.com) */
var _0n = /* @__PURE__ */ BigInt(0);
var _1n = /* @__PURE__ */ BigInt(1);
function abool(value, title = "") {
  if (typeof value !== "boolean") {
    const prefix = title && `"${title}" `;
    throw new Error(prefix + "expected boolean, got type=" + typeof value);
  }
  return value;
}
function abignumber(n) {
  if (typeof n === "bigint") {
    if (!isPosBig(n))
      throw new Error("positive bigint expected, got " + n);
  } else
    anumber(n);
  return n;
}
function hexToNumber(hex) {
  if (typeof hex !== "string")
    throw new Error("hex string expected, got " + typeof hex);
  return hex === "" ? _0n : BigInt("0x" + hex);
}
function bytesToNumberBE(bytes) {
  return hexToNumber(bytesToHex(bytes));
}
function bytesToNumberLE(bytes) {
  return hexToNumber(bytesToHex(copyBytes(abytes(bytes)).reverse()));
}
function numberToBytesBE(n, len) {
  anumber(len);
  n = abignumber(n);
  const res = hexToBytes(n.toString(16).padStart(len * 2, "0"));
  if (res.length !== len)
    throw new Error("number too large");
  return res;
}
function numberToBytesLE(n, len) {
  return numberToBytesBE(n, len).reverse();
}
function copyBytes(bytes) {
  return Uint8Array.from(bytes);
}
function asciiToBytes(ascii) {
  return Uint8Array.from(ascii, (c, i2) => {
    const charCode = c.charCodeAt(0);
    if (c.length !== 1 || charCode > 127) {
      throw new Error(`string contains non-ASCII character "${ascii[i2]}" with code ${charCode} at position ${i2}`);
    }
    return charCode;
  });
}
var isPosBig = (n) => typeof n === "bigint" && _0n <= n;
function bitLen(n) {
  let len;
  for (len = 0; n > _0n; n >>= _1n, len += 1)
    ;
  return len;
}
var bitMask = (n) => (_1n << BigInt(n)) - _1n;
function validateObject(object, fields = {}, optFields = {}) {
  if (!object || typeof object !== "object")
    throw new Error("expected valid options object");
  function checkField(fieldName, expectedType, isOpt) {
    const val = object[fieldName];
    if (isOpt && val === void 0)
      return;
    const current = typeof val;
    if (current !== expectedType || val === null)
      throw new Error(`param "${fieldName}" is invalid: expected ${expectedType}, got ${current}`);
  }
  const iter = (f, isOpt) => Object.entries(f).forEach(([k, v]) => checkField(k, v, isOpt));
  iter(fields, false);
  iter(optFields, true);
}
function memoized(fn) {
  const map = /* @__PURE__ */ new WeakMap();
  return (arg, ...args) => {
    const val = map.get(arg);
    if (val !== void 0)
      return val;
    const computed = fn(arg, ...args);
    map.set(arg, computed);
    return computed;
  };
}

// ../../boyband-340/src/node_modules/@noble/curves/abstract/modular.js
/*! noble-curves - MIT License (c) 2022 Paul Miller (paulmillr.com) */
var _0n2 = /* @__PURE__ */ BigInt(0);
var _1n2 = /* @__PURE__ */ BigInt(1);
var _2n = /* @__PURE__ */ BigInt(2);
var _3n = /* @__PURE__ */ BigInt(3);
var _4n = /* @__PURE__ */ BigInt(4);
var _5n = /* @__PURE__ */ BigInt(5);
var _7n = /* @__PURE__ */ BigInt(7);
var _8n = /* @__PURE__ */ BigInt(8);
var _9n = /* @__PURE__ */ BigInt(9);
var _16n = /* @__PURE__ */ BigInt(16);
function mod(a, b) {
  const result = a % b;
  return result >= _0n2 ? result : b + result;
}
function pow2(x, power, modulo) {
  let res = x;
  while (power-- > _0n2) {
    res *= res;
    res %= modulo;
  }
  return res;
}
function invert(number, modulo) {
  if (number === _0n2)
    throw new Error("invert: expected non-zero number");
  if (modulo <= _0n2)
    throw new Error("invert: expected positive modulus, got " + modulo);
  let a = mod(number, modulo);
  let b = modulo;
  let x = _0n2, y = _1n2, u = _1n2, v = _0n2;
  while (a !== _0n2) {
    const q = b / a;
    const r = b % a;
    const m = x - u * q;
    const n = y - v * q;
    b = a, a = r, x = u, y = v, u = m, v = n;
  }
  const gcd = b;
  if (gcd !== _1n2)
    throw new Error("invert: does not exist");
  return mod(x, modulo);
}
function assertIsSquare(Fp, root, n) {
  if (!Fp.eql(Fp.sqr(root), n))
    throw new Error("Cannot find square root");
}
function sqrt3mod4(Fp, n) {
  const p1div4 = (Fp.ORDER + _1n2) / _4n;
  const root = Fp.pow(n, p1div4);
  assertIsSquare(Fp, root, n);
  return root;
}
function sqrt5mod8(Fp, n) {
  const p5div8 = (Fp.ORDER - _5n) / _8n;
  const n2 = Fp.mul(n, _2n);
  const v = Fp.pow(n2, p5div8);
  const nv = Fp.mul(n, v);
  const i2 = Fp.mul(Fp.mul(nv, _2n), v);
  const root = Fp.mul(nv, Fp.sub(i2, Fp.ONE));
  assertIsSquare(Fp, root, n);
  return root;
}
function sqrt9mod16(P) {
  const Fp_ = Field(P);
  const tn = tonelliShanks(P);
  const c1 = tn(Fp_, Fp_.neg(Fp_.ONE));
  const c2 = tn(Fp_, c1);
  const c3 = tn(Fp_, Fp_.neg(c1));
  const c4 = (P + _7n) / _16n;
  return (Fp, n) => {
    let tv1 = Fp.pow(n, c4);
    let tv2 = Fp.mul(tv1, c1);
    const tv3 = Fp.mul(tv1, c2);
    const tv4 = Fp.mul(tv1, c3);
    const e1 = Fp.eql(Fp.sqr(tv2), n);
    const e2 = Fp.eql(Fp.sqr(tv3), n);
    tv1 = Fp.cmov(tv1, tv2, e1);
    tv2 = Fp.cmov(tv4, tv3, e2);
    const e3 = Fp.eql(Fp.sqr(tv2), n);
    const root = Fp.cmov(tv1, tv2, e3);
    assertIsSquare(Fp, root, n);
    return root;
  };
}
function tonelliShanks(P) {
  if (P < _3n)
    throw new Error("sqrt is not defined for small field");
  let Q = P - _1n2;
  let S = 0;
  while (Q % _2n === _0n2) {
    Q /= _2n;
    S++;
  }
  let Z = _2n;
  const _Fp = Field(P);
  while (FpLegendre(_Fp, Z) === 1) {
    if (Z++ > 1e3)
      throw new Error("Cannot find square root: probably non-prime P");
  }
  if (S === 1)
    return sqrt3mod4;
  let cc = _Fp.pow(Z, Q);
  const Q1div2 = (Q + _1n2) / _2n;
  return function tonelliSlow(Fp, n) {
    if (Fp.is0(n))
      return n;
    if (FpLegendre(Fp, n) !== 1)
      throw new Error("Cannot find square root");
    let M = S;
    let c = Fp.mul(Fp.ONE, cc);
    let t = Fp.pow(n, Q);
    let R = Fp.pow(n, Q1div2);
    while (!Fp.eql(t, Fp.ONE)) {
      if (Fp.is0(t))
        return Fp.ZERO;
      let i2 = 1;
      let t_tmp = Fp.sqr(t);
      while (!Fp.eql(t_tmp, Fp.ONE)) {
        i2++;
        t_tmp = Fp.sqr(t_tmp);
        if (i2 === M)
          throw new Error("Cannot find square root");
      }
      const exponent = _1n2 << BigInt(M - i2 - 1);
      const b = Fp.pow(c, exponent);
      M = i2;
      c = Fp.sqr(b);
      t = Fp.mul(t, c);
      R = Fp.mul(R, b);
    }
    return R;
  };
}
function FpSqrt(P) {
  if (P % _4n === _3n)
    return sqrt3mod4;
  if (P % _8n === _5n)
    return sqrt5mod8;
  if (P % _16n === _9n)
    return sqrt9mod16(P);
  return tonelliShanks(P);
}
var FIELD_FIELDS = [
  "create",
  "isValid",
  "is0",
  "neg",
  "inv",
  "sqrt",
  "sqr",
  "eql",
  "add",
  "sub",
  "mul",
  "pow",
  "div",
  "addN",
  "subN",
  "mulN",
  "sqrN"
];
function validateField(field) {
  const initial = {
    ORDER: "bigint",
    BYTES: "number",
    BITS: "number"
  };
  const opts = FIELD_FIELDS.reduce((map, val) => {
    map[val] = "function";
    return map;
  }, initial);
  validateObject(field, opts);
  return field;
}
function FpPow(Fp, num2, power) {
  if (power < _0n2)
    throw new Error("invalid exponent, negatives unsupported");
  if (power === _0n2)
    return Fp.ONE;
  if (power === _1n2)
    return num2;
  let p = Fp.ONE;
  let d = num2;
  while (power > _0n2) {
    if (power & _1n2)
      p = Fp.mul(p, d);
    d = Fp.sqr(d);
    power >>= _1n2;
  }
  return p;
}
function FpInvertBatch(Fp, nums, passZero = false) {
  const inverted = new Array(nums.length).fill(passZero ? Fp.ZERO : void 0);
  const multipliedAcc = nums.reduce((acc, num2, i2) => {
    if (Fp.is0(num2))
      return acc;
    inverted[i2] = acc;
    return Fp.mul(acc, num2);
  }, Fp.ONE);
  const invertedAcc = Fp.inv(multipliedAcc);
  nums.reduceRight((acc, num2, i2) => {
    if (Fp.is0(num2))
      return acc;
    inverted[i2] = Fp.mul(acc, inverted[i2]);
    return Fp.mul(acc, num2);
  }, invertedAcc);
  return inverted;
}
function FpLegendre(Fp, n) {
  const p1mod2 = (Fp.ORDER - _1n2) / _2n;
  const powered = Fp.pow(n, p1mod2);
  const yes = Fp.eql(powered, Fp.ONE);
  const zero = Fp.eql(powered, Fp.ZERO);
  const no = Fp.eql(powered, Fp.neg(Fp.ONE));
  if (!yes && !zero && !no)
    throw new Error("invalid Legendre symbol result");
  return yes ? 1 : zero ? 0 : -1;
}
function nLength(n, nBitLength) {
  if (nBitLength !== void 0)
    anumber(nBitLength);
  const _nBitLength = nBitLength !== void 0 ? nBitLength : n.toString(2).length;
  const nByteLength = Math.ceil(_nBitLength / 8);
  return { nBitLength: _nBitLength, nByteLength };
}
var _Field = class {
  ORDER;
  BITS;
  BYTES;
  isLE;
  ZERO = _0n2;
  ONE = _1n2;
  _lengths;
  _sqrt;
  // cached sqrt
  _mod;
  constructor(ORDER, opts = {}) {
    if (ORDER <= _0n2)
      throw new Error("invalid field: expected ORDER > 0, got " + ORDER);
    let _nbitLength = void 0;
    this.isLE = false;
    if (opts != null && typeof opts === "object") {
      if (typeof opts.BITS === "number")
        _nbitLength = opts.BITS;
      if (typeof opts.sqrt === "function")
        this.sqrt = opts.sqrt;
      if (typeof opts.isLE === "boolean")
        this.isLE = opts.isLE;
      if (opts.allowedLengths)
        this._lengths = opts.allowedLengths?.slice();
      if (typeof opts.modFromBytes === "boolean")
        this._mod = opts.modFromBytes;
    }
    const { nBitLength, nByteLength } = nLength(ORDER, _nbitLength);
    if (nByteLength > 2048)
      throw new Error("invalid field: expected ORDER of <= 2048 bytes");
    this.ORDER = ORDER;
    this.BITS = nBitLength;
    this.BYTES = nByteLength;
    this._sqrt = void 0;
    Object.preventExtensions(this);
  }
  create(num2) {
    return mod(num2, this.ORDER);
  }
  isValid(num2) {
    if (typeof num2 !== "bigint")
      throw new Error("invalid field element: expected bigint, got " + typeof num2);
    return _0n2 <= num2 && num2 < this.ORDER;
  }
  is0(num2) {
    return num2 === _0n2;
  }
  // is valid and invertible
  isValidNot0(num2) {
    return !this.is0(num2) && this.isValid(num2);
  }
  isOdd(num2) {
    return (num2 & _1n2) === _1n2;
  }
  neg(num2) {
    return mod(-num2, this.ORDER);
  }
  eql(lhs, rhs) {
    return lhs === rhs;
  }
  sqr(num2) {
    return mod(num2 * num2, this.ORDER);
  }
  add(lhs, rhs) {
    return mod(lhs + rhs, this.ORDER);
  }
  sub(lhs, rhs) {
    return mod(lhs - rhs, this.ORDER);
  }
  mul(lhs, rhs) {
    return mod(lhs * rhs, this.ORDER);
  }
  pow(num2, power) {
    return FpPow(this, num2, power);
  }
  div(lhs, rhs) {
    return mod(lhs * invert(rhs, this.ORDER), this.ORDER);
  }
  // Same as above, but doesn't normalize
  sqrN(num2) {
    return num2 * num2;
  }
  addN(lhs, rhs) {
    return lhs + rhs;
  }
  subN(lhs, rhs) {
    return lhs - rhs;
  }
  mulN(lhs, rhs) {
    return lhs * rhs;
  }
  inv(num2) {
    return invert(num2, this.ORDER);
  }
  sqrt(num2) {
    if (!this._sqrt)
      this._sqrt = FpSqrt(this.ORDER);
    return this._sqrt(this, num2);
  }
  toBytes(num2) {
    return this.isLE ? numberToBytesLE(num2, this.BYTES) : numberToBytesBE(num2, this.BYTES);
  }
  fromBytes(bytes, skipValidation = false) {
    abytes(bytes);
    const { _lengths: allowedLengths, BYTES, isLE, ORDER, _mod: modFromBytes } = this;
    if (allowedLengths) {
      if (!allowedLengths.includes(bytes.length) || bytes.length > BYTES) {
        throw new Error("Field.fromBytes: expected " + allowedLengths + " bytes, got " + bytes.length);
      }
      const padded = new Uint8Array(BYTES);
      padded.set(bytes, isLE ? 0 : padded.length - bytes.length);
      bytes = padded;
    }
    if (bytes.length !== BYTES)
      throw new Error("Field.fromBytes: expected " + BYTES + " bytes, got " + bytes.length);
    let scalar = isLE ? bytesToNumberLE(bytes) : bytesToNumberBE(bytes);
    if (modFromBytes)
      scalar = mod(scalar, ORDER);
    if (!skipValidation) {
      if (!this.isValid(scalar))
        throw new Error("invalid field element: outside of range 0..ORDER");
    }
    return scalar;
  }
  // TODO: we don't need it here, move out to separate fn
  invertBatch(lst) {
    return FpInvertBatch(this, lst);
  }
  // We can't move this out because Fp6, Fp12 implement it
  // and it's unclear what to return in there.
  cmov(a, b, condition) {
    return condition ? b : a;
  }
};
function Field(ORDER, opts = {}) {
  return new _Field(ORDER, opts);
}
function getFieldBytesLength(fieldOrder) {
  if (typeof fieldOrder !== "bigint")
    throw new Error("field order must be bigint");
  const bitLength = fieldOrder.toString(2).length;
  return Math.ceil(bitLength / 8);
}
function getMinHashLength(fieldOrder) {
  const length = getFieldBytesLength(fieldOrder);
  return length + Math.ceil(length / 2);
}
function mapHashToField(key, fieldOrder, isLE = false) {
  abytes(key);
  const len = key.length;
  const fieldLen = getFieldBytesLength(fieldOrder);
  const minLen = getMinHashLength(fieldOrder);
  if (len < 16 || len < minLen || len > 1024)
    throw new Error("expected " + minLen + "-1024 bytes of input, got " + len);
  const num2 = isLE ? bytesToNumberLE(key) : bytesToNumberBE(key);
  const reduced = mod(num2, fieldOrder - _1n2) + _1n2;
  return isLE ? numberToBytesLE(reduced, fieldLen) : numberToBytesBE(reduced, fieldLen);
}

// ../../boyband-340/src/node_modules/@noble/curves/abstract/curve.js
/*! noble-curves - MIT License (c) 2022 Paul Miller (paulmillr.com) */
var _0n3 = /* @__PURE__ */ BigInt(0);
var _1n3 = /* @__PURE__ */ BigInt(1);
function negateCt(condition, item) {
  const neg = item.negate();
  return condition ? neg : item;
}
function normalizeZ(c, points) {
  const invertedZs = FpInvertBatch(c.Fp, points.map((p) => p.Z));
  return points.map((p, i2) => c.fromAffine(p.toAffine(invertedZs[i2])));
}
function validateW(W, bits) {
  if (!Number.isSafeInteger(W) || W <= 0 || W > bits)
    throw new Error("invalid window size, expected [1.." + bits + "], got W=" + W);
}
function calcWOpts(W, scalarBits) {
  validateW(W, scalarBits);
  const windows = Math.ceil(scalarBits / W) + 1;
  const windowSize = 2 ** (W - 1);
  const maxNumber = 2 ** W;
  const mask = bitMask(W);
  const shiftBy = BigInt(W);
  return { windows, windowSize, mask, maxNumber, shiftBy };
}
function calcOffsets(n, window, wOpts) {
  const { windowSize, mask, maxNumber, shiftBy } = wOpts;
  let wbits = Number(n & mask);
  let nextN = n >> shiftBy;
  if (wbits > windowSize) {
    wbits -= maxNumber;
    nextN += _1n3;
  }
  const offsetStart = window * windowSize;
  const offset = offsetStart + Math.abs(wbits) - 1;
  const isZero = wbits === 0;
  const isNeg = wbits < 0;
  const isNegF = window % 2 !== 0;
  const offsetF = offsetStart;
  return { nextN, offset, isZero, isNeg, isNegF, offsetF };
}
var pointPrecomputes = /* @__PURE__ */ new WeakMap();
var pointWindowSizes = /* @__PURE__ */ new WeakMap();
function getW(P) {
  return pointWindowSizes.get(P) || 1;
}
function assert0(n) {
  if (n !== _0n3)
    throw new Error("invalid wNAF");
}
var wNAF = class {
  BASE;
  ZERO;
  Fn;
  bits;
  // Parametrized with a given Point class (not individual point)
  constructor(Point, bits) {
    this.BASE = Point.BASE;
    this.ZERO = Point.ZERO;
    this.Fn = Point.Fn;
    this.bits = bits;
  }
  // non-const time multiplication ladder
  _unsafeLadder(elm, n, p = this.ZERO) {
    let d = elm;
    while (n > _0n3) {
      if (n & _1n3)
        p = p.add(d);
      d = d.double();
      n >>= _1n3;
    }
    return p;
  }
  /**
   * Creates a wNAF precomputation window. Used for caching.
   * Default window size is set by `utils.precompute()` and is equal to 8.
   * Number of precomputed points depends on the curve size:
   * 2^(𝑊−1) * (Math.ceil(𝑛 / 𝑊) + 1), where:
   * - 𝑊 is the window size
   * - 𝑛 is the bitlength of the curve order.
   * For a 256-bit curve and window size 8, the number of precomputed points is 128 * 33 = 4224.
   * @param point Point instance
   * @param W window size
   * @returns precomputed point tables flattened to a single array
   */
  precomputeWindow(point, W) {
    const { windows, windowSize } = calcWOpts(W, this.bits);
    const points = [];
    let p = point;
    let base = p;
    for (let window = 0; window < windows; window++) {
      base = p;
      points.push(base);
      for (let i2 = 1; i2 < windowSize; i2++) {
        base = base.add(p);
        points.push(base);
      }
      p = base.double();
    }
    return points;
  }
  /**
   * Implements ec multiplication using precomputed tables and w-ary non-adjacent form.
   * More compact implementation:
   * https://github.com/paulmillr/noble-secp256k1/blob/47cb1669b6e506ad66b35fe7d76132ae97465da2/index.ts#L502-L541
   * @returns real and fake (for const-time) points
   */
  wNAF(W, precomputes, n) {
    if (!this.Fn.isValid(n))
      throw new Error("invalid scalar");
    let p = this.ZERO;
    let f = this.BASE;
    const wo = calcWOpts(W, this.bits);
    for (let window = 0; window < wo.windows; window++) {
      const { nextN, offset, isZero, isNeg, isNegF, offsetF } = calcOffsets(n, window, wo);
      n = nextN;
      if (isZero) {
        f = f.add(negateCt(isNegF, precomputes[offsetF]));
      } else {
        p = p.add(negateCt(isNeg, precomputes[offset]));
      }
    }
    assert0(n);
    return { p, f };
  }
  /**
   * Implements ec unsafe (non const-time) multiplication using precomputed tables and w-ary non-adjacent form.
   * @param acc accumulator point to add result of multiplication
   * @returns point
   */
  wNAFUnsafe(W, precomputes, n, acc = this.ZERO) {
    const wo = calcWOpts(W, this.bits);
    for (let window = 0; window < wo.windows; window++) {
      if (n === _0n3)
        break;
      const { nextN, offset, isZero, isNeg } = calcOffsets(n, window, wo);
      n = nextN;
      if (isZero) {
        continue;
      } else {
        const item = precomputes[offset];
        acc = acc.add(isNeg ? item.negate() : item);
      }
    }
    assert0(n);
    return acc;
  }
  getPrecomputes(W, point, transform) {
    let comp = pointPrecomputes.get(point);
    if (!comp) {
      comp = this.precomputeWindow(point, W);
      if (W !== 1) {
        if (typeof transform === "function")
          comp = transform(comp);
        pointPrecomputes.set(point, comp);
      }
    }
    return comp;
  }
  cached(point, scalar, transform) {
    const W = getW(point);
    return this.wNAF(W, this.getPrecomputes(W, point, transform), scalar);
  }
  unsafe(point, scalar, transform, prev) {
    const W = getW(point);
    if (W === 1)
      return this._unsafeLadder(point, scalar, prev);
    return this.wNAFUnsafe(W, this.getPrecomputes(W, point, transform), scalar, prev);
  }
  // We calculate precomputes for elliptic curve point multiplication
  // using windowed method. This specifies window size and
  // stores precomputed values. Usually only base point would be precomputed.
  createCache(P, W) {
    validateW(W, this.bits);
    pointWindowSizes.set(P, W);
    pointPrecomputes.delete(P);
  }
  hasCache(elm) {
    return getW(elm) !== 1;
  }
};
function mulEndoUnsafe(Point, point, k1, k2) {
  let acc = point;
  let p1 = Point.ZERO;
  let p2 = Point.ZERO;
  while (k1 > _0n3 || k2 > _0n3) {
    if (k1 & _1n3)
      p1 = p1.add(acc);
    if (k2 & _1n3)
      p2 = p2.add(acc);
    acc = acc.double();
    k1 >>= _1n3;
    k2 >>= _1n3;
  }
  return { p1, p2 };
}
function createField(order, field, isLE) {
  if (field) {
    if (field.ORDER !== order)
      throw new Error("Field.ORDER must match order: Fp == p, Fn == n");
    validateField(field);
    return field;
  } else {
    return Field(order, { isLE });
  }
}
function createCurveFields(type, CURVE, curveOpts = {}, FpFnLE) {
  if (FpFnLE === void 0)
    FpFnLE = type === "edwards";
  if (!CURVE || typeof CURVE !== "object")
    throw new Error(`expected valid ${type} CURVE object`);
  for (const p of ["p", "n", "h"]) {
    const val = CURVE[p];
    if (!(typeof val === "bigint" && val > _0n3))
      throw new Error(`CURVE.${p} must be positive bigint`);
  }
  const Fp = createField(CURVE.p, curveOpts.Fp, FpFnLE);
  const Fn = createField(CURVE.n, curveOpts.Fn, FpFnLE);
  const _b = type === "weierstrass" ? "b" : "d";
  const params = ["Gx", "Gy", "a", _b];
  for (const p of params) {
    if (!Fp.isValid(CURVE[p]))
      throw new Error(`CURVE.${p} must be valid field element of CURVE.Fp`);
  }
  CURVE = Object.freeze(Object.assign({}, CURVE));
  return { CURVE, Fp, Fn };
}
function createKeygen(randomSecretKey, getPublicKey2) {
  return function keygen(seed) {
    const secretKey = randomSecretKey(seed);
    return { secretKey, publicKey: getPublicKey2(secretKey) };
  };
}

// ../../boyband-340/src/node_modules/@noble/curves/abstract/weierstrass.js
/*! noble-curves - MIT License (c) 2022 Paul Miller (paulmillr.com) */
var divNearest = (num2, den) => (num2 + (num2 >= 0 ? den : -den) / _2n2) / den;
function _splitEndoScalar(k, basis, n) {
  const [[a1, b1], [a2, b2]] = basis;
  const c1 = divNearest(b2 * k, n);
  const c2 = divNearest(-b1 * k, n);
  let k1 = k - c1 * a1 - c2 * a2;
  let k2 = -c1 * b1 - c2 * b2;
  const k1neg = k1 < _0n4;
  const k2neg = k2 < _0n4;
  if (k1neg)
    k1 = -k1;
  if (k2neg)
    k2 = -k2;
  const MAX_NUM = bitMask(Math.ceil(bitLen(n) / 2)) + _1n4;
  if (k1 < _0n4 || k1 >= MAX_NUM || k2 < _0n4 || k2 >= MAX_NUM) {
    throw new Error("splitScalar (endomorphism): failed, k=" + k);
  }
  return { k1neg, k1, k2neg, k2 };
}
var _0n4 = BigInt(0);
var _1n4 = BigInt(1);
var _2n2 = BigInt(2);
var _3n2 = BigInt(3);
var _4n2 = BigInt(4);
function weierstrass(params, extraOpts = {}) {
  const validated = createCurveFields("weierstrass", params, extraOpts);
  const { Fp, Fn } = validated;
  let CURVE = validated.CURVE;
  const { h: cofactor, n: CURVE_ORDER } = CURVE;
  validateObject(extraOpts, {}, {
    allowInfinityPoint: "boolean",
    clearCofactor: "function",
    isTorsionFree: "function",
    fromBytes: "function",
    toBytes: "function",
    endo: "object"
  });
  const { endo } = extraOpts;
  if (endo) {
    if (!Fp.is0(CURVE.a) || typeof endo.beta !== "bigint" || !Array.isArray(endo.basises)) {
      throw new Error('invalid endo: expected "beta": bigint and "basises": array');
    }
  }
  const lengths = getWLengths(Fp, Fn);
  function assertCompressionIsSupported() {
    if (!Fp.isOdd)
      throw new Error("compression is not supported: Field does not have .isOdd()");
  }
  function pointToBytes2(_c, point, isCompressed) {
    const { x, y } = point.toAffine();
    const bx = Fp.toBytes(x);
    abool(isCompressed, "isCompressed");
    if (isCompressed) {
      assertCompressionIsSupported();
      const hasEvenY = !Fp.isOdd(y);
      return concatBytes(pprefix(hasEvenY), bx);
    } else {
      return concatBytes(Uint8Array.of(4), bx, Fp.toBytes(y));
    }
  }
  function pointFromBytes(bytes) {
    abytes(bytes, void 0, "Point");
    const { publicKey: comp, publicKeyUncompressed: uncomp } = lengths;
    const length = bytes.length;
    const head = bytes[0];
    const tail = bytes.subarray(1);
    if (length === comp && (head === 2 || head === 3)) {
      const x = Fp.fromBytes(tail);
      if (!Fp.isValid(x))
        throw new Error("bad point: is not on curve, wrong x");
      const y2 = weierstrassEquation(x);
      let y;
      try {
        y = Fp.sqrt(y2);
      } catch (sqrtError) {
        const err = sqrtError instanceof Error ? ": " + sqrtError.message : "";
        throw new Error("bad point: is not on curve, sqrt error" + err);
      }
      assertCompressionIsSupported();
      const evenY = Fp.isOdd(y);
      const evenH = (head & 1) === 1;
      if (evenH !== evenY)
        y = Fp.neg(y);
      return { x, y };
    } else if (length === uncomp && head === 4) {
      const L = Fp.BYTES;
      const x = Fp.fromBytes(tail.subarray(0, L));
      const y = Fp.fromBytes(tail.subarray(L, L * 2));
      if (!isValidXY(x, y))
        throw new Error("bad point: is not on curve");
      return { x, y };
    } else {
      throw new Error(`bad point: got length ${length}, expected compressed=${comp} or uncompressed=${uncomp}`);
    }
  }
  const encodePoint = extraOpts.toBytes || pointToBytes2;
  const decodePoint = extraOpts.fromBytes || pointFromBytes;
  function weierstrassEquation(x) {
    const x2 = Fp.sqr(x);
    const x3 = Fp.mul(x2, x);
    return Fp.add(Fp.add(x3, Fp.mul(x, CURVE.a)), CURVE.b);
  }
  function isValidXY(x, y) {
    const left = Fp.sqr(y);
    const right = weierstrassEquation(x);
    return Fp.eql(left, right);
  }
  if (!isValidXY(CURVE.Gx, CURVE.Gy))
    throw new Error("bad curve params: generator point");
  const _4a3 = Fp.mul(Fp.pow(CURVE.a, _3n2), _4n2);
  const _27b2 = Fp.mul(Fp.sqr(CURVE.b), BigInt(27));
  if (Fp.is0(Fp.add(_4a3, _27b2)))
    throw new Error("bad curve params: a or b");
  function acoord(title, n, banZero = false) {
    if (!Fp.isValid(n) || banZero && Fp.is0(n))
      throw new Error(`bad point coordinate ${title}`);
    return n;
  }
  function aprjpoint(other) {
    if (!(other instanceof Point))
      throw new Error("Weierstrass Point expected");
  }
  function splitEndoScalarN(k) {
    if (!endo || !endo.basises)
      throw new Error("no endo");
    return _splitEndoScalar(k, endo.basises, Fn.ORDER);
  }
  const toAffineMemo = memoized((p, iz) => {
    const { X, Y, Z } = p;
    if (Fp.eql(Z, Fp.ONE))
      return { x: X, y: Y };
    const is0 = p.is0();
    if (iz == null)
      iz = is0 ? Fp.ONE : Fp.inv(Z);
    const x = Fp.mul(X, iz);
    const y = Fp.mul(Y, iz);
    const zz = Fp.mul(Z, iz);
    if (is0)
      return { x: Fp.ZERO, y: Fp.ZERO };
    if (!Fp.eql(zz, Fp.ONE))
      throw new Error("invZ was invalid");
    return { x, y };
  });
  const assertValidMemo = memoized((p) => {
    if (p.is0()) {
      if (extraOpts.allowInfinityPoint && !Fp.is0(p.Y))
        return;
      throw new Error("bad point: ZERO");
    }
    const { x, y } = p.toAffine();
    if (!Fp.isValid(x) || !Fp.isValid(y))
      throw new Error("bad point: x or y not field elements");
    if (!isValidXY(x, y))
      throw new Error("bad point: equation left != right");
    if (!p.isTorsionFree())
      throw new Error("bad point: not in prime-order subgroup");
    return true;
  });
  function finishEndo(endoBeta, k1p, k2p, k1neg, k2neg) {
    k2p = new Point(Fp.mul(k2p.X, endoBeta), k2p.Y, k2p.Z);
    k1p = negateCt(k1neg, k1p);
    k2p = negateCt(k2neg, k2p);
    return k1p.add(k2p);
  }
  class Point {
    // base / generator point
    static BASE = new Point(CURVE.Gx, CURVE.Gy, Fp.ONE);
    // zero / infinity / identity point
    static ZERO = new Point(Fp.ZERO, Fp.ONE, Fp.ZERO);
    // 0, 1, 0
    // math field
    static Fp = Fp;
    // scalar field
    static Fn = Fn;
    X;
    Y;
    Z;
    /** Does NOT validate if the point is valid. Use `.assertValidity()`. */
    constructor(X, Y, Z) {
      this.X = acoord("x", X);
      this.Y = acoord("y", Y, true);
      this.Z = acoord("z", Z);
      Object.freeze(this);
    }
    static CURVE() {
      return CURVE;
    }
    /** Does NOT validate if the point is valid. Use `.assertValidity()`. */
    static fromAffine(p) {
      const { x, y } = p || {};
      if (!p || !Fp.isValid(x) || !Fp.isValid(y))
        throw new Error("invalid affine point");
      if (p instanceof Point)
        throw new Error("projective point not allowed");
      if (Fp.is0(x) && Fp.is0(y))
        return Point.ZERO;
      return new Point(x, y, Fp.ONE);
    }
    static fromBytes(bytes) {
      const P = Point.fromAffine(decodePoint(abytes(bytes, void 0, "point")));
      P.assertValidity();
      return P;
    }
    static fromHex(hex) {
      return Point.fromBytes(hexToBytes(hex));
    }
    get x() {
      return this.toAffine().x;
    }
    get y() {
      return this.toAffine().y;
    }
    /**
     *
     * @param windowSize
     * @param isLazy true will defer table computation until the first multiplication
     * @returns
     */
    precompute(windowSize = 8, isLazy = true) {
      wnaf.createCache(this, windowSize);
      if (!isLazy)
        this.multiply(_3n2);
      return this;
    }
    // TODO: return `this`
    /** A point on curve is valid if it conforms to equation. */
    assertValidity() {
      assertValidMemo(this);
    }
    hasEvenY() {
      const { y } = this.toAffine();
      if (!Fp.isOdd)
        throw new Error("Field doesn't support isOdd");
      return !Fp.isOdd(y);
    }
    /** Compare one point to another. */
    equals(other) {
      aprjpoint(other);
      const { X: X1, Y: Y1, Z: Z1 } = this;
      const { X: X2, Y: Y2, Z: Z2 } = other;
      const U1 = Fp.eql(Fp.mul(X1, Z2), Fp.mul(X2, Z1));
      const U2 = Fp.eql(Fp.mul(Y1, Z2), Fp.mul(Y2, Z1));
      return U1 && U2;
    }
    /** Flips point to one corresponding to (x, -y) in Affine coordinates. */
    negate() {
      return new Point(this.X, Fp.neg(this.Y), this.Z);
    }
    // Renes-Costello-Batina exception-free doubling formula.
    // There is 30% faster Jacobian formula, but it is not complete.
    // https://eprint.iacr.org/2015/1060, algorithm 3
    // Cost: 8M + 3S + 3*a + 2*b3 + 15add.
    double() {
      const { a, b } = CURVE;
      const b3 = Fp.mul(b, _3n2);
      const { X: X1, Y: Y1, Z: Z1 } = this;
      let X3 = Fp.ZERO, Y3 = Fp.ZERO, Z3 = Fp.ZERO;
      let t0 = Fp.mul(X1, X1);
      let t1 = Fp.mul(Y1, Y1);
      let t2 = Fp.mul(Z1, Z1);
      let t3 = Fp.mul(X1, Y1);
      t3 = Fp.add(t3, t3);
      Z3 = Fp.mul(X1, Z1);
      Z3 = Fp.add(Z3, Z3);
      X3 = Fp.mul(a, Z3);
      Y3 = Fp.mul(b3, t2);
      Y3 = Fp.add(X3, Y3);
      X3 = Fp.sub(t1, Y3);
      Y3 = Fp.add(t1, Y3);
      Y3 = Fp.mul(X3, Y3);
      X3 = Fp.mul(t3, X3);
      Z3 = Fp.mul(b3, Z3);
      t2 = Fp.mul(a, t2);
      t3 = Fp.sub(t0, t2);
      t3 = Fp.mul(a, t3);
      t3 = Fp.add(t3, Z3);
      Z3 = Fp.add(t0, t0);
      t0 = Fp.add(Z3, t0);
      t0 = Fp.add(t0, t2);
      t0 = Fp.mul(t0, t3);
      Y3 = Fp.add(Y3, t0);
      t2 = Fp.mul(Y1, Z1);
      t2 = Fp.add(t2, t2);
      t0 = Fp.mul(t2, t3);
      X3 = Fp.sub(X3, t0);
      Z3 = Fp.mul(t2, t1);
      Z3 = Fp.add(Z3, Z3);
      Z3 = Fp.add(Z3, Z3);
      return new Point(X3, Y3, Z3);
    }
    // Renes-Costello-Batina exception-free addition formula.
    // There is 30% faster Jacobian formula, but it is not complete.
    // https://eprint.iacr.org/2015/1060, algorithm 1
    // Cost: 12M + 0S + 3*a + 3*b3 + 23add.
    add(other) {
      aprjpoint(other);
      const { X: X1, Y: Y1, Z: Z1 } = this;
      const { X: X2, Y: Y2, Z: Z2 } = other;
      let X3 = Fp.ZERO, Y3 = Fp.ZERO, Z3 = Fp.ZERO;
      const a = CURVE.a;
      const b3 = Fp.mul(CURVE.b, _3n2);
      let t0 = Fp.mul(X1, X2);
      let t1 = Fp.mul(Y1, Y2);
      let t2 = Fp.mul(Z1, Z2);
      let t3 = Fp.add(X1, Y1);
      let t4 = Fp.add(X2, Y2);
      t3 = Fp.mul(t3, t4);
      t4 = Fp.add(t0, t1);
      t3 = Fp.sub(t3, t4);
      t4 = Fp.add(X1, Z1);
      let t5 = Fp.add(X2, Z2);
      t4 = Fp.mul(t4, t5);
      t5 = Fp.add(t0, t2);
      t4 = Fp.sub(t4, t5);
      t5 = Fp.add(Y1, Z1);
      X3 = Fp.add(Y2, Z2);
      t5 = Fp.mul(t5, X3);
      X3 = Fp.add(t1, t2);
      t5 = Fp.sub(t5, X3);
      Z3 = Fp.mul(a, t4);
      X3 = Fp.mul(b3, t2);
      Z3 = Fp.add(X3, Z3);
      X3 = Fp.sub(t1, Z3);
      Z3 = Fp.add(t1, Z3);
      Y3 = Fp.mul(X3, Z3);
      t1 = Fp.add(t0, t0);
      t1 = Fp.add(t1, t0);
      t2 = Fp.mul(a, t2);
      t4 = Fp.mul(b3, t4);
      t1 = Fp.add(t1, t2);
      t2 = Fp.sub(t0, t2);
      t2 = Fp.mul(a, t2);
      t4 = Fp.add(t4, t2);
      t0 = Fp.mul(t1, t4);
      Y3 = Fp.add(Y3, t0);
      t0 = Fp.mul(t5, t4);
      X3 = Fp.mul(t3, X3);
      X3 = Fp.sub(X3, t0);
      t0 = Fp.mul(t3, t1);
      Z3 = Fp.mul(t5, Z3);
      Z3 = Fp.add(Z3, t0);
      return new Point(X3, Y3, Z3);
    }
    subtract(other) {
      return this.add(other.negate());
    }
    is0() {
      return this.equals(Point.ZERO);
    }
    /**
     * Constant time multiplication.
     * Uses wNAF method. Windowed method may be 10% faster,
     * but takes 2x longer to generate and consumes 2x memory.
     * Uses precomputes when available.
     * Uses endomorphism for Koblitz curves.
     * @param scalar by which the point would be multiplied
     * @returns New point
     */
    multiply(scalar) {
      const { endo: endo2 } = extraOpts;
      if (!Fn.isValidNot0(scalar))
        throw new Error("invalid scalar: out of range");
      let point, fake;
      const mul = (n) => wnaf.cached(this, n, (p) => normalizeZ(Point, p));
      if (endo2) {
        const { k1neg, k1, k2neg, k2 } = splitEndoScalarN(scalar);
        const { p: k1p, f: k1f } = mul(k1);
        const { p: k2p, f: k2f } = mul(k2);
        fake = k1f.add(k2f);
        point = finishEndo(endo2.beta, k1p, k2p, k1neg, k2neg);
      } else {
        const { p, f } = mul(scalar);
        point = p;
        fake = f;
      }
      return normalizeZ(Point, [point, fake])[0];
    }
    /**
     * Non-constant-time multiplication. Uses double-and-add algorithm.
     * It's faster, but should only be used when you don't care about
     * an exposed secret key e.g. sig verification, which works over *public* keys.
     */
    multiplyUnsafe(sc) {
      const { endo: endo2 } = extraOpts;
      const p = this;
      if (!Fn.isValid(sc))
        throw new Error("invalid scalar: out of range");
      if (sc === _0n4 || p.is0())
        return Point.ZERO;
      if (sc === _1n4)
        return p;
      if (wnaf.hasCache(this))
        return this.multiply(sc);
      if (endo2) {
        const { k1neg, k1, k2neg, k2 } = splitEndoScalarN(sc);
        const { p1, p2 } = mulEndoUnsafe(Point, p, k1, k2);
        return finishEndo(endo2.beta, p1, p2, k1neg, k2neg);
      } else {
        return wnaf.unsafe(p, sc);
      }
    }
    /**
     * Converts Projective point to affine (x, y) coordinates.
     * @param invertedZ Z^-1 (inverted zero) - optional, precomputation is useful for invertBatch
     */
    toAffine(invertedZ) {
      return toAffineMemo(this, invertedZ);
    }
    /**
     * Checks whether Point is free of torsion elements (is in prime subgroup).
     * Always torsion-free for cofactor=1 curves.
     */
    isTorsionFree() {
      const { isTorsionFree } = extraOpts;
      if (cofactor === _1n4)
        return true;
      if (isTorsionFree)
        return isTorsionFree(Point, this);
      return wnaf.unsafe(this, CURVE_ORDER).is0();
    }
    clearCofactor() {
      const { clearCofactor } = extraOpts;
      if (cofactor === _1n4)
        return this;
      if (clearCofactor)
        return clearCofactor(Point, this);
      return this.multiplyUnsafe(cofactor);
    }
    isSmallOrder() {
      return this.multiplyUnsafe(cofactor).is0();
    }
    toBytes(isCompressed = true) {
      abool(isCompressed, "isCompressed");
      this.assertValidity();
      return encodePoint(Point, this, isCompressed);
    }
    toHex(isCompressed = true) {
      return bytesToHex(this.toBytes(isCompressed));
    }
    toString() {
      return `<Point ${this.is0() ? "ZERO" : this.toHex()}>`;
    }
  }
  const bits = Fn.BITS;
  const wnaf = new wNAF(Point, extraOpts.endo ? Math.ceil(bits / 2) : bits);
  Point.BASE.precompute(8);
  return Point;
}
function pprefix(hasEvenY) {
  return Uint8Array.of(hasEvenY ? 2 : 3);
}
function getWLengths(Fp, Fn) {
  return {
    secretKey: Fn.BYTES,
    publicKey: 1 + Fp.BYTES,
    publicKeyUncompressed: 1 + 2 * Fp.BYTES,
    publicKeyHasPrefix: true,
    signature: 2 * Fn.BYTES
  };
}

// ../../boyband-340/src/node_modules/@noble/curves/secp256k1.js
/*! noble-curves - MIT License (c) 2022 Paul Miller (paulmillr.com) */
var secp256k1_CURVE = {
  p: BigInt("0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f"),
  n: BigInt("0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141"),
  h: BigInt(1),
  a: BigInt(0),
  b: BigInt(7),
  Gx: BigInt("0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"),
  Gy: BigInt("0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8")
};
var secp256k1_ENDO = {
  beta: BigInt("0x7ae96a2b657c07106e64479eac3434e99cf0497512f58995c1396c28719501ee"),
  basises: [
    [BigInt("0x3086d221a7d46bcde86c90e49284eb15"), -BigInt("0xe4437ed6010e88286f547fa90abfe4c3")],
    [BigInt("0x114ca50f7a8e2f3f657c1108d9d44cfd8"), BigInt("0x3086d221a7d46bcde86c90e49284eb15")]
  ]
};
var _0n5 = /* @__PURE__ */ BigInt(0);
var _2n3 = /* @__PURE__ */ BigInt(2);
function sqrtMod(y) {
  const P = secp256k1_CURVE.p;
  const _3n3 = BigInt(3), _6n = BigInt(6), _11n = BigInt(11), _22n = BigInt(22);
  const _23n = BigInt(23), _44n = BigInt(44), _88n = BigInt(88);
  const b2 = y * y * y % P;
  const b3 = b2 * b2 * y % P;
  const b6 = pow2(b3, _3n3, P) * b3 % P;
  const b9 = pow2(b6, _3n3, P) * b3 % P;
  const b11 = pow2(b9, _2n3, P) * b2 % P;
  const b22 = pow2(b11, _11n, P) * b11 % P;
  const b44 = pow2(b22, _22n, P) * b22 % P;
  const b88 = pow2(b44, _44n, P) * b44 % P;
  const b176 = pow2(b88, _88n, P) * b88 % P;
  const b220 = pow2(b176, _44n, P) * b44 % P;
  const b223 = pow2(b220, _3n3, P) * b3 % P;
  const t1 = pow2(b223, _23n, P) * b22 % P;
  const t2 = pow2(t1, _6n, P) * b2 % P;
  const root = pow2(t2, _2n3, P);
  if (!Fpk1.eql(Fpk1.sqr(root), y))
    throw new Error("Cannot find square root");
  return root;
}
var Fpk1 = Field(secp256k1_CURVE.p, { sqrt: sqrtMod });
var Pointk1 = /* @__PURE__ */ weierstrass(secp256k1_CURVE, {
  Fp: Fpk1,
  endo: secp256k1_ENDO
});
var TAGGED_HASH_PREFIXES = {};
function taggedHash(tag, ...messages) {
  let tagP = TAGGED_HASH_PREFIXES[tag];
  if (tagP === void 0) {
    const tagH = sha256(asciiToBytes(tag));
    tagP = concatBytes(tagH, tagH);
    TAGGED_HASH_PREFIXES[tag] = tagP;
  }
  return sha256(concatBytes(tagP, ...messages));
}
var pointToBytes = (point) => point.toBytes(true).slice(1);
var hasEven = (y) => y % _2n3 === _0n5;
function schnorrGetExtPubKey(priv) {
  const { Fn, BASE } = Pointk1;
  const d_ = Fn.fromBytes(priv);
  const p = BASE.multiply(d_);
  const scalar = hasEven(p.y) ? d_ : Fn.neg(d_);
  return { scalar, bytes: pointToBytes(p) };
}
function lift_x(x) {
  const Fp = Fpk1;
  if (!Fp.isValidNot0(x))
    throw new Error("invalid x: Fail if x \u2265 p");
  const xx = Fp.create(x * x);
  const c = Fp.create(xx * x + BigInt(7));
  let y = Fp.sqrt(c);
  if (!hasEven(y))
    y = Fp.neg(y);
  const p = Pointk1.fromAffine({ x, y });
  p.assertValidity();
  return p;
}
var num = bytesToNumberBE;
function challenge(...args) {
  return Pointk1.Fn.create(num(taggedHash("BIP0340/challenge", ...args)));
}
function schnorrGetPublicKey(secretKey) {
  return schnorrGetExtPubKey(secretKey).bytes;
}
function schnorrSign(message, secretKey, auxRand = randomBytes(32)) {
  const { Fn } = Pointk1;
  const m = abytes(message, void 0, "message");
  const { bytes: px, scalar: d } = schnorrGetExtPubKey(secretKey);
  const a = abytes(auxRand, 32, "auxRand");
  const t = Fn.toBytes(d ^ num(taggedHash("BIP0340/aux", a)));
  const rand = taggedHash("BIP0340/nonce", t, px, m);
  const { bytes: rx, scalar: k } = schnorrGetExtPubKey(rand);
  const e = challenge(rx, px, m);
  const sig = new Uint8Array(64);
  sig.set(rx, 0);
  sig.set(Fn.toBytes(Fn.create(k + e * d)), 32);
  if (!schnorrVerify(sig, m, px))
    throw new Error("sign: Invalid signature produced");
  return sig;
}
function schnorrVerify(signature, message, publicKey) {
  const { Fp, Fn, BASE } = Pointk1;
  const sig = abytes(signature, 64, "signature");
  const m = abytes(message, void 0, "message");
  const pub = abytes(publicKey, 32, "publicKey");
  try {
    const P = lift_x(num(pub));
    const r = num(sig.subarray(0, 32));
    if (!Fp.isValidNot0(r))
      return false;
    const s = num(sig.subarray(32, 64));
    if (!Fn.isValidNot0(s))
      return false;
    const e = challenge(Fn.toBytes(r), pointToBytes(P), m);
    const R = BASE.multiplyUnsafe(s).add(P.multiplyUnsafe(Fn.neg(e)));
    const { x, y } = R.toAffine();
    if (R.is0() || !hasEven(y) || x !== r)
      return false;
    return true;
  } catch (error) {
    return false;
  }
}
var schnorr = /* @__PURE__ */ (() => {
  const size = 32;
  const seedLength = 48;
  const randomSecretKey = (seed = randomBytes(seedLength)) => {
    return mapHashToField(seed, secp256k1_CURVE.n);
  };
  return {
    keygen: createKeygen(randomSecretKey, schnorrGetPublicKey),
    getPublicKey: schnorrGetPublicKey,
    sign: schnorrSign,
    verify: schnorrVerify,
    Point: Pointk1,
    utils: {
      randomSecretKey,
      taggedHash,
      lift_x,
      pointToBytes
    },
    lengths: {
      secretKey: size,
      publicKey: size,
      publicKeyHasPrefix: false,
      signature: size * 2,
      seed: seedLength
    }
  };
})();

// ../../boyband-340/src/node_modules/nostr-tools/lib/esm/pure.js
var utf8Decoder = new TextDecoder("utf-8");
var utf8Encoder = new TextEncoder();
function isHex32(input) {
  if (input.length !== 64)
    return false;
  for (let i2 = 0; i2 < 64; i2++) {
    let cc = input.charCodeAt(i2);
    if (isNaN(cc) || cc < 48 || cc > 102 || cc > 57 && cc < 97) {
      return false;
    }
  }
  return true;
}
var verifiedSymbol = Symbol("verified");
var isRecord = (obj) => obj instanceof Object;
function validateEvent(event) {
  if (!isRecord(event))
    return false;
  if (typeof event.kind !== "number")
    return false;
  if (typeof event.content !== "string")
    return false;
  if (typeof event.created_at !== "number")
    return false;
  if (typeof event.pubkey !== "string")
    return false;
  if (!isHex32(event.pubkey))
    return false;
  if (!Array.isArray(event.tags))
    return false;
  for (let i2 = 0; i2 < event.tags.length; i2++) {
    let tag = event.tags[i2];
    if (!Array.isArray(tag))
      return false;
    for (let j = 0; j < tag.length; j++) {
      if (typeof tag[j] !== "string")
        return false;
    }
  }
  return true;
}
var JS = class {
  generateSecretKey() {
    return schnorr.utils.randomSecretKey();
  }
  getPublicKey(secretKey) {
    return bytesToHex(schnorr.getPublicKey(secretKey));
  }
  finalizeEvent(t, secretKey) {
    const event = t;
    event.pubkey = bytesToHex(schnorr.getPublicKey(secretKey));
    event.id = getEventHash(event);
    event.sig = bytesToHex(schnorr.sign(hexToBytes(getEventHash(event)), secretKey));
    event[verifiedSymbol] = true;
    return event;
  }
  verifyEvent(event) {
    if (typeof event[verifiedSymbol] === "boolean")
      return event[verifiedSymbol];
    try {
      const hash = getEventHash(event);
      if (hash !== event.id) {
        event[verifiedSymbol] = false;
        return false;
      }
      const valid = schnorr.verify(hexToBytes(event.sig), hexToBytes(hash), hexToBytes(event.pubkey));
      event[verifiedSymbol] = valid;
      return valid;
    } catch (err) {
      event[verifiedSymbol] = false;
      return false;
    }
  }
};
function serializeEvent(evt) {
  if (!validateEvent(evt))
    throw new Error("can't serialize event with wrong or missing properties");
  return JSON.stringify([0, evt.pubkey, evt.created_at, evt.kind, evt.tags, evt.content]);
}
function getEventHash(event) {
  let eventHash = sha256(utf8Encoder.encode(serializeEvent(event)));
  return bytesToHex(eventHash);
}
var i = new JS();
var generateSecretKey = i.generateSecretKey;
var getPublicKey = i.getPublicKey;
var finalizeEvent = i.finalizeEvent;
var verifyEvent = i.verifyEvent;

// server/push-core.mjs
var AUTH_KIND = 27235;
var HEX64 = /^[0-9a-f]{64}$/;
var MAX_SKEW_SECONDS = 120;
function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}
var AuthError = class extends Error {
};
function verifyAuth(header, { path, body, nowSeconds = Math.floor(Date.now() / 1e3), replay }) {
  if (typeof header !== "string" || !header.startsWith("Nostr ")) throw new AuthError("missing signature");
  let event;
  try {
    event = JSON.parse(Buffer.from(header.slice(6).trim(), "base64").toString("utf8"));
  } catch {
    throw new AuthError("unreadable signature");
  }
  if (!event || event.kind !== AUTH_KIND || !HEX64.test(event.pubkey || "")) throw new AuthError("wrong signature kind");
  const tag = (name) => Array.isArray(event.tags) ? event.tags.find((item) => Array.isArray(item) && item[0] === name)?.[1] : void 0;
  if (tag("u") !== path) throw new AuthError("signature is for another path");
  if (tag("method") !== "POST") throw new AuthError("signature is for another method");
  if (tag("payload") !== sha256Hex(body)) throw new AuthError("signature does not match the body");
  if (!Number.isInteger(event.created_at) || Math.abs(event.created_at - nowSeconds) > MAX_SKEW_SECONDS) {
    throw new AuthError("signature is too old or the phone clock is off");
  }
  let valid = false;
  try {
    valid = verifyEvent({
      id: event.id,
      pubkey: event.pubkey,
      created_at: event.created_at,
      kind: event.kind,
      tags: event.tags,
      content: event.content,
      sig: event.sig
    });
  } catch {
    valid = false;
  }
  if (!valid) throw new AuthError("bad signature");
  if (replay) {
    if (replay.has(event.id)) throw new AuthError("signature already used");
    replay.set(event.id, nowSeconds);
    for (const [id, at] of replay) {
      if (at < nowSeconds - MAX_SKEW_SECONDS * 2) replay.delete(id);
      else break;
    }
  }
  return event.pubkey;
}

// server/stuck-guard.mjs
import { Worker } from "node:worker_threads";
import { writeFileSync, existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
var WORKER_CODE = [
  "const { parentPort, workerData } = require('node:worker_threads');",
  "const { writeFileSync } = require('node:fs');",
  "const { staleMs, marker } = workerData;",
  "let last = Date.now();",
  "parentPort.on('message', () => { last = Date.now(); });",
  "setInterval(() => {",
  "  if (Date.now() - last > staleMs) {",
  "    try { writeFileSync(marker, JSON.stringify({ at: Date.now() }), { mode: 0o600 }); } catch {}",
  "    process.kill(process.pid, 'SIGKILL');",
  "  }",
  "}, 5000);"
].join("\n");
function startStuckGuard({ dataDir, name, staleMs = 9e4, beatMs = 5e3 }) {
  const marker = join(dataDir, "caretaker-" + name + "-restart.json");
  let worker;
  try {
    worker = new Worker(WORKER_CODE, { eval: true, workerData: { staleMs, marker } });
    worker.unref();
  } catch {
    return null;
  }
  const beat = setInterval(() => {
    try {
      worker.postMessage(1);
    } catch {
    }
  }, beatMs);
  beat.unref?.();
  if (process.env.EYES_TEST_FREEZE === "1") {
    process.on("SIGUSR2", () => {
      const end = Date.now() + Number(process.env.EYES_TEST_FREEZE_MS || 6e5);
      while (Date.now() < end) {
      }
    });
  }
  return {
    marker,
    /** Returns true once if the previous run was ended by the guard. */
    tookMarker() {
      try {
        if (!existsSync(marker)) return false;
        unlinkSync(marker);
        return true;
      } catch {
        return false;
      }
    },
    stop() {
      clearInterval(beat);
      void worker.terminate();
    },
    writeMarker() {
      try {
        writeFileSync(marker, "{}");
      } catch {
      }
    }
  };
}

// server/guide-core.mjs
import { existsSync as existsSync2, mkdirSync, statSync, readFileSync, writeFileSync as writeFileSync2, renameSync } from "node:fs";
import { join as join2 } from "node:path";
import { createHash as createHash2 } from "node:crypto";
import { gunzipSync } from "node:zlib";

// server/safe-fetch.mjs
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
var MAX_REDIRECTS = 5;
function v4Parts(ip) {
  const p = ip.split(".").map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? p : null;
}
function isPrivateAddress(ip) {
  let s = String(ip || "").toLowerCase().replace(/^\[|\]$/g, "");
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (mapped) s = mapped[1];
  const v4 = v4Parts(s);
  if (v4) {
    const [a, b] = v4;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (isIP(s) === 6) {
    if (s === "::" || s === "::1") return true;
    if (/^f[cd]/.test(s)) return true;
    if (/^fe[89ab]/.test(s)) return true;
    if (/^ff/.test(s)) return true;
    return false;
  }
  return false;
}
function hostOf(u) {
  try {
    return new URL(u).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return "";
  }
}
async function resolveAll(host, lookupImpl) {
  if (isIP(host)) return [host];
  if (host === "localhost" || host.endsWith(".localhost")) return ["127.0.0.1"];
  const got = await lookupImpl(host, { all: true });
  return (Array.isArray(got) ? got : [got]).map((x) => typeof x === "string" ? x : x.address);
}
async function checkUrl(url, { allowedPrivateHosts = [], lookupImpl = lookup } = {}) {
  let u;
  try {
    u = new URL(String(url));
  } catch {
    throw new Error("bad url");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("bad protocol");
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) throw new Error("no host");
  const addrs = await resolveAll(host, lookupImpl);
  if (!addrs.length) throw new Error("no address");
  if (addrs.some((a) => isPrivateAddress(a))) {
    const allowed = allowedPrivateHosts.map((h) => String(h || "").toLowerCase().replace(/^\[|\]$/g, "")).filter(Boolean);
    if (!allowed.includes(host)) throw new Error("private address blocked");
  }
  return u;
}
async function readLimited(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== "function") {
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length > maxBytes ? { tooBig: true } : { buf };
  }
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (; ; ) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      try {
        await reader.cancel();
      } catch {
      }
      return { tooBig: true };
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return { buf: Buffer.concat(chunks) };
}
async function safeFetchBytes(url, { maxBytes, timeoutMs = 2e4, fetchImpl = fetch, allowedPrivateHosts = [], lookupImpl = lookup, checkPrivate = true } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let current = String(url);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (checkPrivate) await checkUrl(current, { allowedPrivateHosts, lookupImpl });
      else {
        const u = new URL(current);
        if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("bad protocol");
      }
      const r = await fetchImpl(current, { signal: ctrl.signal, redirect: "manual" });
      const loc = r.headers?.get?.("location");
      if ([301, 302, 303, 307, 308].includes(r.status) || r.status === 0 && loc) {
        try {
          await r.body?.cancel?.();
        } catch {
        }
        if (!loc) return { ok: false, status: r.status };
        current = new URL(loc, current).toString();
        continue;
      }
      const type = String(r.headers?.get?.("content-type") || "");
      if (!r.ok) {
        try {
          await r.body?.cancel?.();
        } catch {
        }
        return { ok: false, status: r.status, type };
      }
      const got = await readLimited(r, maxBytes);
      if (got.tooBig) return { ok: false, status: 0, tooBig: true, type };
      return { ok: true, status: r.status, buf: got.buf, type };
    }
    return { ok: false, status: 0, blocked: true };
  } catch (e) {
    return { ok: false, status: 0, blocked: /private|protocol|bad url|no host/.test(String(e?.message || "")) };
  } finally {
    clearTimeout(timer);
  }
}

// server/guide-core.mjs
var MAX_GUIDE_BYTES = 80 * 1024 * 1024;
var GUIDE_REFRESH_MS = 6 * 60 * 60 * 1e3;
var LOGO_MAX_BYTES = 512 * 1024;
var LOGO_TTL_MS = 7 * 24 * 60 * 60 * 1e3;
var LOGO_FAIL_TTL_MS = 6 * 60 * 60 * 1e3;
function guideUrlFor(playlistUrl, headerText = "") {
  const header = String(headerText || "").split(/\r?\n/, 3).join("\n");
  const m = /(?:url-tvg|x-tvg-url)="([^"]+)"/i.exec(header);
  if (m) {
    const first = m[1].split(",")[0].trim();
    try {
      const u = new URL(first);
      if (u.protocol === "http:" || u.protocol === "https:") return u.toString();
    } catch {
    }
  }
  try {
    const u = new URL(String(playlistUrl || ""));
    const user = u.searchParams.get("username");
    const pass = u.searchParams.get("password");
    if (!user || !pass) return "";
    const path = u.pathname.replace(/\/(get|playlist)\.php$/i, "/xmltv.php");
    if (path === u.pathname && !/\.php$/i.test(u.pathname)) return "";
    const g = new URL(u.origin + path);
    g.searchParams.set("username", user);
    g.searchParams.set("password", pass);
    return g.toString();
  } catch {
    return "";
  }
}
function parseXmltvTime(value) {
  const m = /^\s*(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-]\d{4})?/.exec(String(value || ""));
  if (!m) return NaN;
  let t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  if (m[7]) {
    const sign = m[7][0] === "-" ? -1 : 1;
    t -= sign * (+m[7].slice(1, 3) * 60 + +m[7].slice(3, 5)) * 6e4;
  }
  return t;
}
function decodeEntities(s) {
  return String(s || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => {
    try {
      return String.fromCodePoint(+n);
    } catch {
      return "";
    }
  }).replace(/&#x([0-9a-f]+);/gi, (_, n) => {
    try {
      return String.fromCodePoint(parseInt(n, 16));
    } catch {
      return "";
    }
  }).replace(/&amp;/g, "&").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
}
function attr(tag, name) {
  const m = new RegExp("\\s" + name + '="([^"]*)"', "i").exec(tag);
  return m ? m[1] : "";
}
function parseXmltv(text, wanted, { from = 0, to = Infinity } = {}) {
  const out = /* @__PURE__ */ new Map();
  const src = String(text || "");
  const re = /<programme\b([^>]*)>([\s\S]*?)<\/programme>/gi;
  let m;
  while (m = re.exec(src)) {
    const head = m[1];
    const ch = decodeEntities(attr(head, "channel")).toLowerCase();
    if (!ch || wanted && !wanted.has(ch)) continue;
    const start = parseXmltvTime(attr(head, "start"));
    let stop = parseXmltvTime(attr(head, "stop"));
    if (!Number.isFinite(start)) continue;
    if (!Number.isFinite(stop) || stop <= start) stop = start + 60 * 6e4;
    if (stop <= from || start >= to) continue;
    const body = m[2];
    const t = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(body);
    const s = /<sub-title\b[^>]*>([\s\S]*?)<\/sub-title>/i.exec(body);
    const title = decodeEntities(t ? t[1] : "").slice(0, 140);
    if (!title) continue;
    const sub = decodeEntities(s ? s[1] : "").slice(0, 140);
    if (!out.has(ch)) out.set(ch, []);
    out.get(ch).push({ start, stop, title, sub });
  }
  for (const list of out.values()) list.sort((a, b) => a.start - b.start);
  return out;
}
function nowNext(list, now) {
  let nowP = null;
  let nextP = null;
  for (const p of list || []) {
    if (p.start <= now && now < p.stop) {
      if (!nowP) nowP = p;
      continue;
    }
    if (p.start > now) {
      nextP = p;
      break;
    }
  }
  return { now: nowP, next: nextP };
}
function createGuideStore({ dataDir, fetchImpl = fetch, now = () => Date.now(), log = () => {
} } = {}) {
  const cachePath = dataDir ? join2(dataDir, "guide-cache.json") : null;
  const logoDir = dataDir ? join2(dataDir, "logo-cache") : null;
  let programmes = /* @__PURE__ */ new Map();
  let fetchedAt = 0;
  let status = "none";
  let loading = null;
  const logoMemo = /* @__PURE__ */ new Map();
  const logoFails = /* @__PURE__ */ new Map();
  const logoPending = /* @__PURE__ */ new Map();
  if (cachePath && existsSync2(cachePath)) {
    try {
      const c = JSON.parse(readFileSync(cachePath, "utf8"));
      programmes = new Map(Object.entries(c.programmes || {}));
      fetchedAt = Number(c.fetchedAt) || 0;
      status = programmes.size ? "ok" : "none";
    } catch {
    }
  }
  function saveCache() {
    if (!cachePath) return;
    try {
      mkdirSync(dataDir, { recursive: true, mode: 448 });
      const tmp = cachePath + ".tmp";
      writeFileSync2(tmp, JSON.stringify({ fetchedAt, programmes: Object.fromEntries(programmes) }), { mode: 384 });
      renameSync(tmp, cachePath);
    } catch {
    }
  }
  async function fetchBytes(url, maxBytes, timeoutMs, { playlistUrl = "" } = {}) {
    const r = await safeFetchBytes(url, { maxBytes, timeoutMs, fetchImpl, allowedPrivateHosts: [hostOf(playlistUrl)] });
    if (!r.ok) return { ok: false, status: r.status, tooBig: r.tooBig };
    let buf = r.buf;
    if (buf.length > 2 && buf[0] === 31 && buf[1] === 139) {
      try {
        buf = gunzipSync(buf, { maxOutputLength: maxBytes * 4 });
      } catch {
        return { ok: false };
      }
    }
    return { ok: true, buf, type: r.type || "" };
  }
  async function ensure(catalog, { force = false } = {}) {
    if (loading) return loading;
    if (!force && fetchedAt && now() - fetchedAt < GUIDE_REFRESH_MS) return status;
    loading = (async () => {
      try {
        const playlistUrl = catalog.playlistUrlForGuide?.() || "";
        lastCatalog = catalog;
        if (!playlistUrl) {
          status = "none";
          return status;
        }
        const pl = await fetchBytes(playlistUrl, 24 * 1024 * 1024, 2e4, { playlistUrl });
        const header = pl.ok ? pl.buf.toString("utf8", 0, 2e3) : "";
        const guideUrl = guideUrlFor(playlistUrl, header);
        if (!guideUrl) {
          status = "no-guide";
          fetchedAt = now();
          return status;
        }
        const g = await fetchBytes(guideUrl, MAX_GUIDE_BYTES, 6e4, { playlistUrl });
        if (!g.ok) {
          status = programmes.size ? "ok" : "failed";
          fetchedAt = programmes.size ? fetchedAt : now() - GUIDE_REFRESH_MS + 15 * 6e4;
          return status;
        }
        const wanted = new Set(catalog.allChannels().map((c) => String(c.tvgId || "").toLowerCase()).filter(Boolean));
        const t = now();
        const parsed = parseXmltv(g.buf.toString("utf8"), wanted, { from: t - 6 * 60 * 6e4, to: t + 48 * 60 * 6e4 });
        programmes = parsed;
        fetchedAt = t;
        status = parsed.size ? "ok" : "no-guide";
        saveCache();
        log(`guide loaded for ${parsed.size} channels`);
        return status;
      } finally {
        loading = null;
      }
    })();
    return loading;
  }
  function guideFor(channels) {
    const t = now();
    const entries = {};
    for (const ch of channels) {
      const list = programmes.get(String(ch.tvgId || "").toLowerCase());
      if (!list) continue;
      const { now: n, next: x } = nowNext(list, t);
      if (!n && !x) continue;
      const clean2 = (p) => p ? { title: p.title, sub: p.sub || "", start: p.start, stop: p.stop } : null;
      entries[ch.id] = { now: clean2(n), next: clean2(x) };
    }
    return { ok: true, status, updatedAt: fetchedAt, now: t, entries };
  }
  function logoKey(url) {
    return createHash2("sha256").update(url).digest("hex").slice(0, 32);
  }
  let lastCatalog = null;
  async function logo(channel) {
    const url = String(channel?.logo || "");
    if (!/^https?:\/\//i.test(url)) return null;
    const key = logoKey(url);
    if (logoMemo.has(key)) return logoMemo.get(key);
    const failedAt = logoFails.get(key) || 0;
    if (failedAt && now() - failedAt < LOGO_FAIL_TTL_MS) return null;
    if (logoPending.has(key)) return logoPending.get(key);
    const job = (async () => {
      const file = logoDir ? join2(logoDir, key) : null;
      const meta = file ? file + ".type" : null;
      try {
        if (file && existsSync2(file) && now() - statSync(file).mtimeMs < LOGO_TTL_MS) {
          const cachedType = existsSync2(meta) ? readFileSync(meta, "utf8") : "image/png";
          if (/svg/i.test(cachedType)) return null;
          const hit = { buf: readFileSync(file), type: cachedType };
          logoMemo.set(key, hit);
          return hit;
        }
      } catch {
      }
      const r = await fetchBytes(url, LOGO_MAX_BYTES, 1e4, { playlistUrl: lastCatalog?.playlistUrlForGuide?.() || "" });
      const type = (r.type || "").split(";")[0].trim().toLowerCase();
      if (!r.ok || !/^image\/(png|jpeg|jpg|webp|gif)$/.test(type)) {
        logoFails.set(key, now());
        return null;
      }
      const got = { buf: r.buf, type: type === "image/jpg" ? "image/jpeg" : type };
      logoMemo.set(key, got);
      try {
        if (file) {
          mkdirSync(logoDir, { recursive: true, mode: 448 });
          writeFileSync2(file, got.buf, { mode: 384 });
          writeFileSync2(meta, got.type, { mode: 384 });
        }
      } catch {
      }
      return got;
    })().finally(() => logoPending.delete(key));
    logoPending.set(key, job);
    return job;
  }
  return { ensure, guideFor, logo, status: () => status, useCatalog: (c) => {
    lastCatalog = c;
  } };
}

// server/stream-core.mjs
import { createHash as createHash3, randomBytes as randomBytes2 } from "node:crypto";
import { spawn } from "node:child_process";
import {
  chmodSync,
  createReadStream,
  existsSync as existsSync3,
  mkdirSync as mkdirSync2,
  readFileSync as readFileSync2,
  rmSync,
  statSync as statSync2,
  writeFileSync as writeFileSync3
} from "node:fs";
import { join as join3 } from "node:path";

// src/m3u.js
var SMALL_CAPS_MAP = {
  "\u1D34": "H",
  "\u1D30": "D",
  "\u1DA0": "F",
  "\u1D58": "U",
  "\u02E2": "S",
  "\u1D3F": "R",
  "\u1D2C": "A",
  "\u1D42": "W",
  "\u1D37": "K",
  "\u1D3E": "P",
  "\u1D40": "T",
  "\u2C7D": "V",
  "\u1D2E": "B",
  "\u1D9C": "C",
  "\u1D31": "E",
  "\u1D33": "G",
  "\u1D35": "I",
  "\u1D36": "J",
  "\u1D38": "L",
  "\u1D39": "M",
  "\u1D3A": "N",
  "\u1D3C": "O",
  "\u1D60": "Q",
  "\u1D41": "U",
  "\u2074": "4",
  "\u2076": "6",
  "\u2070": "0",
  "\xB3": "3",
  "\u2078": "8",
  "\xB2": "2",
  "\xB9": "1",
  "\u2075": "5",
  "\u2077": "7",
  "\u2079": "9",
  "\u1D43": "a",
  "\u1D47": "b",
  "\u1D48": "d",
  "\u1D49": "e",
  "\u1D4D": "g",
  "\u02B0": "h",
  "\u2071": "i",
  "\u02B2": "j",
  "\u1D4F": "k",
  "\u02E1": "l",
  "\u1D50": "m",
  "\u207F": "n",
  "\u1D52": "o",
  "\u1D56": "p",
  "\u02B3": "r",
  "\u1D57": "t",
  "\u1D5B": "v",
  "\u02B7": "w",
  "\u02E3": "x",
  "\u02B8": "y",
  "\u1DBB": "z",
  "\u1D00": "A",
  "\u0299": "B",
  "\u1D04": "C",
  "\u1D05": "D",
  "\u1D07": "E",
  "\uA730": "F",
  "\u0262": "G",
  "\u029C": "H",
  "\u026A": "I",
  "\u1D0A": "J",
  "\u1D0B": "K",
  "\u029F": "L",
  "\u1D0D": "M",
  "\u0274": "N",
  "\u1D0F": "O",
  "\u1D18": "P",
  "\u0280": "R",
  "\u1D1B": "T",
  "\u1D1C": "U",
  "\u1D20": "V",
  "\u1D21": "W",
  "\u028F": "Y",
  "\u1D22": "Z"
};
var SMALL_CAPS_RE = new RegExp("[" + Object.keys(SMALL_CAPS_MAP).join("") + "]", "g");
var WIN1252_REVERSE = /* @__PURE__ */ new Map([
  [8364, 128],
  [8218, 130],
  [402, 131],
  [8222, 132],
  [8230, 133],
  [8224, 134],
  [8225, 135],
  [710, 136],
  [8240, 137],
  [352, 138],
  [8249, 139],
  [338, 140],
  [381, 142],
  [8216, 145],
  [8217, 146],
  [8220, 147],
  [8221, 148],
  [8226, 149],
  [8211, 150],
  [8212, 151],
  [732, 152],
  [8482, 153],
  [353, 154],
  [8250, 155],
  [339, 156],
  [382, 158],
  [376, 159]
]);
function repairMojibake(input) {
  const s = String(input || "");
  if (!s) return "";
  if (!/[\u00C2-\u00F4]/.test(s)) return s;
  const bytes = [];
  let canConvert = true;
  for (let i2 = 0; i2 < s.length; i2 += 1) {
    const code = s.charCodeAt(i2);
    if (code <= 255) {
      bytes.push(code);
    } else if (WIN1252_REVERSE.has(code)) {
      bytes.push(WIN1252_REVERSE.get(code));
    } else {
      canConvert = false;
      break;
    }
  }
  if (!canConvert) return s;
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
    return decoded;
  } catch {
    return s;
  }
}
function decodeM3uBytes(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return text.replace(/^\uFEFF/, "");
}
function cleanChannelText(raw) {
  const fixed = repairMojibake(String(raw || "").replace(/^\uFEFF/, ""));
  return fixed.replace(SMALL_CAPS_RE, (ch) => SMALL_CAPS_MAP[ch] || ch).replace(/\s+/g, " ").trim();
}
function parseM3u(text) {
  const cleanedText = String(text || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = cleanedText.split("\n");
  const channels = [];
  let pending = null;
  for (let i2 = 0; i2 < lines.length; i2 += 1) {
    const line = lines[i2].trim();
    if (!line) continue;
    if (line.startsWith("#EXTINF:")) {
      const comma = line.lastIndexOf(",");
      const attrsPart = comma >= 0 ? line.slice(8, comma) : line.slice(8);
      const displayName = cleanChannelText(comma >= 0 ? line.slice(comma + 1) : "");
      const attr2 = (key) => {
        const re = new RegExp(key + '="([^"]*)"', "i");
        const m = attrsPart.match(re);
        return m ? cleanChannelText(m[1]) : "";
      };
      const tvgId = attr2("tvg-id");
      const tvgName = attr2("tvg-name");
      const group = attr2("group-title") || "Other";
      const logo = (() => {
        const re = /tvg-logo="([^"]*)"/i;
        const m = attrsPart.match(re);
        return m ? m[1].trim() : "";
      })();
      pending = {
        name: displayName || tvgName || tvgId || "Untitled channel",
        tvgId,
        tvgName,
        group,
        logo
      };
      continue;
    }
    if (line.startsWith("#")) continue;
    if (/^https?:\/\//i.test(line)) {
      const info = pending || { name: `Channel ${channels.length + 1}`, tvgId: "", tvgName: "", group: "Other", logo: "" };
      channels.push({
        id: `ch-${channels.length}`,
        name: info.name.slice(0, 120),
        tvgId: info.tvgId.slice(0, 80),
        tvgName: info.tvgName.slice(0, 120),
        group: info.group.slice(0, 80) || "Other",
        logo: /^https?:\/\//i.test(info.logo) ? info.logo : "",
        url: line
      });
      pending = null;
    } else {
      pending = null;
    }
  }
  return channels;
}
function sanitizeChannel(ch) {
  return {
    id: String(ch.id || ""),
    name: String(ch.name || ""),
    tvgId: String(ch.tvgId || ""),
    group: String(ch.group || "Other"),
    logo: ""
    // 3.3.0: logo links are not sent to phones (they may point at the provider); logos come through /stream/logo
  };
}
function channelGroups(channels) {
  const set = /* @__PURE__ */ new Set();
  for (const ch of channels || []) set.add(ch.group || "Other");
  return [...set].sort((a, b) => a.localeCompare(b));
}
function filterChannels(channels, { query = "", group = "" } = {}) {
  const q = String(query || "").trim().toLowerCase();
  const g = String(group || "").trim();
  return (channels || []).filter((ch) => {
    if (g && ch.group !== g) return false;
    if (!q) return true;
    return ch.name.toLowerCase().includes(q) || (ch.group || "").toLowerCase().includes(q) || (ch.tvgId || "").toLowerCase().includes(q);
  });
}

// server/stream-core.mjs
var SESSION_ID = /^[0-9a-f]{32}$/;
var HLS_FILE = /^(index\.m3u8|seg_\d{5}\.ts)$/;
var MAX_M3U_BYTES = 24 * 1024 * 1024;
function maskStreamUrl(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    return `${u.protocol}//${u.host}/\u2026`;
  } catch {
    return "<provider>";
  }
}
function validateStreamUrl(raw) {
  const s = String(raw || "").trim();
  if (!s || s.length > 2048 || /[\u0000-\u001f\u007f]/.test(s)) return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (!u.hostname) return null;
  return u.toString();
}
function clampMaxStreams(val) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(2, n);
}
function stableChannelId(ch, index) {
  const hash = createHash3("sha256").update(`${ch.tvgId || ""}|${ch.group || ""}|${ch.name || ""}|${index}`).digest("hex").slice(0, 12);
  return `ch-${hash}`;
}
function buildFfmpegArgs(url, outDir, mode = "copy") {
  const base = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-reconnect",
    "1",
    "-reconnect_streamed",
    "1",
    "-reconnect_delay_max",
    "3",
    "-i",
    url,
    "-map",
    "0:v:0?",
    "-map",
    "0:a:0?"
  ];
  let codec;
  if (mode === "transcode") {
    codec = [
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-tune",
      "zerolatency",
      "-pix_fmt",
      "yuv420p",
      "-g",
      "48",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-ac",
      "2"
    ];
  } else if (mode === "audio-aac") {
    codec = ["-c:v", "copy", "-c:a", "aac", "-b:a", "128k", "-ac", "2"];
  } else {
    codec = ["-c", "copy"];
  }
  const hls = [
    "-f",
    "hls",
    "-hls_time",
    "2",
    "-hls_list_size",
    "6",
    "-hls_flags",
    "delete_segments+append_list+omit_endlist",
    "-hls_segment_filename",
    join3(outDir, "seg_%05d.ts"),
    join3(outDir, "index.m3u8")
  ];
  return [...base, ...codec, ...hls];
}
function looksLikeProviderBusy(stderrText) {
  const s = String(stderrText || "").toLowerCase();
  return /403|429|503|453|too many|max.*conn|limit|busy|server returned 4|server returned 5|connection refused/.test(s);
}
function killProc(proc) {
  if (!proc || proc.killed) return;
  try {
    proc.kill("SIGTERM");
  } catch {
  }
  const t = setTimeout(() => {
    try {
      if (!proc.killed) proc.kill("SIGKILL");
    } catch {
    }
  }, 1500);
  t.unref?.();
}
function createCatalogStore({ dataDir, fetchImpl = fetch, now = () => Date.now() } = {}) {
  const configPath = dataDir ? join3(dataDir, "config.json") : null;
  let config = {
    playlistUrl: "",
    maxStreams: 1,
    updatedAt: 0
  };
  let safeChannels = [];
  let groups = [];
  let urlById = /* @__PURE__ */ new Map();
  let channelById = /* @__PURE__ */ new Map();
  let logoById = /* @__PURE__ */ new Map();
  if (configPath && existsSync3(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync2(configPath, "utf8"));
      config.playlistUrl = validateStreamUrl(parsed.playlistUrl) || "";
      config.maxStreams = clampMaxStreams(parsed.maxStreams);
      config.updatedAt = Number(parsed.updatedAt) || 0;
    } catch {
    }
  }
  function saveConfig() {
    if (!configPath) return;
    mkdirSync2(dataDir, { recursive: true, mode: 448 });
    writeFileSync3(configPath, JSON.stringify(config), { mode: 384 });
    try {
      chmodSync(configPath, 384);
    } catch {
    }
  }
  function indexM3uText(text) {
    const parsed = parseM3u(text);
    const nextSafe = [];
    const nextUrls = /* @__PURE__ */ new Map();
    const nextById = /* @__PURE__ */ new Map();
    const nextLogo = /* @__PURE__ */ new Map();
    for (let i2 = 0; i2 < parsed.length; i2 += 1) {
      const raw = parsed[i2];
      const id = stableChannelId(raw, i2);
      const safe = sanitizeChannel({ ...raw, id });
      nextSafe.push(safe);
      nextUrls.set(id, raw.url);
      nextById.set(id, safe);
      if (/^https?:\/\//i.test(String(raw.logo || ""))) nextLogo.set(id, String(raw.logo));
    }
    safeChannels = nextSafe;
    groups = channelGroups(nextSafe);
    urlById = nextUrls;
    channelById = nextById;
    logoById = nextLogo;
    config.updatedAt = now();
    return nextSafe.length;
  }
  async function refresh() {
    if (!config.playlistUrl) {
      return { ok: false, error: "No Umbrel M3U playlist link is saved yet." };
    }
    try {
      const got = await safeFetchBytes(config.playlistUrl, { maxBytes: MAX_M3U_BYTES, timeoutMs: 2e4, fetchImpl, allowedPrivateHosts: [hostOf(config.playlistUrl)] });
      const r = { ok: got.ok, status: got.status };
      if (got.tooBig) {
        return { ok: false, error: "Playlist file is too large (24 MB max)." };
      }
      if (!r.ok) {
        return {
          ok: false,
          error: `Playlist server at ${maskStreamUrl(config.playlistUrl)} returned HTTP ${r.status}.`
        };
      }
      const buf = new Uint8Array(got.buf);
      const text = decodeM3uBytes(buf);
      const count = indexM3uText(text);
      if (!count) {
        return { ok: false, error: "No channels were found in that playlist." };
      }
      saveConfig();
      return { ok: true, channelCount: count, updatedAt: config.updatedAt };
    } catch {
      return {
        ok: false,
        error: `Could not reach ${maskStreamUrl(config.playlistUrl)} from the Umbrel.`
      };
    }
  }
  async function setConfig({ playlistUrl, maxStreams, clear } = {}) {
    if (clear) {
      config.playlistUrl = "";
      config.updatedAt = 0;
      safeChannels = [];
      groups = [];
      urlById = /* @__PURE__ */ new Map();
      channelById = /* @__PURE__ */ new Map();
      saveConfig();
      return { ok: true, ...publicStatus() };
    }
    if (maxStreams !== void 0) {
      config.maxStreams = clampMaxStreams(maxStreams);
    }
    if (playlistUrl !== void 0 && String(playlistUrl).trim() !== "") {
      const valid = validateStreamUrl(playlistUrl);
      if (!valid) {
        return { ok: false, error: "Please paste a valid http:// or https:// M3U playlist link." };
      }
      const prevUrl = config.playlistUrl;
      config.playlistUrl = valid;
      const loaded = await refresh();
      if (!loaded.ok) {
        config.playlistUrl = prevUrl;
        return loaded;
      }
      return { ok: true, ...publicStatus() };
    }
    saveConfig();
    return { ok: true, ...publicStatus() };
  }
  function publicStatus() {
    return {
      configured: Boolean(config.playlistUrl),
      maskedHost: config.playlistUrl ? maskStreamUrl(config.playlistUrl) : "",
      maxStreams: config.maxStreams,
      channelCount: safeChannels.length,
      updatedAt: config.updatedAt
    };
  }
  function listChannels({ query = "", group = "", limit = 0 } = {}) {
    const filtered = query || group ? filterChannels(safeChannels, { query, group }) : safeChannels;
    const out = limit > 0 ? filtered.slice(0, limit) : filtered;
    return {
      channels: out,
      groups,
      total: safeChannels.length,
      matched: filtered.length
    };
  }
  function lookupStream(channelId) {
    const id = String(channelId || "");
    const url = urlById.get(id);
    const channel = channelById.get(id);
    if (!url || !channel) return null;
    return { url, channel };
  }
  return {
    publicStatus,
    setConfig,
    refresh,
    listChannels,
    lookupStream,
    getMaxStreams: () => config.maxStreams,
    isConfigured: () => Boolean(config.playlistUrl),
    // Exposed for unit testing with synthetic playlists without writing credentials
    _loadM3uTextForTest: indexM3uText,
    // 3.1.0: used only inside the Umbrel by the guide store; never sent to phones.
    playlistUrlForGuide: () => config.playlistUrl,
    allChannels: () => safeChannels,
    logoFor: (id) => logoById.get(String(id || "")) || ""
  };
}
function createStreamManager({
  tmpDir,
  ffmpegBin = process.env.EYES_FFMPEG_BIN || "ffmpeg",
  idleMs = 6e4,
  readyTimeoutMs = 12e3,
  getMaxStreams = () => 1,
  now = () => Date.now(),
  spawnImpl = spawn
} = {}) {
  const byId = /* @__PURE__ */ new Map();
  const byChannel = /* @__PURE__ */ new Map();
  function sessionSummary(s) {
    if (!s || s.closed) return null;
    return {
      sessionId: s.id,
      channelId: s.channelId,
      name: s.channel?.name || "Live TV",
      group: s.channel?.group || "",
      logo: "",
      // 3.3.0: logo links stay on the Umbrel; phones get logos through /stream/logo
      playlistUrl: `stream/hls/${s.id}/index.m3u8`,
      startedBy: s.startedBy,
      startedAt: s.startedAt,
      mode: s.mode
    };
  }
  function cleanupSession(s) {
    if (!s || s.closed) return;
    s.closed = true;
    killProc(s.proc);
    byId.delete(s.id);
    if (s.channelId && byChannel.get(s.channelId) === s) byChannel.delete(s.channelId);
    try {
      rmSync(s.dir, { recursive: true, force: true });
    } catch {
    }
  }
  function stopSession(sessionId) {
    if (sessionId) {
      const s = byId.get(sessionId);
      if (!s) return false;
      cleanupSession(s);
      return true;
    }
    const had = byId.size > 0;
    stopAll();
    return had;
  }
  function stopAll() {
    for (const s of [...byId.values()]) cleanupSession(s);
  }
  function sweepIdle() {
    const cutoff = now() - idleMs;
    let removed = 0;
    for (const s of [...byId.values()]) {
      if (s.lastAccess < cutoff) {
        cleanupSession(s);
        removed += 1;
      }
    }
    return { removed };
  }
  function waitForPlaylist(s, timeoutMs) {
    const playlistPath = join3(s.dir, "index.m3u8");
    const started = Date.now();
    return new Promise((resolve) => {
      const check = () => {
        if (s.closed) {
          resolve({ ok: false, exited: true, busy: s.providerBusy });
          return;
        }
        if (existsSync3(playlistPath)) {
          try {
            const text = readFileSync2(playlistPath, "utf8");
            if (text.includes("#EXTINF")) {
              resolve({ ok: true });
              return;
            }
          } catch {
          }
        }
        if (Date.now() - started >= timeoutMs) {
          resolve({ ok: false, timeout: true, busy: s.providerBusy });
          return;
        }
        setTimeout(check, 200);
      };
      check();
    });
  }
  async function launch(startedBy, channel, url, mode) {
    const id = randomBytes2(16).toString("hex");
    const dir = join3(tmpDir, id);
    mkdirSync2(dir, { recursive: true, mode: 448 });
    const args = buildFfmpegArgs(url, dir, mode);
    const proc = spawnImpl(ffmpegBin, args, { stdio: ["ignore", "ignore", "pipe"] });
    const session = {
      id,
      channelId: channel.id,
      channel,
      startedBy,
      dir,
      proc,
      mode,
      startedAt: now(),
      lastAccess: now(),
      closed: false,
      exitCode: null,
      providerBusy: false
    };
    byId.set(id, session);
    byChannel.set(channel.id, session);
    proc.on("error", () => {
      session.exitCode = -1;
      cleanupSession(session);
    });
    proc.on("exit", (code) => {
      session.exitCode = code;
      if (!session.closed) cleanupSession(session);
    });
    proc.stderr?.on("data", (chunk) => {
      if (looksLikeProviderBusy(chunk.toString("utf8"))) session.providerBusy = true;
    });
    const ready = await waitForPlaylist(session, readyTimeoutMs);
    if (ready.ok) return { ok: true, session };
    const wasBusy = session.providerBusy || Boolean(ready.busy);
    cleanupSession(session);
    return { ok: false, exited: Boolean(ready.exited), timeout: Boolean(ready.timeout), busy: wasBusy };
  }
  return {
    async startChannel({ startedBy, channel, rawUrl, replace = true }) {
      const url = validateStreamUrl(rawUrl);
      if (!url) return { ok: false, error: "That channel link is not valid." };
      const existing = byChannel.get(channel.id);
      if (existing && !existing.closed) {
        existing.lastAccess = now();
        return { ok: true, joined: true, ...sessionSummary(existing) };
      }
      const limit = clampMaxStreams(getMaxStreams());
      if (byId.size >= limit) {
        if (!replace) {
          return {
            ok: false,
            busy: true,
            error: "The TV line is busy right now. End the current channel first or wait a moment."
          };
        }
        const oldest = [...byId.values()].sort((a, b) => a.startedAt - b.startedAt);
        while (byId.size >= limit && oldest.length) {
          cleanupSession(oldest.shift());
        }
      }
      let attempt = await launch(startedBy, channel, url, "copy");
      if (!attempt.ok && attempt.exited && !attempt.busy) {
        attempt = await launch(startedBy, channel, url, "audio-aac");
      }
      if (!attempt.ok && attempt.exited && !attempt.busy) {
        attempt = await launch(startedBy, channel, url, "transcode");
      }
      if (!attempt.ok) {
        if (attempt.busy) {
          return {
            ok: false,
            busy: true,
            error: "The TV line is busy right now. Someone else may be using all allowed streams, or the provider refused the connection."
          };
        }
        return {
          ok: false,
          error: "Could not start that channel from the Umbrel right now. Try another channel or try again in a moment."
        };
      }
      return { ok: true, joined: false, ...sessionSummary(attempt.session) };
    },
    serveFile(sessionId, filename, req, res) {
      if (!SESSION_ID.test(sessionId) || !HLS_FILE.test(filename)) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const s = byId.get(sessionId);
      if (!s || s.closed) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "stream ended" }));
        return;
      }
      s.lastAccess = now();
      const full = join3(s.dir, filename);
      if (!existsSync3(full)) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not ready" }));
        return;
      }
      const st = statSync2(full);
      const contentType = filename.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp2t";
      res.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": st.size,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      createReadStream(full).pipe(res);
    },
    getActive() {
      const list = [...byId.values()].filter((s) => !s.closed).sort((a, b) => b.startedAt - a.startedAt);
      return list.length ? sessionSummary(list[0]) : null;
    },
    stopSession,
    stopAll,
    sweepIdle,
    activeCount() {
      return byId.size;
    }
  };
}

// server/stream-server.mjs
var MAX_BODY = 16384;
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        req.destroy();
        reject(new Error("too big"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
function reply(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
}
async function startStreamServer({
  port = Number(process.env.EYES_STREAM_PORT || 8091),
  host = process.env.EYES_STREAM_HOST || "0.0.0.0",
  dataDir = process.env.EYES_STREAM_DATA || join4(tmpdir(), "eyes-stream-data"),
  tmpDir = process.env.EYES_STREAM_TMP || join4(tmpdir(), "eyes-hls"),
  fetchImpl = fetch,
  streamOptions = {},
  log = (line) => console.log(`[eyes-stream] ${line}`)
} = {}) {
  mkdirSync3(dataDir, { recursive: true, mode: 448 });
  mkdirSync3(tmpDir, { recursive: true, mode: 448 });
  const catalog = createCatalogStore({ dataDir, fetchImpl });
  const guide = createGuideStore({ dataDir, fetchImpl, log });
  guide.useCatalog?.(catalog);
  const manager = createStreamManager({
    tmpDir,
    getMaxStreams: () => catalog.getMaxStreams(),
    ...streamOptions
  });
  const replay = /* @__PURE__ */ new Map();
  const guard = startStuckGuard({ dataDir, name: "stream", staleMs: Number(process.env.EYES_GUARD_STALE_MS || 9e4) });
  const guardRestarted = guard ? guard.tookMarker() : false;
  if (guardRestarted) log("caretaker: restarted after the Live TV helper froze");
  if (catalog.isConfigured()) {
    void catalog.refresh().then((r) => {
      if (r.ok) log(`loaded ${r.channelCount} channels from saved Umbrel playlist`);
    }).catch(() => {
    });
  }
  const sweepTimer = setInterval(() => {
    try {
      manager.sweepIdle();
    } catch {
    }
  }, 1e4);
  sweepTimer.unref?.();
  const server = createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || "/", "http://local");
    const path = parsedUrl.pathname;
    try {
      const hlsMatch = /^\/stream\/hls\/([0-9a-f]{32})\/([a-zA-Z0-9._-]+)$/.exec(path);
      if ((req.method === "GET" || req.method === "HEAD") && hlsMatch) {
        manager.serveFile(hlsMatch[1], hlsMatch[2], req, res);
        return;
      }
      if (req.method === "GET" && path === "/stream/health") {
        reply(res, 200, {
          ok: true,
          version: APP_VERSION,
          active: manager.activeCount(),
          configured: catalog.isConfigured(),
          guardRestarted
        });
        return;
      }
      const isGet = req.method === "GET" && ["/stream/status", "/stream/channels"].includes(path);
      const isPost = req.method === "POST" && [
        "/stream/status",
        "/stream/config",
        "/stream/refresh",
        "/stream/channels",
        "/stream/start",
        "/stream/stop",
        "/stream/guide",
        "/stream/logo"
      ].includes(path);
      if (!isGet && !isPost) {
        reply(res, 404, { error: "not found" });
        return;
      }
      let body = "";
      if (isPost) {
        try {
          body = await readBody(req);
        } catch {
          reply(res, 413, { error: "request too big" });
          return;
        }
      }
      let me;
      try {
        me = verifyAuth(req.headers.authorization, { path, body, replay });
      } catch (err) {
        reply(res, err instanceof AuthError ? 401 : 400, { error: err.message });
        return;
      }
      let input = {};
      if (isPost && body) {
        try {
          input = JSON.parse(body);
        } catch {
          reply(res, 400, { error: "bad json" });
          return;
        }
      }
      if (path === "/stream/status") {
        reply(res, 200, {
          ok: true,
          ...catalog.publicStatus(),
          active: manager.getActive()
        });
        return;
      }
      if (path === "/stream/config") {
        if (input.clear) manager.stopAll();
        const result = await catalog.setConfig({
          playlistUrl: input.playlistUrl,
          maxStreams: input.maxStreams,
          clear: Boolean(input.clear)
        });
        reply(res, result.ok ? 200 : 400, { ...result, active: manager.getActive() });
        return;
      }
      if (path === "/stream/refresh") {
        const result = await catalog.refresh();
        reply(res, result.ok ? 200 : 502, { ...result, ...catalog.publicStatus() });
        return;
      }
      if (path === "/stream/channels") {
        const query = isGet ? parsedUrl.searchParams.get("q") || "" : input.query || "";
        const group = isGet ? parsedUrl.searchParams.get("group") || "" : input.group || "";
        const limit = Number(isGet ? parsedUrl.searchParams.get("limit") : input.limit) || 0;
        if (catalog.isConfigured() && catalog.publicStatus().channelCount === 0) {
          await catalog.refresh();
        }
        const list = catalog.listChannels({ query, group, limit });
        reply(res, 200, { ok: true, ...list, configured: catalog.isConfigured() });
        return;
      }
      if (path === "/stream/start") {
        const channelId = String(input.channelId || "").trim();
        if (!channelId) {
          reply(res, 400, { ok: false, error: "Missing channelId." });
          return;
        }
        if (catalog.isConfigured() && catalog.publicStatus().channelCount === 0) {
          await catalog.refresh();
        }
        const entry = catalog.lookupStream(channelId);
        if (!entry) {
          reply(res, 404, { ok: false, error: "That channel was not found in Justin\u2019s Umbrel playlist." });
          return;
        }
        const result = await manager.startChannel({
          startedBy: me,
          channel: entry.channel,
          rawUrl: entry.url,
          replace: input.replace !== false
        });
        const status = result.ok ? 200 : result.busy ? 429 : 502;
        reply(res, status, result);
        return;
      }
      if (path === "/stream/stop") {
        manager.stopSession(input.sessionId ? String(input.sessionId) : "");
        reply(res, 200, { ok: true, active: manager.getActive() });
        return;
      }
      if (path === "/stream/guide") {
        if (catalog.isConfigured() && catalog.publicStatus().channelCount === 0) await catalog.refresh();
        const ready = guide.ensure(catalog);
        await Promise.race([ready, new Promise((r) => setTimeout(r, 8e3))]);
        const ids = Array.isArray(input.ids) ? new Set(input.ids.map(String).slice(0, 200)) : null;
        const list = catalog.allChannels().filter((c) => !ids || ids.has(c.id));
        reply(res, 200, guide.guideFor(list));
        return;
      }
      if (path === "/stream/logo") {
        const entry = catalog.lookupStream(String(input.channelId || ""));
        const got = entry ? await guide.logo({ logo: catalog.logoFor(String(input.channelId || "")) }) : null;
        if (!got) {
          reply(res, 404, { error: "no logo" });
          return;
        }
        res.writeHead(200, { "Content-Type": got.type, "Cache-Control": "private, max-age=86400", "Content-Length": got.buf.length, "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox" });
        res.end(got.buf);
        return;
      }
    } catch {
      reply(res, 500, { error: "stream relay error" });
    }
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  const addr = server.address();
  log(`ready on ${host}:${addr.port}`);
  return {
    port: addr.port,
    catalog,
    manager,
    close() {
      clearInterval(sweepTimer);
      manager.stopAll();
      return new Promise((resolve) => server.close(() => resolve()));
    }
  };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const srv = await startStreamServer();
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      void srv.close().then(() => process.exit(0));
    });
  }
}
export {
  startStreamServer
};
