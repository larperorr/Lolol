// src/luau/obfuscator/polymorph.js
// Tahap 4 (Pass 4): Opcode Polymorphism & Per-Opcode Operand Encoding
//   - Acak nomor virtual opcode (0..255) untuk setiap build
//   - Stripping opcode tak terpakai agar VM lebih ramping & unik per-script
//   - Per-opcode operand bias encoding (setiap opcode punya kunci bias berbeda)

import { OpCode } from '../compiler/opcodes.js';

function collectProtos(rootProto, out = []) {
    out.push(rootProto);
    for (const sub of rootProto.protos) {
        collectProtos(sub, out);
    }
    return out;
}

/**
 * Menjalankan pass Opcode Polymorphism pada seluruh proto.
 */
export function runPolymorphismPass(rootProto, superOperators, rng, options) {
    const allProtos = collectProtos(rootProto);
    const superMap = new Map(superOperators.map((s) => [s.id, s]));

    // 1. Kumpulkan semua opcode yang benar-benar terpakai di seluruh proto
    const usedBaseOps = new Set();
    for (const proto of allProtos) {
        for (const ins of proto.code) {
            usedBaseOps.add(ins.op);
        }
    }

    // Jika stripUnusedOpcodes = false, sertakan semua opcode standar
    if (!options.stripUnusedOpcodes) {
        for (const opId of Object.values(OpCode)) {
            usedBaseOps.add(opId);
        }
    }

    // 2. Buat pool ID virtual opcode unik di rentang 1..254 (muat dalam 1 byte)
    const idPool = [];
    for (let i = 1; i <= 254; i++) idPool.push(i);
    if (options.randomizeOpcodes) {
        rng.shuffle(idPool);
    }

    const opcodeMap = new Map();        // baseOp -> virtualOp
    const reverseOpcodeMap = new Map(); // virtualOp -> descriptor
    const operandBiases = new Map();    // virtualOp -> { a, b, c, d, e, f }

    const sortedBaseOps = Array.from(usedBaseOps);
    if (options.randomizeOpcodes) {
        rng.shuffle(sortedBaseOps);
    }

    for (let i = 0; i < sortedBaseOps.length; i++) {
        const baseOp = sortedBaseOps[i];
        const vop = options.randomizeOpcodes ? idPool[i] : baseOp;
        const isSuper = superMap.has(baseOp);

        const biases = options.encodeOperands
            ? {
                a: rng.int(-511, 511),
                b: rng.int(-511, 511),
                c: rng.int(-511, 511),
                d: isSuper ? rng.int(-511, 511) : 0,
                e: isSuper ? rng.int(-511, 511) : 0,
                f: isSuper ? rng.int(-511, 511) : 0,
            }
            : { a: 0, b: 0, c: 0, d: 0, e: 0, f: 0 };

        opcodeMap.set(baseOp, vop);
        operandBiases.set(vop, biases);
        reverseOpcodeMap.set(vop, isSuper
            ? { kind: 'super', baseOp, steps: superMap.get(baseOp).steps, biases }
            : { kind: 'standard', baseOp, biases }
        );
    }

    // 3. Rewrite semua instruksi dengan virtual opcode + operand bias
    for (const proto of allProtos) {
        for (const ins of proto.code) {
            const vop = opcodeMap.get(ins.op);
            const biases = operandBiases.get(vop);
            ins.op = vop;
            ins.a += biases.a;
            ins.b += biases.b;
            ins.c += biases.c;
            if (ins.isSuper) {
                ins.d += biases.d;
                ins.e += biases.e;
                ins.f += biases.f;
            }
        }
    }

    // 4. Injeksi Decoy VM Handlers (handler palsu di dispatch tree untuk membingungkan devirtualizer)
    const decoyCount = options.decoyHandlers
        ? Math.min(options.maxDecoyHandlers ?? 8, Math.max(0, idPool.length - sortedBaseOps.length))
        : 0;
    let decoyHandlerCount = 0;

    if (options.randomizeOpcodes && decoyCount > 0) {
        const startIdx = sortedBaseOps.length;
        for (let i = 0; i < decoyCount; i++) {
            const decoyVop = idPool[startIdx + i];
            const decoyBiases = {
                a: rng.int(-511, 511),
                b: rng.int(-511, 511),
                c: rng.int(-511, 511),
                d: 0,
                e: 0,
                f: 0,
            };
            operandBiases.set(decoyVop, decoyBiases);
            reverseOpcodeMap.set(decoyVop, {
                kind: 'decoy',
                variant: rng.int(0, 5),
                biases: decoyBiases,
            });
            decoyHandlerCount++;
        }
    }

    // 5. Urutan virtual opcodes untuk binary-search dispatch tree di VM (diurutkan menaik)
    const activeVirtualOps = Array.from(reverseOpcodeMap.keys()).sort((a, b) => a - b);

    return {
        opcodeMap,
        reverseOpcodeMap,
        operandBiases,
        activeVirtualOps,
        decoyHandlerCount,
    };
}
