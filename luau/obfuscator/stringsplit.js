// src/luau/obfuscator/stringsplit.js
// Tahap 4 (Pass tambahan): IR-Level String Constant Splitting (UTF-8 / codepoint safe).
// Memecah konstanta string panjang yang dimuat oleh LOADK menjadi beberapa
// potongan acak + instruksi CONCAT pada register scratch khusus, sehingga string
// utuh tidak pernah ada di constant pool (bahkan setelah dekripsi konstan).

import { OpCode, JUMP_OPCODES, ConstantType } from '../compiler/opcodes.js';

function findOrAddStringConstant(proto, str) {
    for (let i = 0; i < proto.constants.length; i++) {
        const c = proto.constants[i];
        if (c.type === ConstantType.String && c.value === str) {
            return i;
        }
    }
    const idx = proto.constants.length;
    proto.constants.push({ type: ConstantType.String, value: str });
    return idx;
}

/**
 * Memecah string menjadi `parts` potongan non-kosong pada batas Unicode codepoint
 * agar tidak memotong karakter multi-byte (mis. emoji).
 */
function splitUnicodeString(str, minParts, maxParts, rng) {
    const chars = Array.from(str);
    if (chars.length < 4) return null;

    const targetParts = Math.min(chars.length, rng.int(minParts, maxParts));
    if (targetParts < 2) return null;

    // Pilih (targetParts - 1) titik potong unik di rentang [1, chars.length - 1]
    const cutPool = [];
    for (let i = 1; i < chars.length; i++) cutPool.push(i);
    rng.shuffle(cutPool);
    const cuts = cutPool.slice(0, targetParts - 1).sort((a, b) => a - b);

    const pieces = [];
    let prev = 0;
    for (const cut of cuts) {
        pieces.push(chars.slice(prev, cut).join(''));
        prev = cut;
    }
    pieces.push(chars.slice(prev).join(''));
    return pieces;
}

function splitProtoStrings(proto, rng, options, stats) {
    for (const sub of proto.protos) {
        splitProtoStrings(sub, rng, options, stats);
    }

    const minLen = options.stringSplitMinLength ?? 5;
    const minParts = options.stringSplitMinParts ?? 2;
    const maxParts = options.stringSplitMaxParts ?? 4;

    // Kumpulkan semua indeks konstanta yang dipakai oleh instruksi selain LOADK
    // (seperti GETGLOBAL/SETGLOBAL/GETTABLEK/SETTABLEK/SELF) agar konstanta
    // yang khusus hanya dipakai LOADK bisa dihapus dari pool setelah dipecah!
    const nonLoadkConstRefs = new Set();
    for (const ins of proto.code) {
        if (ins.op === OpCode.GETGLOBAL || ins.op === OpCode.SETGLOBAL || ins.op === OpCode.SETTABLEK) {
            nonLoadkConstRefs.add(ins.b);
        } else if (ins.op === OpCode.GETTABLEK || ins.op === OpCode.SELF) {
            nonLoadkConstRefs.add(ins.c);
        }
    }

    const oldCode = proto.code;
    const newCode = [];
    const oldToNew = new Map();
    const replacedConstIndices = new Set();

    // Siapkan blok register scratch khusus di atas maxStackSize untuk menampung potongan CONCAT
    let maxScratchNeeded = 0;
    const scratchBase = proto.maxStackSize;

    for (let pc = 0; pc < oldCode.length; pc++) {
        const ins = oldCode[pc];
        oldToNew.set(pc, newCode.length);

        const prevSkipsNext = pc > 0 && oldCode[pc - 1].op === OpCode.LOADBOOL && oldCode[pc - 1].c !== 0;

        if (ins.op === OpCode.LOADK && !prevSkipsNext) {
            const c = proto.constants[ins.b];
            if (c && c.type === ConstantType.String && Array.from(c.value).length >= minLen) {
                const pieces = splitUnicodeString(c.value, minParts, maxParts, rng);
                if (pieces && pieces.length >= 2) {
                    if (pieces.length > maxScratchNeeded) {
                        maxScratchNeeded = pieces.length;
                    }
                    for (let i = 0; i < pieces.length; i++) {
                        const kPiece = findOrAddStringConstant(proto, pieces[i]);
                        newCode.push({
                            op: OpCode.LOADK,
                            a: scratchBase + i,
                            b: kPiece,
                            c: 0,
                            line: ins.line || 0,
                        });
                    }
                    newCode.push({
                        op: OpCode.CONCAT,
                        a: ins.a,
                        b: scratchBase,
                        c: scratchBase + pieces.length - 1,
                        line: ins.line || 0,
                    });
                    replacedConstIndices.add(ins.b);
                    stats.stringsSplit++;
                    continue;
                }
            }
        }

        newCode.push(ins);
    }

    if (maxScratchNeeded === 0) return;

    proto.maxStackSize += maxScratchNeeded;

    // Remap semua jump target dari oldPc -> newPc
    for (const ins of newCode) {
        if (JUMP_OPCODES.has(ins.op)) {
            const mapped = oldToNew.get(ins.b);
            if (mapped === undefined) {
                throw new Error(`StringSplit error: missing jump mapping for pc=${ins.b}`);
            }
            ins.b = mapped;
        }
    }

    // Kosongkan string utuh yang sudah tidak lagi dirujuk agar benar-benar hilang dari pool
    for (const idx of replacedConstIndices) {
        if (!nonLoadkConstRefs.has(idx)) {
            proto.constants[idx] = { type: ConstantType.Nil, value: null };
        }
    }

    proto.code = newCode;
}

/**
 * Menjalankan pass pemecahan konstanta string pada root Proto dan seluruh child proto.
 */
export function runStringSplitPass(rootProto, rng, options, stats) {
    splitProtoStrings(rootProto, rng, options, stats);
}
