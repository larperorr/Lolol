// tests/azt-codec.test.js
// Verifikasi Tier 5 AZT envelope: roundtrip codec JS + integrasi serializer/emitter.
// Jalankan: node --test tests/azt-codec.test.js
// Catatan: eksekusi output Luau hasil obfuscate perlu interpreter Lua/Luau
// terpisah dan tidak diuji di sini.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import {
    encodeNibbleRot, decodeNibbleRot,
    encodeDelta, decodeDelta,
    encodeFeistelBytes, decodeFeistelBytes,
    compressLZ, decompressLZ,
    encodeBase85Dict, decodeBase85Dict,
    wrapAzFrame, unwrapAzFrame,
    AZT_B85_ALPHABET, AZT_TOKEN_CHARS,
} from '../luau/vm/aztCodec.js';
import { obfuscateLuau } from '../luau/index.js';

const codec = { rotShift: 3, rotMask: 77, deltaSeed: 99, feistelK1: 123, feistelK2: 231 };
const bytesEq = (a, b) => Buffer.from(a).equals(Buffer.from(b));

test('alfabet Base85 aman: 85 char unik, tanpa " dan \\, token di luar alfabet', () => {
    assert.equal(AZT_B85_ALPHABET.length, 85);
    assert.equal(new Set(AZT_B85_ALPHABET).size, 85);
    assert.ok(!AZT_B85_ALPHABET.includes('"'));
    assert.ok(!AZT_B85_ALPHABET.includes('\\'));
    for (const tok of AZT_TOKEN_CHARS) {
        assert.ok(!AZT_B85_ALPHABET.includes(tok), `token ${JSON.stringify(tok)} harus di luar alfabet`);
        assert.ok(tok !== '"' && tok !== '\\', 'token harus aman di string literal Luau');
    }
});

test('NibbleRot roundtrip semua shift 0..7', () => {
    const data = randomBytes(257);
    for (let s = 0; s <= 7; s++) {
        assert.ok(bytesEq(decodeNibbleRot(encodeNibbleRot(data, s, 200), s, 200), data), `shift ${s}`);
    }
});

test('Delta roundtrip', () => {
    const data = randomBytes(1024);
    assert.ok(bytesEq(decodeDelta(encodeDelta(data, 42), 42), data));
});

test('Feistel roundtrip panjang genap & ganjil (byte terakhir utuh)', () => {
    for (const n of [0, 1, 2, 3, 101, 1024]) {
        const data = randomBytes(n);
        assert.ok(bytesEq(decodeFeistelBytes(encodeFeistelBytes(data, 7, 250), 7, 250), data), `len ${n}`);
    }
});

test('LZ roundtrip: acak, repetitif (backref), kosong', () => {
    const cases = [
        randomBytes(4096),
        new Uint8Array(5000).fill(65),
        Uint8Array.from({ length: 3000 }, (_, i) => (i * 7) % 13),
        new Uint8Array(0),
        Uint8Array.from([1]),
        Uint8Array.from([1, 2, 3, 4]),
    ];
    for (const data of cases) {
        assert.ok(bytesEq(decompressLZ(compressLZ(data), data.length), data), `len ${data.length}`);
    }
    // Data repetitif harus benar-benar terkompresi (backref terpakai)
    assert.ok(compressLZ(new Uint8Array(5000).fill(65)).length < 500);
});

test('Base85+Dict roundtrip dengan exactLen', () => {
    for (const n of [1, 2, 3, 4, 5, 100, 101, 1000]) {
        const data = randomBytes(n);
        const { encoded, dict } = encodeBase85Dict(data);
        assert.ok(encoded.startsWith('#AZT^') && encoded.endsWith('^AZURE#'));
        assert.ok(bytesEq(decodeBase85Dict(encoded, dict, n), data), `len ${n}`);
    }
    assert.throws(() => decodeBase85Dict('salah-frame', {}, 1));
});

test('wrapAzFrame/unwrapAzFrame roundtrip semua rotShift & panjang', () => {
    for (let rotShift = 1; rotShift <= 7; rotShift++) {
        const c = { ...codec, rotShift };
        for (const n of [0, 1, 2, 3, 17, 100, 101, 999]) {
            const data = randomBytes(n);
            const w = wrapAzFrame(data, c);
            assert.ok(bytesEq(unwrapAzFrame(w.encoded, w.dict, w.compLen, w.rawLen, c), data),
                `rotShift ${rotShift} len ${n}`);
        }
    }
});

test('integrasi: aztEnvelope mati secara default di medium, payload tetap custom-base64', () => {
    const r = obfuscateLuau('print(1+2) return 3', { preset: 'medium', seed: 42 });
    assert.equal(r.serialized.aztEnvelope, null);
    assert.equal(r.serialized.payloadEncoding, 'custom-base64');
    assert.equal(r.stats.aztEnvelopeEnabled, false);
});

test('integrasi: aztEnvelope menyala -> metadata + frame + unwrap cocok', () => {
    const src = 'local t={} for i=1,5 do t[i]=i*i end local s=0 for i=1,#t do s=s+t[i] end print(s) return s';
    const r = obfuscateLuau(src, {
        preset: 'medium', seed: 42, aztEnvelope: true, splitPayload: false, minify: false,
    });
    assert.equal(r.serialized.payloadEncoding, 'azt-base85-dict');
    assert.equal(r.stats.aztEnvelopeEnabled, true);
    assert.ok(r.code.includes('#AZT^') && r.code.includes('^AZURE#'));
    const z = r.serialized.aztEnvelope;
    const back = unwrapAzFrame(z.encoded, z.dict, z.compLen, z.rawLen, z.codec);
    assert.equal(back.length, z.rawLen);
});

test('integrasi: preset maximum menyalakan aztEnvelope secara default', () => {
    const r = obfuscateLuau('print(1) return 1', { preset: 'maximum', seed: 7 });
    assert.equal(r.stats.aztEnvelopeEnabled, true);
    assert.equal(r.serialized.payloadEncoding, 'azt-base85-dict');
});

test('regresi: decoder Luau NibbleRot memakai rumus ror yang benar', () => {
    // Bug lama: (b % 2^(8-s)) * 2^s hanya benar untuk s=4. Rumus benar:
    // floor(b / 2^s) + (b % 2^s) * 2^(8-s)
    const r = obfuscateLuau('print(1) return 1', {
        preset: 'medium', seed: 42, aztEnvelope: true, splitPayload: false, minify: false,
    });
    assert.ok(r.code.includes('(_azb%_azps)*_azpe'), 'rumus ror di kode Luau tidak ditemukan / salah');
    assert.ok(!r.code.includes('(_azb%_azpe)*_azps'), 'rumus ror lama yang salah masih ada');
});
