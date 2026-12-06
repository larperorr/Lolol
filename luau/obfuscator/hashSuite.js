// src/luau/obfuscator/hashSuite.js
// Tier 6: Hash suite untuk enkripsi string 3-pass gaya AZT.
//
// Rantai per string (identik strukturnya dengan AZT_EncryptStringLazy3):
//   Pass 1: rolling XOR dengan secret dari math puzzle (mod 65521)
//   Pass 2: RC4-drop32 dengan kunci HMAC-SHA256(masterKey, msg2)
//   Pass 3: XOR dengan stream SHA-2064(msg2, customShaSeed) sepanjang 258 byte
// di mana msg2 = [constIdx&0xff, constIdx>>8, secret&0xff, secret>>8].
//
// SHA-256 dan HMAC-SHA256 di sini adalah algoritma standar (terverifikasi
// test vector). Stream "SHA-2064" adalah konstruksi native Larpfuscator
// (SHA256(seedBE || msg || counter) dirangkai sampai 258 byte) karena source
// AZT_HashSuite aslinya tidak tersedia untuk di-porting byte-per-byte;
// decoder Luau di emitter.js mengimplementasikan konstruksi yang sama persis,
// jadi encoder JS dan decoder Luau selalu cocok.

const SHA256_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function toBytes(data) {
    return data instanceof Uint8Array ? data : Uint8Array.from(data);
}

const rotr32 = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;

/** SHA-256 standar -> Uint8Array(32). */
export function aztSha256(input) {
    const bytes = toBytes(input);
    const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    const bitLen = bytes.length * 8;
    const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
    const msg = new Uint8Array(paddedLen);
    msg.set(bytes);
    msg[bytes.length] = 0x80;
    const dv = new DataView(msg.buffer);
    dv.setUint32(paddedLen - 8, Math.floor(bitLen / 4294967296), false);
    dv.setUint32(paddedLen - 4, Math.floor(bitLen % 4294967296), false);

    const W = new Uint32Array(64);
    for (let off = 0; off < paddedLen; off += 64) {
        for (let t = 0; t < 16; t++) W[t] = dv.getUint32(off + t * 4, false);
        for (let t = 16; t < 64; t++) {
            const s0 = (rotr32(W[t - 15], 7) ^ rotr32(W[t - 15], 18) ^ (W[t - 15] >>> 3)) >>> 0;
            const s1 = (rotr32(W[t - 2], 17) ^ rotr32(W[t - 2], 19) ^ (W[t - 2] >>> 10)) >>> 0;
            W[t] = (W[t - 16] + s0 + W[t - 7] + s1) >>> 0;
        }
        let [a, b, c, d, e, f, g, h] = H;
        for (let t = 0; t < 64; t++) {
            const S1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
            const ch = ((e & f) ^ (~e & g)) >>> 0;
            const temp1 = (h + S1 + ch + SHA256_K[t] + W[t]) >>> 0;
            const S0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0;
            const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
            const temp2 = (S0 + maj) >>> 0;
            h = g; g = f; f = e; e = (d + temp1) >>> 0;
            d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
        }
        H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0;
        H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
        H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0;
        H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }

    const out = new Uint8Array(32);
    const odv = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) odv.setUint32(i * 4, H[i], false);
    return out;
}

/** HMAC-SHA256 standar -> Uint8Array(32). */
export function aztHmacSha256(key, message) {
    let k = toBytes(key);
    if (k.length > 64) k = aztSha256(k);
    const ipad = new Uint8Array(64).fill(0x36);
    const opad = new Uint8Array(64).fill(0x5c);
    for (let i = 0; i < k.length; i++) {
        ipad[i] ^= k[i];
        opad[i] ^= k[i];
    }
    const inner = aztSha256(concatBytes(ipad, toBytes(message)));
    return aztSha256(concatBytes(opad, inner));
}

function concatBytes(a, b) {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
}

/** RC4 dengan drop awal `drop` byte (drop=0 untuk RC4 biasa). */
export function aztRc4(key, data, drop = 0) {
    const k = toBytes(key);
    const input = toBytes(data);
    const S = new Uint8Array(256);
    for (let i = 0; i < 256; i++) S[i] = i;
    let j = 0;
    for (let i = 0; i < 256; i++) {
        j = (j + S[i] + k[i % k.length]) & 0xff;
        const tmp = S[i]; S[i] = S[j]; S[j] = tmp;
    }
    let i = 0;
    j = 0;
    const step = () => {
        i = (i + 1) & 0xff;
        j = (j + S[i]) & 0xff;
        const tmp = S[i]; S[i] = S[j]; S[j] = tmp;
        return S[(S[i] + S[j]) & 0xff];
    };
    for (let d = 0; d < drop; d++) step();
    const out = new Uint8Array(input.length);
    for (let n = 0; n < input.length; n++) out[n] = input[n] ^ step();
    return out;
}

/**
 * Stream 258-byte konstruksi native: blok counter ke-r adalah
 * SHA256(seedBE32 || msg || byte(r)), dirangkai lalu dipotong 258 byte.
 * Harus identik dengan _s3stream di decoder Luau (emitter.js).
 */
export function aztSha2064Stream(message, seed) {
    const msg = toBytes(message);
    const out = new Uint8Array(258);
    let off = 0;
    for (let counter = 0; off < 258; counter++) {
        const block = new Uint8Array(4 + msg.length + 1);
        block[0] = (seed >>> 24) & 0xff;
        block[1] = (seed >>> 16) & 0xff;
        block[2] = (seed >>> 8) & 0xff;
        block[3] = seed & 0xff;
        block.set(msg, 4);
        block[4 + msg.length] = counter & 0xff;
        const h = aztSha256(block);
        const take = Math.min(32, 258 - off);
        out.set(h.subarray(0, take), off);
        off += take;
    }
    return out;
}

// ── Math puzzle (mod prima 65521): c = a*secret + b (mod p) ─────────────────

export const AZT3_PUZZLE_PRIME = 65521;

export function modInversePrime(a, p = AZT3_PUZZLE_PRIME) {
    let t = 0;
    let newT = 1;
    let r = p;
    let newR = ((a % p) + p) % p;
    while (newR !== 0) {
        const q = Math.floor(r / newR);
        const tmpT = t - q * newT;
        t = newT; newT = tmpT;
        const tmpR = r - q * newR;
        r = newR; newR = tmpR;
    }
    if (t < 0) t += p;
    return t;
}

export function createMathPuzzle(rng) {
    const secret = rng.int(17, AZT3_PUZZLE_PRIME - 17);
    const a = rng.int(13, AZT3_PUZZLE_PRIME - 13);
    const aInv = modInversePrime(a, AZT3_PUZZLE_PRIME);
    const b = rng.int(11, AZT3_PUZZLE_PRIME - 11);
    const c = (a * secret + b) % AZT3_PUZZLE_PRIME;
    return { secret, a, aInv, b, c };
}

export function solveMathPuzzle(aInv, b, c) {
    const diff = (((c - b) % AZT3_PUZZLE_PRIME) + AZT3_PUZZLE_PRIME) % AZT3_PUZZLE_PRIME;
    return (diff * aInv) % AZT3_PUZZLE_PRIME;
}

// ── Enkripsi string 3-pass ───────────────────────────────────────────────────

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Inti byte-level 3-pass (Tier 7 memakai ini untuk double-layer).
 * @returns {{ puzzle: {aInv:number,b:number,c:number}, cipher: Uint8Array, msg2: Uint8Array }}
 */
export function encryptBytes3Pass(rawBytes, constIdx, masterKey, customShaSeed, rng) {
    const raw = toBytes(rawBytes);
    const puzzle = createMathPuzzle(rng);
    const x = puzzle.secret;

    const pass1 = new Uint8Array(raw.length);
    let k1 = (x ^ (constIdx * 29 + 17)) & 0xff;
    for (let i = 0; i < raw.length; i++) {
        pass1[i] = raw[i] ^ k1;
        k1 = (k1 * 37 + (x & 0x7f) + 19) & 0xff;
    }

    const msg2 = new Uint8Array([
        constIdx & 0xff, (constIdx >>> 8) & 0xff,
        x & 0xff, (x >>> 8) & 0xff,
    ]);
    const rc4Key = aztHmacSha256(toBytes(masterKey), msg2);
    const pass2 = aztRc4(rc4Key, pass1, 32);

    const stream = aztSha2064Stream(msg2, customShaSeed);
    const pass3 = new Uint8Array(pass2.length);
    for (let i = 0; i < pass2.length; i++) pass3[i] = pass2[i] ^ stream[i % 258];

    return { puzzle: { aInv: puzzle.aInv, b: puzzle.b, c: puzzle.c }, cipher: pass3, msg2 };
}

/**
 * @returns {{ puzzle: {aInv:number,b:number,c:number}, cipher: Uint8Array }}
 */
export function encryptString3Pass(plain, constIdx, masterKey, customShaSeed, rng) {
    const { puzzle, cipher } = encryptBytes3Pass(textEncoder.encode(plain), constIdx, masterKey, customShaSeed, rng);
    return { puzzle, cipher };
}

export function decryptBytes3Pass(cipher, constIdx, aInv, b, c, masterKey, customShaSeed) {
    const input = toBytes(cipher);
    const x = solveMathPuzzle(aInv, b, c);
    const msg2 = new Uint8Array([
        constIdx & 0xff, (constIdx >>> 8) & 0xff,
        x & 0xff, (x >>> 8) & 0xff,
    ]);

    const stream = aztSha2064Stream(msg2, customShaSeed);
    const pass2 = new Uint8Array(input.length);
    for (let i = 0; i < input.length; i++) pass2[i] = input[i] ^ stream[i % 258];

    const rc4Key = aztHmacSha256(toBytes(masterKey), msg2);
    const pass1 = aztRc4(rc4Key, pass2, 32);

    const raw = new Uint8Array(pass1.length);
    let k1 = (x ^ (constIdx * 29 + 17)) & 0xff;
    for (let i = 0; i < pass1.length; i++) {
        raw[i] = pass1[i] ^ k1;
        k1 = (k1 * 37 + (x & 0x7f) + 19) & 0xff;
    }
    return raw;
}

export function decryptString3Pass(cipher, constIdx, aInv, b, c, masterKey, customShaSeed) {
    return textDecoder.decode(decryptBytes3Pass(cipher, constIdx, aInv, b, c, masterKey, customShaSeed));
}

// ── Tier 7: mode rc4hmac + double-layer rolling + tag autentikasi ────────────

/**
 * Rolling XOR level-byte (keystream LCG independen dari data, jadi operasi
 * ini simetris: dipakai untuk enkripsi maupun dekripsi). Identik dengan
 * encryptStringBytes di constants.js.
 */
export function rollingXorBytes(data, protoId, constIdx, cipher) {
    const input = toBytes(data);
    const out = new Uint8Array(input.length);
    let state = (cipher.keySeed + protoId * 31 + constIdx * 17) & 0xff;
    for (let i = 0; i < input.length; i++) {
        state = (state * cipher.keyMul + cipher.keyAdd) & 0xff;
        out[i] = input[i] ^ state;
    }
    return out;
}

function tier7MsgRc4(pid, idx) {
    return new Uint8Array([pid & 0xff, (pid >>> 8) & 0xff, idx & 0xff, (idx >>> 8) & 0xff]);
}

export const TIER7_AUTH_TAG_LEN = 4;

/**
 * Enkripsi string Tier 7 berdasarkan cipher.mode ('azt3' | 'rc4hmac' |
 * 'rolling'), cipher.doubleLayer, dan cipher.authTag.
 * @returns {{ bytes: Uint8Array, puzzle: object|null, authTag: Uint8Array|null }}
 */
export function encryptStringTier7(plain, protoId, constIdx, cipher, rng) {
    const mode = cipher.mode || 'rolling';
    const dbl = Boolean(cipher.doubleLayer) && (mode === 'azt3' || mode === 'rc4hmac');
    let data = textEncoder.encode(plain);
    if (dbl) data = rollingXorBytes(data, protoId, constIdx, cipher);

    let puzzle = null;
    let msg;
    if (mode === 'azt3') {
        const r = encryptBytes3Pass(data, constIdx, cipher.masterKey, cipher.customShaSeed, rng);
        puzzle = r.puzzle;
        data = r.cipher;
        msg = r.msg2;
    } else if (mode === 'rc4hmac') {
        msg = tier7MsgRc4(protoId, constIdx);
        data = aztRc4(aztHmacSha256(toBytes(cipher.masterKey), msg), data, 64);
    } else {
        msg = tier7MsgRc4(protoId, constIdx);
        data = rollingXorBytes(data, protoId, constIdx, cipher);
    }

    let authTag = null;
    if (cipher.authTag) {
        authTag = aztHmacSha256(toBytes(cipher.masterKey), concatBytes(msg, data)).subarray(0, TIER7_AUTH_TAG_LEN);
    }
    return { bytes: data, puzzle, authTag };
}

/**
 * Dekripsi Tier 7 (kebalikan encryptStringTier7). Melempar Error bila tag
 * autentikasi tidak cocok.
 */
export function decryptStringTier7(bytes, puzzle, authTag, protoId, constIdx, cipher) {
    const mode = cipher.mode || 'rolling';
    const dbl = Boolean(cipher.doubleLayer) && (mode === 'azt3' || mode === 'rc4hmac');
    const input = toBytes(bytes);

    let msg;
    let x = null;
    if (mode === 'azt3') {
        x = solveMathPuzzle(puzzle.aInv, puzzle.b, puzzle.c);
        msg = new Uint8Array([
            constIdx & 0xff, (constIdx >>> 8) & 0xff,
            x & 0xff, (x >>> 8) & 0xff,
        ]);
    } else {
        msg = tier7MsgRc4(protoId, constIdx);
    }

    if (cipher.authTag) {
        const expected = aztHmacSha256(toBytes(cipher.masterKey), concatBytes(msg, input))
            .subarray(0, TIER7_AUTH_TAG_LEN);
        const actual = toBytes(authTag);
        const ok = actual.length === TIER7_AUTH_TAG_LEN && expected.every((b, i) => b === actual[i]);
        if (!ok) throw new Error('AZT_Tier7: tag autentikasi string tidak cocok');
    }

    let data;
    if (mode === 'azt3') {
        data = decryptBytes3Pass(input, constIdx, puzzle.aInv, puzzle.b, puzzle.c, cipher.masterKey, cipher.customShaSeed);
    } else if (mode === 'rc4hmac') {
        data = aztRc4(aztHmacSha256(toBytes(cipher.masterKey), msg), input, 64);
    } else {
        data = rollingXorBytes(input, protoId, constIdx, cipher);
    }
    if (dbl) data = rollingXorBytes(data, protoId, constIdx, cipher);
    return textDecoder.decode(data);
}
