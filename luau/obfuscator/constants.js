// src/luau/obfuscator/constants.js
// Tahap 4 (Pass 2): Constant Pool Obfuscation
//   - Injeksi Fake / Decoy Constants
//   - Pengacakan urutan Constant Pool + remapping operand instruksi
//   - Rolling XOR Stream Encryption untuk seluruh konstanta String (UTF-8 safe)

import { OpCode, ConstantType } from '../compiler/opcodes.js';
import { encryptStringTier7 } from './hashSuite.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const DECOY_STRINGS = [
    '__index', '__newindex', '__call', '__metatable', 'Instance',
    'GetService', 'Workspace', 'ReplicatedStorage', 'HttpService',
    'Players', 'LocalPlayer', 'RunService', 'Heartbeat', 'task',
    'buffer', 'bit32', 'string', 'table', 'math', 'coroutine',
];

/**
 * Membuat parameter cipher konstanta unik per-build.
 */
export function createConstantCipher(rng) {
    // keyMul ganjil (1..255) agar LCG memiliki periode penuh di mod 256
    const keyMul = (rng.int(1, 127) * 2 + 1) & 0xff;
    return {
        keySeed: rng.int(1, 255),
        keyMul,
        keyAdd: rng.int(1, 255),
        numberMask: rng.bytes(8), // 8-byte XOR mask untuk IEEE-754 double di Tahap 5
    };
}

/**
 * Enkripsi byte array UTF-8 dengan rolling LCG-XOR keystream.
 */
export function encryptStringBytes(str, protoId, constIndex, cipher) {
    const raw = encoder.encode(str);
    const out = new Array(raw.length);
    let state = (cipher.keySeed + protoId * 31 + constIndex * 17) & 0xff;
    for (let i = 0; i < raw.length; i++) {
        state = (state * cipher.keyMul + cipher.keyAdd) & 0xff;
        out[i] = raw[i] ^ state;
    }
    return out;
}

/**
 * Dekripsi kembali byte array terenkripsi menjadi string JS (identik dengan dekriptor VM Luau).
 */
export function decryptStringBytes(encBytes, protoId, constIndex, cipher) {
    const raw = new Uint8Array(encBytes.length);
    let state = (cipher.keySeed + protoId * 31 + constIndex * 17) & 0xff;
    for (let i = 0; i < encBytes.length; i++) {
        state = (state * cipher.keyMul + cipher.keyAdd) & 0xff;
        raw[i] = encBytes[i] ^ state;
    }
    return decoder.decode(raw);
}

function generateFakeConstant(rng) {
    if (rng.chance(0.6)) {
        if (rng.chance(0.5)) {
            return { type: ConstantType.String, value: rng.pick(DECOY_STRINGS) };
        }
        // String acak mirip kunci/token
        const len = rng.int(6, 16);
        const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_';
        let s = '';
        for (let i = 0; i < len; i++) s += chars[rng.int(0, chars.length - 1)];
        return { type: ConstantType.String, value: s };
    }
    return { type: ConstantType.Number, value: rng.int(-100000, 100000) };
}

function obfuscateProtoConstants(proto, rng, cipher, options, stats) {
    for (const sub of proto.protos) {
        obfuscateProtoConstants(sub, rng, cipher, options, stats);
    }

    const origCount = proto.constants.length;
    const entries = proto.constants.map((c, oldIdx) => ({ oldIdx, constant: { ...c } }));

    // 1. Injeksi fake constants
    const fakeCount = options.fakeConstants > 0
        ? Math.min(options.fakeConstants, Math.max(2, Math.ceil(origCount * 0.5) + 2))
        : 0;

    for (let i = 0; i < fakeCount; i++) {
        entries.push({ oldIdx: -1, constant: generateFakeConstant(rng) });
        stats.fakeConstantsAdded++;
    }

    // 2. Acak urutan constant pool
    if (options.shuffleConstants && entries.length > 1) {
        rng.shuffle(entries);
    }

    const oldToNew = new Map();
    const newConstants = [];
    for (let newIdx = 0; newIdx < entries.length; newIdx++) {
        const entry = entries[newIdx];
        if (entry.oldIdx >= 0) {
            oldToNew.set(entry.oldIdx, newIdx);
        }
        newConstants.push(entry.constant);
    }

    // 3. Remap semua operand indeks konstanta di instruksi
    for (const ins of proto.code) {
        switch (ins.op) {
            case OpCode.LOADK:
            case OpCode.GETGLOBAL:
            case OpCode.SETGLOBAL:
            case OpCode.SETTABLEK:
                ins.b = oldToNew.get(ins.b);
                break;
            case OpCode.GETTABLEK:
            case OpCode.SELF:
                ins.c = oldToNew.get(ins.c);
                break;
        }
    }

    // 4. Enkripsi seluruh konstanta String: rolling keystream (default), atau
    //    Tier 6/7 (azt3 / rc4hmac, opsional double-layer rolling + tag HMAC)
    if (options.encryptStrings || cipher.mode || cipher.authTag) {
        for (let idx = 0; idx < newConstants.length; idx++) {
            const c = newConstants[idx];
            if (c.type === ConstantType.String) {
                c.encrypted = true;
                if (cipher.mode || cipher.authTag) {
                    const r = encryptStringTier7(c.value, proto.id, idx, cipher, rng);
                    c.bytes = r.bytes;
                    if (r.puzzle) c.puzzle = r.puzzle; // {aInv,b,c} — secret x tidak pernah disimpan
                    if (r.authTag) c.authTag = r.authTag;
                } else {
                    c.bytes = encryptStringBytes(c.value, proto.id, idx, cipher);
                }
                delete c.value; // Hapus plaintext dari bytecode!
                stats.encryptedStrings++;
            }
        }
    }

    proto.constants = newConstants;
}

/**
 * Menjalankan Constant Pool Obfuscation pada root Proto dan seluruh child proto.
 */
export function runConstantsPass(rootProto, rng, options, stats) {
    const cipher = createConstantCipher(rng);
    // Tier 6/7: mode cipher string + material kuncinya (hanya dikonsumsi saat
    // opsi terkait menyala, agar urutan RNG build lama tidak berubah saat mati).
    // stringCipher3Pass lama dipetakan ke mode 'azt3' untuk kompatibilitas.
    let mode = null;
    if (options.stringCipherMode === 'azt3' || options.stringCipherMode === 'rc4hmac') {
        mode = options.stringCipherMode;
    } else if (options.stringCipher3Pass) {
        mode = 'azt3';
    }
    if (mode) cipher.mode = mode;
    if (options.doubleStringEncryption) cipher.doubleLayer = true;
    if (options.stringAuthTag) cipher.authTag = true;
    if (mode || cipher.authTag) {
        cipher.masterKey = rng.bytes(16);
        if (mode === 'azt3') {
            const seedBytes = rng.bytes(4);
            cipher.customShaSeed = (
                seedBytes[0] * 16777216 + seedBytes[1] * 65536 + seedBytes[2] * 256 + seedBytes[3]
            ) >>> 0;
        }
    }
    obfuscateProtoConstants(rootProto, rng, cipher, options, stats);
    return cipher;
}
