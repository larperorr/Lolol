// src/luau/obfuscator/superoperators.js
// Tahap 4 (Pass 3): Super-Operators (Instruction Fusion)
// Menggabungkan pasangan instruksi non-branch yang sering muncul menjadi
// opcode fusi kustom (SUPER_OP) baru yang unik di setiap build.

import { OpCode, JUMP_OPCODES } from '../compiler/opcodes.js';

export const SUPER_OP_BASE = 1000;

const FUSABLE_OPCODES = new Set([
    OpCode.LOADNIL,
    OpCode.LOADBOOL,
    OpCode.LOADK,
    OpCode.MOVE,
    OpCode.GETGLOBAL,
    OpCode.SETGLOBAL,
    OpCode.GETUPVAL,
    OpCode.SETUPVAL,
    OpCode.NEWTABLE,
    OpCode.GETTABLE,
    OpCode.GETTABLEK,
    OpCode.SETTABLE,
    OpCode.SETTABLEK,
    OpCode.SELF,
    OpCode.ADD,
    OpCode.SUB,
    OpCode.MUL,
    OpCode.DIV,
    OpCode.IDIV,
    OpCode.MOD,
    OpCode.POW,
    OpCode.UNM,
    OpCode.NOT,
    OpCode.LEN,
    OpCode.CONCAT,
    OpCode.TOSTRING,
    OpCode.EQ,
    OpCode.NEQ,
    OpCode.LT,
    OpCode.LE,
]);

function isFusable(ins) {
    if (!FUSABLE_OPCODES.has(ins.op)) return false;
    if (ins.op === OpCode.LOADBOOL && ins.c !== 0) return false;
    return true;
}

function collectJumpTargets(proto) {
    const targets = new Set();
    for (const ins of proto.code) {
        if (JUMP_OPCODES.has(ins.op)) {
            targets.add(ins.b);
        }
    }
    return targets;
}

function collectAllProtos(rootProto, out = []) {
    out.push(rootProto);
    for (const sub of rootProto.protos) {
        collectAllProtos(sub, out);
    }
    return out;
}

/**
 * Menjalankan Super-Operator fusion di seluruh proto.
 * Mengembalikan daftar deskriptor super-operator yang dibuat.
 */
export function runSuperOperatorsPass(rootProto, rng, options, stats) {
    const allProtos = collectAllProtos(rootProto);
    const maxSuperOps = options.maxSuperOperators ?? 12;
    const minFreq = options.minSuperOpFrequency ?? 2;

    // 1. Hitung frekuensi pasangan instruksi yang valid di seluruh program
    const pairFreq = new Map();
    const targetsPerProto = new Map();

    for (const proto of allProtos) {
        const targets = collectJumpTargets(proto);
        targetsPerProto.set(proto, targets);
        const code = proto.code;

        for (let pc = 0; pc + 1 < code.length; pc++) {
            if (targets.has(pc + 1)) continue;
            const i1 = code[pc];
            const i2 = code[pc + 1];
            if (!isFusable(i1) || !isFusable(i2)) continue;

            const key = `${i1.op}:${i2.op}`;
            pairFreq.set(key, (pairFreq.get(key) || 0) + 1);
        }
    }

    // 2. Pilih pasangan dengan frekuensi tertinggi
    const candidates = Array.from(pairFreq.entries())
        .filter(([, count]) => count >= minFreq)
        .sort((a, b) => b[1] - a[1])
        .slice(0, maxSuperOps);

    if (candidates.length === 0) {
        return [];
    }

    // Acak urutan pemilihan ID agar fingerprint super-op selalu berubah tiap build
    rng.shuffle(candidates);

    const pairToSuper = new Map();
    const superOperators = [];

    for (let i = 0; i < candidates.length; i++) {
        const [key] = candidates[i];
        const [op1, op2] = key.split(':').map(Number);
        const id = SUPER_OP_BASE + i;
        const desc = { id, steps: [op1, op2], fusions: 0 };
        pairToSuper.set(key, desc);
        superOperators.push(desc);
    }

    // 3. Terapkan fusi ke setiap proto & perbarui semua target jump
    for (const proto of allProtos) {
        const targets = targetsPerProto.get(proto);
        const oldCode = proto.code;
        const newCode = [];
        const oldToNew = new Map();

        let pc = 0;
        while (pc < oldCode.length) {
            const newPc = newCode.length;
            oldToNew.set(pc, newPc);

            if (pc + 1 < oldCode.length && !targets.has(pc + 1)) {
                const i1 = oldCode[pc];
                const i2 = oldCode[pc + 1];
                if (isFusable(i1) && isFusable(i2)) {
                    const superDesc = pairToSuper.get(`${i1.op}:${i2.op}`);
                    if (superDesc) {
                        newCode.push({
                            op: superDesc.id,
                            a: i1.a,
                            b: i1.b,
                            c: i1.c,
                            d: i2.a,
                            e: i2.b,
                            f: i2.c,
                            isSuper: true,
                            line: i1.line || 0,
                        });
                        superDesc.fusions++;
                        pc += 2;
                        continue;
                    }
                }
            }

            newCode.push(oldCode[pc]);
            pc += 1;
        }

        // Remap semua jump target dari oldPc -> newPc
        for (const ins of newCode) {
            if (!ins.isSuper && JUMP_OPCODES.has(ins.op)) {
                const mapped = oldToNew.get(ins.b);
                if (mapped === undefined) {
                    throw new Error(`SuperOperators error: missing jump mapping for pc=${ins.b}`);
                }
                ins.b = mapped;
            }
        }

        proto.code = newCode;
    }

    // Filter hanya super-operator yang benar-benar terpakai (karena greedy overlap bisa mengurangi count)
    const activeSupers = superOperators.filter((s) => s.fusions > 0);
    stats.superOpCount = activeSupers.length;
    return activeSupers;
}
