// src/luau/vm/serializer.js
// Tahap 5 (Bagian 1): Binary Bytecode Serializer + Stream Encryption + Shuffled Base64.

import { ConstantType } from '../compiler/opcodes.js';
import { SeededRng } from '../obfuscator/prng.js';
import { encryptStringBytes } from '../obfuscator/constants.js';
import { encryptStringTier7 } from '../obfuscator/hashSuite.js';
import { AZT_B85_ALPHABET, wrapAzFrame } from './aztCodec.js';

const BASE64_STD = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const textEncoder = new TextEncoder();

class ByteWriter {
    constructor() {
        this.bytes = [];
    }

    writeByte(b) {
        this.bytes.push(b & 0xff);
    }

    writeBytes(arr) {
        for (let i = 0; i < arr.length; i++) {
            this.bytes.push(arr[i] & 0xff);
        }
    }

    /**
     * Unsigned LEB128 varint (mendukung integer non-negatif hingga 53-bit).
     */
    writeVarint(n) {
        if (n < 0) throw new RangeError(`writeVarint expects non-negative integer, got ${n}`);
        let v = Math.floor(n);
        while (v >= 0x80) {
            this.bytes.push((v & 0x7f) | 0x80);
            v = Math.floor(v / 128);
        }
        this.bytes.push(v & 0x7f);
    }

    /**
     * Signed ZigZag + LEB128 varint (mendukung integer positif & negatif).
     */
    writeSignedVarint(n) {
        const zz = n >= 0 ? n * 2 : (-n) * 2 - 1;
        this.writeVarint(zz);
    }

    /**
     * IEEE-754 little-endian 64-bit float, di-XOR dengan 8-byte numberMask.
     */
    writeMaskedDouble(num, mask) {
        const buf = new ArrayBuffer(8);
        const view = new DataView(buf);
        view.setFloat64(0, num, true); // little-endian
        for (let i = 0; i < 8; i++) {
            this.bytes.push(view.getUint8(i) ^ (mask[i] & 0xff));
        }
    }
}

/**
 * Rolling checksum 32-bit deterministik (identik dengan verifier di Luau VM).
 */
export function computeChecksum(bytes, salt) {
    let h = (salt >>> 0) % 1048573;
    for (let i = 0; i < bytes.length; i++) {
        h = (h * 33 + bytes[i] + 17) % 1048573;
    }
    return h;
}

/**
 * Tier 4: Checksum konten per-proto (build-time; definisi identik dengan verifier
 * di runtime readProto). Feed = 4-byte little-endian dari tiap nilai.
 * Urutan feed: pid, maxStackSize, jumlah konstanta, [string constants: panjang +
 * raw bytes], jumlah instruksi, [op mentah + operand tiap instruksi], jumlah
 * upvalue, [isLocal + index terdekripsi]. Nilai disimpan di payload, diverifikasi
 * ulang saat load, DAN dicampur ke rolling opcode mask — patch byte bytecode apa
 * pun membuat decode opcode proto itu menjadi garbage atau memicu error.
 */
function computeProtoChk(p, salt) {
    let h = (salt >>> 0) % 1048573;
    const f32 = (n) => {
        let v = n | 0;
        for (let k = 0; k < 4; k++) {
            h = (h * 33 + (v % 256 + 256) % 256 + 17) % 1048573;
            v = Math.floor(v / 256);
        }
    };
    f32(p.id);
    f32(p.maxStackSize);
    f32(p.constants.length);
    for (const c of p.constants) {
        if (c.type === ConstantType.String) {
            const raw = c.encrypted ? c.bytes : Array.from(textEncoder.encode(c.value));
            f32(raw.length);
            for (let i = 0; i < raw.length; i++) f32(raw[i]);
        }
    }
    f32(p.code.length);
    for (const ins of p.code) {
        f32(ins.op);
        f32(ins.a);
        f32(ins.b);
        f32(ins.c);
        if (ins.isSuper) {
            f32(ins.d);
            f32(ins.e);
            f32(ins.f);
        }
    }
    f32(p.upvalues.length);
    for (const uv of p.upvalues) {
        f32(uv.isLocal ? 1 : 0);
        f32(uv.index);
    }
    return h;
}

/**
 * Encode byte array menjadi string printable ASCII memakai alfabet 64-karakter acak.
 */
export function encodeCustomBase64(bytes, alphabet) {
    let out = '';
    const len = bytes.length;
    let i = 0;
    while (i < len) {
        const b0 = bytes[i++];
        const has1 = i < len;
        const b1 = has1 ? bytes[i++] : 0;
        const has2 = i < len;
        const b2 = has2 ? bytes[i++] : 0;

        const triple = (b0 << 16) | (b1 << 8) | b2;
        out += alphabet[(triple >>> 18) & 0x3f];
        out += alphabet[(triple >>> 12) & 0x3f];
        out += has1 ? alphabet[(triple >>> 6) & 0x3f] : '=';
        out += has2 ? alphabet[triple & 0x3f] : '=';
    }
    return out;
}

/**
 * Decode custom Base64 kembali menjadi Uint8Array (untuk pengujian & verifikasi).
 */
export function decodeCustomBase64(str, alphabet) {
    const rev = new Map();
    for (let i = 0; i < alphabet.length; i++) {
        rev.set(alphabet[i], i);
    }
    const out = [];
    for (let i = 0; i < str.length; i += 4) {
        const c0 = rev.get(str[i]);
        const c1 = rev.get(str[i + 1]);
        const pad2 = str[i + 2] === '=';
        const pad3 = str[i + 3] === '=';
        const c2 = pad2 ? 0 : rev.get(str[i + 2]);
        const c3 = pad3 ? 0 : rev.get(str[i + 3]);

        const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
        out.push((triple >>> 16) & 0xff);
        if (!pad2) out.push((triple >>> 8) & 0xff);
        if (!pad3) out.push(triple & 0xff);
    }
    return new Uint8Array(out);
}

/**
 * Mengenkripsi payload byte stream dengan kunci 16-byte + posisi bergulir.
 */
function encryptPayloadStream(plainBytes, keyBytes) {
    const out = new Uint8Array(plainBytes.length);
    const kLen = keyBytes.length;
    let state = keyBytes[0] & 0xff;
    for (let i = 0; i < plainBytes.length; i++) {
        const k = keyBytes[i % kLen] ^ state;
        out[i] = plainBytes[i] ^ (k & 0xff);
        state = (state * 29 + keyBytes[(i + 3) % kLen] + 7) & 0xff;
    }
    return out;
}

const DECOY_CONST_STRINGS = [
    '__index', '__newindex', '__call', '__iter', 'Instance', 'GetService',
    'Workspace', 'RunService', 'Heartbeat', 'HttpService', 'LocalPlayer',
    'ReplicatedStorage', 'task', 'coroutine', 'require', 'spawn', 'wait',
];

/**
 * Tier 4: Membuat satu proto palsu (junk bytecode yang tak pernah direferensikan
 * CLOSURE manapun) untuk membanjiri static analyzer / devirtualizer dengan
 * kode yang tampak sah namun tak bermakna.
 */
function makeDecoyProto(rng, nonSuperVops, constantCipher, encryptStrings) {
    const pid = rng.int(50000, 99999);
    const constCount = rng.int(1, 4);
    const constants = [];
    for (let i = 0; i < constCount; i++) {
        const roll = rng.next();
        if (roll < 0.15) {
            constants.push({ type: ConstantType.Nil });
        } else if (roll < 0.3) {
            constants.push({ type: ConstantType.Boolean, value: rng.chance(0.5) });
        } else if (roll < 0.55) {
            constants.push({ type: ConstantType.Number, value: rng.int(-100000, 100000) });
        } else {
            const raw = rng.chance(0.5)
                ? rng.pick(DECOY_CONST_STRINGS)
                : Array.from({ length: rng.int(5, 12) }, () => 'abcdefghijklmnopqrstuvwxyz0123456789_'[rng.int(0, 36)]).join('');
            if (encryptStrings && (constantCipher.mode || constantCipher.authTag)) {
                const r = encryptStringTier7(raw, pid, i, constantCipher, rng);
                const decoyConst = {
                    type: ConstantType.String,
                    encrypted: true,
                    bytes: r.bytes,
                    value: raw,
                };
                if (r.puzzle) decoyConst.puzzle = r.puzzle;
                if (r.authTag) decoyConst.authTag = r.authTag;
                constants.push(decoyConst);
            } else if (encryptStrings) {
                constants.push({
                    type: ConstantType.String,
                    encrypted: true,
                    bytes: encryptStringBytes(raw, pid, i, constantCipher),
                    value: raw,
                });
            } else {
                constants.push({ type: ConstantType.String, value: raw });
            }
        }
    }

    const codeLen = rng.int(2, 7);
    const code = [];
    for (let i = 0; i < codeLen; i++) {
        code.push({
            op: rng.pick(nonSuperVops),
            a: rng.int(0, 5),
            b: rng.int(-511, 511),
            c: rng.int(-511, 511),
        });
    }

    const upvalueCount = rng.int(0, 2);
    const upvalues = [];
    for (let i = 0; i < upvalueCount; i++) {
        upvalues.push({ isLocal: rng.chance(0.5), index: rng.int(0, 6) });
    }

    return {
        id: pid,
        numParams: rng.int(0, 3),
        isVararg: rng.chance(0.3),
        maxStackSize: rng.int(2, 8),
        constants,
        code,
        upvalues,
        protos: [],
        isDecoy: true,
    };
}

/**
 * Men-serialisasi ProtectedBundle dari Tahap 4 menjadi payload biner terenkripsi
 * + encoding alphabet acak + metadata format untuk VM Emitter.
 */
export function serializeBundle(bundle) {
    const rng = new SeededRng((bundle.seed ^ 0xa5a55a5a) >>> 0);
    const { proto, profile } = bundle;
    const { constantCipher, opcodeCipher, antiTamper, upvalueCipher, protoBind, reverseOpcodeMap } = profile;

    // Tier 4 flags
    const encryptUpvals = Boolean(upvalueCipher && upvalueCipher.enabled);
    const protoBindOn = Boolean(protoBind && protoBind.enabled);
    const decoyProtosOn = Boolean(bundle.options.decoyProtos);
    const maxDecoyProtos = Math.max(0, bundle.options.maxDecoyProtos ?? 4);
    let decoyProtoCount = 0;
    let upvaluesEncrypted = 0;

    // Daftar virtual opcode non-super (4 operand) untuk instruksi decoy proto
    const nonSuperVops = [];
    for (const [vop, desc] of reverseOpcodeMap) {
        if (desc.kind !== 'super') nonSuperVops.push(vop);
    }

    // 1. Tag tipe konstanta diacak per build (4 nilai unik dalam 1..250)
    const tagPool = [];
    for (let i = 1; i <= 250; i++) tagPool.push(i);
    rng.shuffle(tagPool);
    const constTags = {
        nil: tagPool[0],
        boolean: tagPool[1],
        number: tagPool[2],
        string: tagPool[3],
    };

    // 2. Magic header 2 byte unik per build
    const magic = [rng.int(1, 255), rng.int(1, 255)];

    // 3. Serialisasi hierarki proto ke ByteWriter
    const bodyWriter = new ByteWriter();

    function writeProto(p) {
        bodyWriter.writeVarint(p.id);
        bodyWriter.writeVarint(p.numParams);
        bodyWriter.writeByte(p.isVararg ? 1 : 0);
        bodyWriter.writeVarint(p.maxStackSize);

        // Tier 4: checksum konten per-proto (0 jika bindProtoChecksum mati).
        // Nilai ini dicampur ke rolling opcode mask di bawah (mix) & dibaca runtime.
        const pchk = protoBindOn ? computeProtoChk(p, protoBind.salt) : 0;
        bodyWriter.writeVarint(pchk);
        const mix = (p.id + (pchk % 256)) | 0;

        // Constants
        bodyWriter.writeVarint(p.constants.length);
        for (const c of p.constants) {
            if (c.type === ConstantType.Nil) {
                bodyWriter.writeByte(constTags.nil);
            } else if (c.type === ConstantType.Boolean) {
                bodyWriter.writeByte(constTags.boolean);
                bodyWriter.writeByte(c.value ? 1 : 0);
            } else if (c.type === ConstantType.Number) {
                bodyWriter.writeByte(constTags.number);
                bodyWriter.writeMaskedDouble(c.value, constantCipher.numberMask);
            } else if (c.type === ConstantType.String) {
                bodyWriter.writeByte(constTags.string);
                // Tier 6: string 3-pass menyimpan field puzzle (aInv,b,c sebagai
                // u16 LE) sebelum panjang+cipher. Field puzzle TIDAK ikut feed
                // computeProtoChk (feed tetap panjang+cipher bytes, identik
                // dengan verifier di Luau).
                if (c.puzzle) {
                    bodyWriter.writeByte(c.puzzle.aInv & 0xff);
                    bodyWriter.writeByte((c.puzzle.aInv >>> 8) & 0xff);
                    bodyWriter.writeByte(c.puzzle.b & 0xff);
                    bodyWriter.writeByte((c.puzzle.b >>> 8) & 0xff);
                    bodyWriter.writeByte(c.puzzle.c & 0xff);
                    bodyWriter.writeByte((c.puzzle.c >>> 8) & 0xff);
                }
                const rawBytes = c.encrypted
                    ? c.bytes
                    : Array.from(textEncoder.encode(c.value));
                bodyWriter.writeVarint(rawBytes.length);
                bodyWriter.writeBytes(rawBytes);
                // Tier 7: tag autentikasi 4 byte setelah cipher (tidak ikut feed protoBind)
                if (c.authTag) bodyWriter.writeBytes(c.authTag);
            } else {
                throw new Error(`Unknown constant type: ${c.type}`);
            }
        }

        // Instructions
        bodyWriter.writeVarint(p.code.length);
        for (let pc = 0; pc < p.code.length; pc++) {
            const ins = p.code[pc];
            let opByte = ins.op & 0xff;
            if (opcodeCipher && opcodeCipher.enabled) {
                const mask = ((pc + 1) * opcodeCipher.k1 + mix * opcodeCipher.k3 + opcodeCipher.k2) & 0xff;
                opByte = (opByte ^ mask) & 0xff;
            }
            bodyWriter.writeByte(opByte);
            bodyWriter.writeSignedVarint(ins.a);
            bodyWriter.writeSignedVarint(ins.b);
            bodyWriter.writeSignedVarint(ins.c);
            if (ins.isSuper) {
                bodyWriter.writeSignedVarint(ins.d);
                bodyWriter.writeSignedVarint(ins.e);
                bodyWriter.writeSignedVarint(ins.f);
            }
        }

        // Upvalues (Tier 4: ter-XOR + bias acak per posisi & proto)
        bodyWriter.writeVarint(p.upvalues.length);
        for (let ui = 0; ui < p.upvalues.length; ui++) {
            const uv = p.upvalues[ui];
            if (encryptUpvals) {
                const uKey = (upvalueCipher.mul * (ui + 1) + upvalueCipher.add + p.id) & 0xff;
                const uBias = (upvalueCipher.biasMul * (ui + 1) + upvalueCipher.biasAdd + p.id) & 1023;
                bodyWriter.writeByte(((uv.isLocal ? 1 : 0) ^ uKey) & 0xff);
                bodyWriter.writeVarint(uv.index + uBias);
                upvaluesEncrypted++;
            } else {
                bodyWriter.writeByte(uv.isLocal ? 1 : 0);
                bodyWriter.writeVarint(uv.index);
            }
        }

        // Child Protos (asli dulu agar indeks CLOSURE tetap valid, lalu decoy proto palsu)
        // Decoy proto tidak menurunkan decoy lagi (p.isDecoy) agar rekursi tetap terbatas.
        const decoyCount = decoyProtosOn && !p.isDecoy && nonSuperVops.length > 0
            ? rng.int(0, maxDecoyProtos)
            : 0;
        bodyWriter.writeVarint(p.protos.length + decoyCount);
        for (const sub of p.protos) {
            writeProto(sub);
        }
        for (let di = 0; di < decoyCount; di++) {
            writeProto(makeDecoyProto(rng, nonSuperVops, constantCipher, Boolean(bundle.options.encryptStrings) || Boolean(constantCipher.mode) || Boolean(constantCipher.authTag)));
            decoyProtoCount++;
        }
    }

    writeProto(proto);

    // 4. Gabungkan header (magic + checksum) + body
    const bodyBytes = bodyWriter.bytes;
    const checksum = computeChecksum(bodyBytes, antiTamper.integritySalt);

    const frameWriter = new ByteWriter();
    frameWriter.writeByte(magic[0]);
    frameWriter.writeByte(magic[1]);
    frameWriter.writeVarint(checksum);
    frameWriter.writeBytes(bodyBytes);

    // 5. Enkripsi seluruh stream dengan bytecodeKey (Layer 1)
    let encryptedBytes = encryptPayloadStream(frameWriter.bytes, antiTamper.bytecodeKey);

    // 5b. Tier 3 Layer 2 Envelope: Block Transposition + Modular Substitution
    const layer2Cipher = profile.layer2Cipher;
    if (layer2Cipher && layer2Cipher.enabled) {
        const out = encryptedBytes.slice();
        const bs = layer2Cipher.blockSize;
        for (let b = 0; b + bs <= out.length; b += bs) {
            let l = b;
            let r = b + bs - 1;
            while (l < r) {
                const tmp = out[l];
                out[l] = out[r];
                out[r] = tmp;
                l++;
                r--;
            }
        }
        const { xorSalt, mul, add } = layer2Cipher;
        for (let i = 0; i < out.length; i++) {
            out[i] = (((out[i] + ((i * mul + add) & 0xff)) & 0xff) ^ xorSalt) & 0xff;
        }
        encryptedBytes = out;
    }

    // 6. Encoding payload: Tier 5 envelope AZT (opsional) atau Base64 alfabet acak.
    // Envelope AZT diterapkan PALING LUAR, di atas Layer 1 + Layer 2, persis
    // seperti AZT_WrapFrame di AZT aslinya:
    //   bytes terenkripsi -> NibbleRot -> Delta -> Feistel -> LZ77 -> Base85+Dict
    // Decoder Luau di emitter.js membalik rantai ini sebelum Layer 2/Layer 1.
    let encodedPayload;
    let alphabet;
    let aztEnvelope = null;
    const aztCfg = profile.aztEnvelope;
    if (aztCfg && aztCfg.enabled) {
        const framed = wrapAzFrame(encryptedBytes, aztCfg);
        encodedPayload = framed.encoded;
        alphabet = AZT_B85_ALPHABET;
        aztEnvelope = {
            enabled: true,
            encoded: framed.encoded,
            dict: framed.dict,
            compLen: framed.compLen,
            rawLen: encryptedBytes.length,
            alphabet: AZT_B85_ALPHABET,
            codec: {
                rotShift: aztCfg.rotShift,
                rotMask: aztCfg.rotMask,
                deltaSeed: aztCfg.deltaSeed,
                feistelK1: aztCfg.feistelK1,
                feistelK2: aztCfg.feistelK2,
            },
        };
    } else {
        // Acak alfabet Base64 khusus untuk build ini
        alphabet = rng.shuffle(BASE64_STD.split('')).join('');
        encodedPayload = encodeCustomBase64(encryptedBytes, alphabet);
    }

    return {
        encodedPayload,
        alphabet,
        aztEnvelope,
        payloadEncoding: aztEnvelope ? 'azt-base85-dict' : 'custom-base64',
        magic,
        constTags,
        checksum,
        rawByteLength: frameWriter.bytes.length,
        decoyProtoCount,
        upvaluesEncrypted,
    };
}
