// tests/string-cipher3.test.js
// Verifikasi Tier 6: hash suite (SHA-256/HMAC/RC4/stream 258B), math puzzle,
// enkripsi string 3-pass gaya AZT, dan integrasinya ke pipeline/serializer.
// Jalankan: node --test tests/string-cipher3.test.js
// Catatan: eksekusi output Luau (decoder _s3dec pure-Luau) perlu interpreter
// Lua/Luau terpisah; di repo ini diverifikasi manual via Lua 5.5 (lupa),
// tidak dijalankan oleh test suite Node ini.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import {
    aztSha256,
    aztHmacSha256,
    aztRc4,
    aztSha2064Stream,
    createMathPuzzle,
    solveMathPuzzle,
    encryptString3Pass,
    decryptString3Pass,
} from '../luau/obfuscator/hashSuite.js';
import { SeededRng } from '../luau/obfuscator/prng.js';
import { obfuscateLuau } from '../luau/index.js';

const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const enc = new TextEncoder();

test('SHA-256 test vectors standar', () => {
    assert.equal(hex(aztSha256(enc.encode(''))),
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    assert.equal(hex(aztSha256(enc.encode('abc'))),
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.equal(hex(aztSha256(enc.encode('The quick brown fox jumps over the lazy dog'))),
        'd7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592');
    assert.equal(hex(aztSha256(enc.encode('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'))),
        '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
});

test('HMAC-SHA256 RFC 4231 test case 1 & 2', () => {
    assert.equal(hex(aztHmacSha256(new Uint8Array(20).fill(0x0b), enc.encode('Hi There'))),
        'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7');
    assert.equal(hex(aztHmacSha256(enc.encode('Jefe'), enc.encode('what do ya want for nothing?'))),
        '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
});

test('RC4 test vector + drop simetris', () => {
    assert.equal(hex(aztRc4(enc.encode('Key'), enc.encode('Plaintext'), 0)), 'bbf316e8d940af0ad3');
    const data = randomBytes(128);
    const key = randomBytes(32);
    const cipher = aztRc4(key, data, 32);
    assert.ok(Buffer.from(aztRc4(key, cipher, 32)).equals(data));
    assert.ok(!Buffer.from(cipher).equals(data));
});

test('stream SHA-2064: panjang 258 & deterministik per (msg,seed)', () => {
    const a = aztSha2064Stream(enc.encode('test'), 42);
    const b = aztSha2064Stream(enc.encode('test'), 42);
    const c = aztSha2064Stream(enc.encode('test'), 43);
    assert.equal(a.length, 258);
    assert.ok(Buffer.from(a).equals(b));
    assert.ok(!Buffer.from(a).equals(c));
});

test('math puzzle: solve(create) selalu mengembalikan secret', () => {
    const rng = new SeededRng(777);
    for (let i = 0; i < 200; i++) {
        const p = createMathPuzzle(rng);
        assert.equal(solveMathPuzzle(p.aInv, p.b, p.c), p.secret);
        assert.ok(p.aInv >= 1 && p.aInv < 65521 && p.b >= 11 && p.c >= 0 && p.c < 65521);
    }
});

test('enkripsi string 3-pass roundtrip (kosong, ascii, unicode, panjang >258)', () => {
    const rng = new SeededRng(1234);
    const masterKey = rng.bytes(16);
    const seed = 305419896;
    const cases = [
        [0, ''],
        [0, 'hello'],
        [5, 'KunciRahasia-123!@#'],
        [300, 'unicode: éü漢字'],
        [7, 'x'.repeat(600)],
        [5000, 'indeks konstanta besar'],
    ];
    for (const [idx, s] of cases) {
        const { puzzle, cipher } = encryptString3Pass(s, idx, masterKey, seed, rng);
        assert.equal(cipher.length, enc.encode(s).length);
        assert.equal(decryptString3Pass(cipher, idx, puzzle.aInv, puzzle.b, puzzle.c, masterKey, seed), s,
            `idx ${idx} len ${s.length}`);
    }
});

test('cipher salah parameter menghasilkan plaintext berbeda (bukan crash)', () => {
    const rng = new SeededRng(9);
    const masterKey = rng.bytes(16);
    const { puzzle, cipher } = encryptString3Pass('rahasia', 3, masterKey, 111, rng);
    const wrong = decryptString3Pass(cipher, 3, puzzle.aInv, puzzle.b, puzzle.c, masterKey, 222);
    assert.notEqual(wrong, 'rahasia');
});

function collectStringConstants(proto, out = []) {
    proto.constants.forEach((c, idx) => {
        if (c.type === 'string') out.push({ idx, c }); // ConstantType.String === 'string'
    });
    for (const sub of proto.protos) collectStringConstants(sub, out);
    return out;
}

test('integrasi: mati secara default di medium (tidak ada puzzle/helper)', () => {
    const r = obfuscateLuau('local s="halo dunia" print(s) return s', {
        preset: 'medium', seed: 42, minify: false,
    });
    assert.equal(r.stats.stringCipher3Pass, false);
    assert.ok(!r.code.includes('_s3dec'));
    for (const { c } of collectStringConstants(r.bundle.proto)) {
        assert.equal(c.puzzle, undefined);
    }
});

test('integrasi: menyala -> konstanta terenkripsi 3-pass & terdekripsi kembali sama', () => {
    const r = obfuscateLuau('local s="halo dunia" print(s) return s', {
        preset: 'medium', seed: 42, stringCipher3Pass: true, minify: false, splitStrings: false,
    });
    assert.equal(r.stats.stringCipher3Pass, true);
    assert.ok(r.code.includes('_s3dec'));
    const cipher = r.bundle.profile.constantCipher;
    assert.equal(cipher.mode, 'azt3');
    const decrypted = collectStringConstants(r.bundle.proto)
        .filter(({ c }) => c.puzzle)
        .map(({ idx, c }) => decryptString3Pass(c.bytes, idx, c.puzzle.aInv, c.puzzle.b, c.puzzle.c, cipher.masterKey, cipher.customShaSeed));
    assert.ok(decrypted.includes('halo dunia'), `hasil dekripsi: ${JSON.stringify(decrypted)}`);
});

test('integrasi: stringCipher3Pass menyala walau encryptStrings false', () => {
    const r = obfuscateLuau('local s="tetap rahasia" print(s) return s', {
        preset: 'medium', seed: 8, stringCipher3Pass: true, encryptStrings: false,
    });
    assert.equal(r.stats.stringCipher3Pass, true);
    assert.ok(r.stats.encryptedStrings > 0);
});

test('integrasi: preset maximum menyalakan stringCipher3Pass secara default', () => {
    const r = obfuscateLuau('print("x") return 1', { preset: 'maximum', seed: 7 });
    assert.equal(r.stats.stringCipher3Pass, true);
});
