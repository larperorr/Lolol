// src/luau/vm/aztCodec.js
// Tier 5: AZT-style outer payload envelope (porting kompatibel Larpfuscator).
//
// Rantai codec (encode): NibbleRot -> Delta -> Feistel (2 ronde) -> LZ77-RLE
//                        -> Safe Base85 + Dictionary Token Substitution
// Rantai decode adalah kebalikannya persis.
//
// Frame akhir: [#AZT^<body>^AZURE#]  (prefix 5 char, suffix 7 char)
//
// Perbedaan sadar dari AZT aslinya:
// - Token dict '"' diganti '#': payload tertanam di string literal Luau "..."
//   hasil emitter, jadi token tidak boleh mengandung '"' atau '\' (tanpa escape).
//   Keduanya (' ' 32, '!' 33, '#' 35, '}' 125, '~' 126) tetap di luar alfabet
//   Base85 aman di bawah (36..90, 95..124), jadi decoder tetap bisa membedakan
//   token vs karakter alfabet.
// - Encoder LZ memakai indeks hash 3-byte (window tetap 2048, format sama
//   dengan AZT) agar payload besar tidak O(n * window).
// - Lapisan crypto berat AZT (XTEA-16, Dual S-Box, RC4/SHA-512, SHA-2064,
//   HMAC-SHA256 per-chunk, vault, BootVM) TIDAK di-porting: Larpfuscator sudah
//   punya Layer 1 rolling stream cipher + Layer 2 envelope + anti-tamper di
//   serializer.js. Envelope ini murni codec transform di luar kedua layer itu.

export const AZT_B85_ALPHABET = (() => {
    let s = '';
    for (let c = 36; c <= 90; c++) s += String.fromCharCode(c);
    for (let c = 95; c <= 124; c++) s += String.fromCharCode(c);
    return s;
})();

const AZT_B85_REV = (() => {
    const m = new Int16Array(128).fill(-1);
    for (let i = 0; i < AZT_B85_ALPHABET.length; i++) {
        m[AZT_B85_ALPHABET.charCodeAt(i)] = i;
    }
    return m;
})();

// Token substitusi kamus: semua di luar alfabet Base85 aman & aman di dalam
// string literal Luau ber-double-quote.
export const AZT_TOKEN_CHARS = [' ', '!', '#', '}', '~'];

export const AZT_FRAME_PREFIX = '#AZT^';
export const AZT_FRAME_SUFFIX = '^AZURE#';

function toBytes(data) {
    return data instanceof Uint8Array ? data : Uint8Array.from(data);
}

// ── NibbleRot: XOR mask bergulir -> rotasi bit -> tukar nibble ──────────────

export function encodeNibbleRot(data, shift, mask) {
    const input = toBytes(data);
    const out = new Uint8Array(input.length);
    const s = shift & 7;
    for (let i = 0; i < input.length; i++) {
        let b = input[i] ^ ((mask + i * 7) & 0xff);
        b = ((b << s) | (b >>> (8 - s))) & 0xff;
        out[i] = ((b << 4) | (b >>> 4)) & 0xff;
    }
    return out;
}

export function decodeNibbleRot(data, shift, mask) {
    const input = toBytes(data);
    const out = new Uint8Array(input.length);
    const s = shift & 7;
    for (let i = 0; i < input.length; i++) {
        let b = ((input[i] << 4) | (input[i] >>> 4)) & 0xff;
        b = ((b >>> s) | (b << (8 - s))) & 0xff;
        out[i] = b ^ ((mask + i * 7) & 0xff);
    }
    return out;
}

// ── Delta: out[i] = data[i] - prev (prev awal = seed) ───────────────────────

export function encodeDelta(data, seed) {
    const input = toBytes(data);
    const out = new Uint8Array(input.length);
    let prev = seed & 0xff;
    for (let i = 0; i < input.length; i++) {
        out[i] = (input[i] - prev) & 0xff;
        prev = input[i];
    }
    return out;
}

export function decodeDelta(data, seed) {
    const input = toBytes(data);
    const out = new Uint8Array(input.length);
    let prev = seed & 0xff;
    for (let i = 0; i < input.length; i++) {
        const val = (input[i] + prev) & 0xff;
        out[i] = val;
        prev = val;
    }
    return out;
}

// ── Feistel byte-pair 2 ronde (byte terakhir ganjil tidak berubah) ──────────

export function encodeFeistelBytes(data, k1, k2) {
    const out = toBytes(data).slice();
    const pairs = Math.floor(out.length / 2);
    for (let i = 0; i < pairs; i++) {
        const L = out[i * 2];
        const R = out[i * 2 + 1];
        const f1 = ((R * 13 + k1 + i * 5) & 0xff) ^ ((R >>> 3) & 0xff);
        const L1 = R;
        const R1 = L ^ f1;
        const f2 = ((R1 * 19 + k2 + i * 11) & 0xff) ^ ((R1 >>> 2) & 0xff);
        out[i * 2] = R1;
        out[i * 2 + 1] = L1 ^ f2;
    }
    return out;
}

export function decodeFeistelBytes(data, k1, k2) {
    const out = toBytes(data).slice();
    const pairs = Math.floor(out.length / 2);
    for (let i = 0; i < pairs; i++) {
        const L2 = out[i * 2];
        const R2 = out[i * 2 + 1];
        const R1 = L2;
        const f2 = ((R1 * 19 + k2 + i * 11) & 0xff) ^ ((R1 >>> 2) & 0xff);
        const L1 = R2 ^ f2;
        const R = L1;
        const f1 = ((R * 13 + k1 + i * 5) & 0xff) ^ ((R >>> 3) & 0xff);
        out[i * 2] = R1 ^ f1;
        out[i * 2 + 1] = R;
    }
    return out;
}

// ── LZ77-RLE ─────────────────────────────────────────────────────────────────
// Format: flag < 0x80  -> literal run, panjang = flag + 1 (1..128), diikuti
//         flag >= 0x80 -> back-reference, panjang = (flag & 0x7f) + 3 (3..130),
//                         diikuti jarak u16 little-endian (1..2048).
//         Copy boleh overlap (byte-by-byte), seperti LZ77 klasik.

export function compressLZ(input) {
    const data = toBytes(input);
    const out = [];
    const n = data.length;
    const index = new Map();
    let litStart = 0;
    let i = 0;

    const keyAt = (p) => (data[p] << 16) | (data[p + 1] << 8) | data[p + 2];
    const register = (p) => {
        if (p + 2 >= n) return;
        const k = keyAt(p);
        let arr = index.get(k);
        if (!arr) {
            arr = [];
            index.set(k, arr);
        }
        arr.push(p);
    };
    const flushLiterals = (end) => {
        let p = litStart;
        while (p < end) {
            const chunk = Math.min(128, end - p);
            out.push(chunk - 1);
            for (let k = 0; k < chunk; k++) out.push(data[p + k]);
            p += chunk;
        }
    };

    while (i < n) {
        let bestLen = 0;
        let bestDist = 0;
        if (i + 4 <= n) {
            const cand = index.get(keyAt(i));
            if (cand) {
                const maxLen = Math.min(130, n - i);
                let searched = 0;
                // Kandidat tersimpan menaik; telusuri dari yang terbaru (jarak
                // terkecil) dan berhenti begitu melewati window 2048.
                for (let ci = cand.length - 1; ci >= 0 && searched < 32; ci--) {
                    const pos = cand[ci];
                    const dist = i - pos;
                    if (dist > 2048) break;
                    if (dist <= 0) continue;
                    searched++;
                    let len = 0;
                    while (len < maxLen && data[pos + len] === data[i + len]) len++;
                    if (len > bestLen) {
                        bestLen = len;
                        bestDist = dist;
                        if (bestLen === maxLen) break;
                    }
                }
            }
        }

        if (bestLen >= 4) {
            flushLiterals(i);
            out.push(0x80 | (bestLen - 3));
            out.push(bestDist & 0xff);
            out.push((bestDist >>> 8) & 0xff);
            for (let p = i; p < i + bestLen; p++) register(p);
            i += bestLen;
            litStart = i;
        } else {
            register(i);
            i++;
        }
    }

    if (n > litStart) flushLiterals(n);
    return Uint8Array.from(out);
}

export function decompressLZ(comp, rawLen) {
    const input = toBytes(comp);
    const out = new Uint8Array(rawLen);
    let ip = 0;
    let op = 0;
    while (ip < input.length && op < rawLen) {
        const flag = input[ip++];
        if ((flag & 0x80) === 0) {
            const len = flag + 1;
            for (let k = 0; k < len && op < rawLen; k++) out[op++] = input[ip++];
        } else {
            const len = (flag & 0x7f) + 3;
            const dist = input[ip] | (input[ip + 1] << 8);
            ip += 2;
            if (dist <= 0 || dist > op) {
                throw new Error(`AZT_LZ: jarak back-reference tidak valid (${dist} pada output ${op})`);
            }
            for (let k = 0; k < len && op < rawLen; k++) {
                out[op] = out[op - dist];
                op++;
            }
        }
    }
    return out;
}

// ── Safe Base85 + Dictionary Token Substitution + Frame ─────────────────────
// Encoding Base85 little-endian: 4 byte -> 1 u32 -> 5 digit base-85
// (digit paling tidak signifikan lebih dulu). Chunk 5-char yang paling sering
// muncul (maks 5) diganti 1 token char dari AZT_TOKEN_CHARS.

export function encodeBase85Dict(bytes) {
    const input = toBytes(bytes);
    const paddedLen = Math.ceil(input.length / 4) * 4;
    const padded = new Uint8Array(paddedLen);
    padded.set(input);

    const chunks = [];
    const freq = new Map();
    for (let i = 0; i < paddedLen; i += 4) {
        let v = (padded[i] | (padded[i + 1] << 8) | (padded[i + 2] << 16) | (padded[i + 3] << 24)) >>> 0;
        const d0 = v % 85; v = Math.floor(v / 85);
        const d1 = v % 85; v = Math.floor(v / 85);
        const d2 = v % 85; v = Math.floor(v / 85);
        const d3 = v % 85; v = Math.floor(v / 85);
        const d4 = v % 85;
        const chunk =
            AZT_B85_ALPHABET[d0] + AZT_B85_ALPHABET[d1] + AZT_B85_ALPHABET[d2] +
            AZT_B85_ALPHABET[d3] + AZT_B85_ALPHABET[d4];
        chunks.push(chunk);
        freq.set(chunk, (freq.get(chunk) ?? 0) + 1);
    }

    const top = [...freq.entries()]
        .filter(([, count]) => count >= 2)
        .sort((a, b) => b[1] - a[1])
        .slice(0, AZT_TOKEN_CHARS.length);

    const dict = {};
    const revDict = new Map();
    for (let idx = 0; idx < top.length; idx++) {
        const tok = AZT_TOKEN_CHARS[idx];
        dict[tok] = top[idx][0];
        revDict.set(top[idx][0], tok);
    }

    let body = '';
    for (const ch of chunks) body += revDict.get(ch) ?? ch;

    return { encoded: `${AZT_FRAME_PREFIX}${body}${AZT_FRAME_SUFFIX}`, dict };
}

export function decodeBase85Dict(encoded, dict, exactLen) {
    if (!encoded.startsWith(AZT_FRAME_PREFIX) || !encoded.endsWith(AZT_FRAME_SUFFIX)) {
        throw new Error('AZT_Base85: frame tidak valid (harus [#AZT^...^AZURE#])');
    }
    const stripped = encoded.slice(AZT_FRAME_PREFIX.length, encoded.length - AZT_FRAME_SUFFIX.length);
    let expanded = '';
    for (let i = 0; i < stripped.length; i++) {
        const c = stripped[i];
        expanded += dict[c] ?? c;
    }

    const out = new Uint8Array(Math.floor(expanded.length / 5) * 4);
    let op = 0;
    for (let i = 0; i + 4 < expanded.length; i += 5) {
        const codes = [
            expanded.charCodeAt(i), expanded.charCodeAt(i + 1), expanded.charCodeAt(i + 2),
            expanded.charCodeAt(i + 3), expanded.charCodeAt(i + 4),
        ];
        const digits = codes.map((code) => {
            const d = code < 128 ? AZT_B85_REV[code] : -1;
            if (d < 0) throw new Error(`AZT_Base85: karakter di luar alfabet aman (code ${code})`);
            return d;
        });
        const v = (digits[0] + digits[1] * 85 + digits[2] * 7225 +
            digits[3] * 614125 + digits[4] * 52200625) >>> 0;
        out[op++] = v & 0xff;
        out[op++] = (v >>> 8) & 0xff;
        out[op++] = (v >>> 16) & 0xff;
        out[op++] = (v >>> 24) & 0xff;
    }
    return out.subarray(0, exactLen);
}

// ── Rantai envelope penuh ────────────────────────────────────────────────────
// codec: { rotShift, rotMask, deltaSeed, feistelK1, feistelK2 }

export function wrapAzFrame(rawBytes, codec) {
    const input = toBytes(rawBytes);
    const s1 = encodeNibbleRot(input, codec.rotShift, codec.rotMask);
    const s2 = encodeDelta(s1, codec.deltaSeed);
    const s3 = encodeFeistelBytes(s2, codec.feistelK1, codec.feistelK2);
    const comp = compressLZ(s3);
    const { encoded, dict } = encodeBase85Dict(comp);
    return { encoded, dict, compLen: comp.length, rawLen: input.length };
}

export function unwrapAzFrame(encoded, dict, compLen, rawLen, codec) {
    const comp = decodeBase85Dict(encoded, dict, compLen);
    const s3 = decompressLZ(comp, rawLen);
    const s2 = decodeFeistelBytes(s3, codec.feistelK1, codec.feistelK2);
    const s1 = decodeDelta(s2, codec.deltaSeed);
    return decodeNibbleRot(s1, codec.rotShift, codec.rotMask);
}
