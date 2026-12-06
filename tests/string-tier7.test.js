// Tier 7: mode cipher string tambahan (rc4hmac), double-layer rolling-XOR,
// dan tag autentikasi HMAC per string. Verifikasi penuh (eksekusi Luau,
// tamper key, regresi byte-identik) dilakukan di harness lupa terpisah.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import {
    encryptStringTier7,
    decryptStringTier7,
    rollingXorBytes,
    TIER7_AUTH_TAG_LEN,
} from '../luau/obfuscator/hashSuite.js';
import { SeededRng } from '../luau/obfuscator/prng.js';
import { protect } from '../luau/obfuscator/pipeline.js';
import { emitLuauVM } from '../luau/vm/emitter.js';
import { obfuscateLuau } from '../luau/index.js';

function rngFromSeed(seed) {
    return new SeededRng(seed);
}

function makeCipher(overrides = {}) {
    return {
        keySeed: 17,
        keyMul: 73,
        keyAdd: 41,
        masterKey: Array.from(randomBytes(16)),
        customShaSeed: 0x12345678,
        ...overrides,
    };
}

const SAMPLES = ['', 'a', 'halo Tier7 éü', 'Xy9!'.repeat(60)];

test('rollingXorBytes simetris (enkripsi = dekripsi)', () => {
    const cipher = makeCipher();
    for (const s of SAMPLES) {
        const bytes = Array.from(Buffer.from(s, 'utf8'));
        const enc = rollingXorBytes(bytes, 3, 5, cipher);
        assert.deepEqual(Array.from(rollingXorBytes(enc, 3, 5, cipher)), bytes);
        if (bytes.length > 0) assert.notDeepEqual(Array.from(enc), bytes);
    }
});

test('roundtrip JS semua kombinasi mode × doubleLayer × authTag', () => {
    for (const mode of ['azt3', 'rc4hmac', 'rolling']) {
        for (const doubleLayer of [false, true]) {
            for (const authTag of [false, true]) {
                const cipher = makeCipher({ mode, doubleLayer, authTag });
                for (const s of SAMPLES) {
                    const rng = rngFromSeed(99);
                    const enc = encryptStringTier7(s, 7, 13, cipher, rng);
                    const dec = decryptStringTier7(
                        enc.bytes, enc.puzzle, enc.authTag, 7, 13, cipher,
                    );
                    assert.equal(dec, s, `${mode} dbl=${doubleLayer} auth=${authTag} s=${JSON.stringify(s.slice(0, 12))}`);
                    if (authTag) assert.equal(enc.authTag.length, TIER7_AUTH_TAG_LEN);
                    else assert.equal(enc.authTag, null);
                    if (mode === 'azt3') assert.ok(enc.puzzle, 'azt3 harus punya puzzle');
                    else assert.equal(enc.puzzle, null);
                }
            }
        }
    }
});

test('tag autentikasi menolak cipher/tag yang dirusak', () => {
    const cipher = makeCipher({ mode: 'rc4hmac', doubleLayer: true, authTag: true });
    const enc = encryptStringTier7('pesan rahasia', 2, 4, cipher, rngFromSeed(7));
    assert.equal(decryptStringTier7(enc.bytes, enc.puzzle, enc.authTag, 2, 4, cipher), 'pesan rahasia');

    const badTag = enc.authTag.slice();
    badTag[0] ^= 0xff;
    assert.throws(
        () => decryptStringTier7(enc.bytes, enc.puzzle, badTag, 2, 4, cipher),
        /autentikasi/,
    );

    const badBytes = enc.bytes.slice();
    badBytes[0] ^= 0x01;
    assert.throws(
        () => decryptStringTier7(badBytes, enc.puzzle, enc.authTag, 2, 4, cipher),
        /autentikasi/,
    );

    // Kunci master yang salah juga gagal verifikasi tag
    const wrongCipher = makeCipher({ mode: 'rc4hmac', doubleLayer: true, authTag: true });
    assert.throws(
        () => decryptStringTier7(enc.bytes, enc.puzzle, enc.authTag, 2, 4, wrongCipher),
        /autentikasi/,
    );
});

test('tanpa tag, byte rusak hanya menghasilkan plaintext berbeda (bukan throw)', () => {
    const cipher = makeCipher({ mode: 'rc4hmac', authTag: false });
    const enc = encryptStringTier7('pesan rahasia', 2, 4, cipher, rngFromSeed(7));
    const badBytes = enc.bytes.slice();
    badBytes[0] ^= 0x01;
    assert.notEqual(
        decryptStringTier7(badBytes, enc.puzzle, enc.authTag, 2, 4, cipher),
        'pesan rahasia',
    );
});

test('integrasi: stats mencerminkan mode/double/auth dan plaintext tidak bocor', () => {
    const src = 'local s = "RAHASIA_TIER7_JANGAN_BOCOR" print(s) return s';

    const def = obfuscateLuau(src, { preset: 'medium', seed: 42 });
    assert.equal(def.stats.stringCipherMode, 'rolling');
    assert.equal(def.stats.doubleStringEncryption, false);
    assert.equal(def.stats.stringAuthTag, false);

    const rc4 = obfuscateLuau(src, {
        preset: 'medium', seed: 42, stringCipherMode: 'rc4hmac',
        doubleStringEncryption: true, stringAuthTag: true,
    });
    assert.equal(rc4.stats.stringCipherMode, 'rc4hmac');
    assert.equal(rc4.stats.doubleStringEncryption, true);
    assert.equal(rc4.stats.stringAuthTag, true);
    assert.ok(!rc4.code.includes('RAHASIA_TIER7_JANGAN_BOCOR'));

    const max = obfuscateLuau(src, { preset: 'maximum', seed: 7 });
    assert.equal(max.stats.stringCipherMode, 'azt3');
    assert.equal(max.stats.doubleStringEncryption, true);
    assert.equal(max.stats.stringAuthTag, true);
    assert.ok(!max.code.includes('RAHASIA_TIER7_JANGAN_BOCOR'));
});

test('opsi lama stringCipher3Pass tetap dipetakan ke mode azt3', () => {
    const src = 'local s = "halo" print(s) return s';
    const r = obfuscateLuau(src, { preset: 'medium', seed: 5, stringCipher3Pass: true });
    assert.equal(r.stats.stringCipherMode, 'azt3');
    assert.equal(r.stats.stringCipher3Pass, true);
});

test('emitter menolak mode Tier 6/7 tanpa masterKey', () => {
    const bundle = protect('local s = "halo" print(s) return s', {
        preset: 'medium', seed: 42, stringCipherMode: 'rc4hmac',
    });
    delete bundle.profile.constantCipher.masterKey;
    assert.throws(() => emitLuauVM(bundle), /masterKey/);
});
