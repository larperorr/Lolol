// src/luau/obfuscator/controlflow.js
// Tahap 4 (Pass 1): Control-Flow Obfuscation
//   - Pemecahan fungsi menjadi Basic Blocks
//   - Injeksi Dead / Decoy Blocks yang tampak realistis
//   - Pengacakan urutan Basic Blocks (CFG Shuffling) + entry trampoline
//   - Opaque Predicates pada transisi antar-blok

import { OpCode, JUMP_OPCODES, ConstantType } from '../compiler/opcodes.js';

function isTerminator(op) {
    return JUMP_OPCODES.has(op) || op === OpCode.RETURN;
}

function isUnconditionalTransfer(op) {
    return (
        op === OpCode.JMP ||
        op === OpCode.RETURN ||
        op === OpCode.FORPREP ||
        op === OpCode.FORGPREP
    );
}

function isMultiRetProducer(ins) {
    if (!ins) return false;
    return (
        (ins.op === OpCode.CALL && ins.c === 0) ||
        (ins.op === OpCode.VARARG && ins.b === 0)
    );
}

function findOrAddConstant(proto, type, value) {
    for (let i = 0; i < proto.constants.length; i++) {
        const c = proto.constants[i];
        if (c.type === type && Object.is(c.value, value)) {
            return i;
        }
    }
    const idx = proto.constants.length;
    proto.constants.push({ type, value });
    return idx;
}

function buildDecoyBlock(proto, blockId, targetBlockId, rng) {
    const maxReg = Math.max(0, proto.maxStackSize - 1);
    const instrs = [];
    const len = rng.int(2, 4);

    // Pastikan minimal ada 1 constant angka di pool
    const kSeed = findOrAddConstant(proto, ConstantType.Number, rng.int(11, 997));

    for (let i = 0; i < len; i++) {
        const rA = rng.int(0, maxReg);
        const rB = rng.int(0, maxReg);
        const rC = rng.int(0, maxReg);
        const choice = rng.int(0, 4);

        if (choice === 0) {
            instrs.push({ op: OpCode.LOADK, a: rA, b: rng.int(0, proto.constants.length - 1), c: 0, line: 0 });
        } else if (choice === 1) {
            instrs.push({ op: OpCode.MOVE, a: rA, b: rB, c: 0, line: 0 });
        } else if (choice === 2) {
            const arith = rng.pick([OpCode.ADD, OpCode.SUB, OpCode.MUL, OpCode.MOD]);
            instrs.push({ op: arith, a: rA, b: rB, c: rC, line: 0 });
        } else if (choice === 3) {
            instrs.push({ op: OpCode.LOADBOOL, a: rA, b: rng.int(0, 1), c: 0, line: 0 });
        } else {
            instrs.push({ op: OpCode.LOADK, a: rA, b: kSeed, c: 0, line: 0 });
        }
    }

    // Tutup decoy block dengan jump simbolik ke blok acak
    instrs.push({
        op: OpCode.JMP,
        a: 0,
        b: targetBlockId,
        c: 0,
        line: 0,
        _isSymJump: true,
    });

    return {
        id: blockId,
        isDecoy: true,
        instructions: instrs,
        fallthroughId: null,
    };
}

function obfuscateProtoCFG(proto, rng, options, stats) {
    // Rekursi ke child protos lebih dulu
    for (const sub of proto.protos) {
        obfuscateProtoCFG(sub, rng, options, stats);
    }

    const code = proto.code;
    if (code.length <= 2) return;

    // 1. Identifikasi semua leader Basic Block
    const leaders = new Set([0]);
    for (let pc = 0; pc < code.length; pc++) {
        const ins = code[pc];
        if (JUMP_OPCODES.has(ins.op)) {
            if (ins.b >= 0 && ins.b < code.length) {
                leaders.add(ins.b);
            }
            if (pc + 1 < code.length) {
                leaders.add(pc + 1);
            }
        } else if (ins.op === OpCode.RETURN) {
            if (pc + 1 < code.length) {
                leaders.add(pc + 1);
            }
        }
    }

    const sortedLeaders = Array.from(leaders).sort((a, b) => a - b);
    const pcToBlockId = new Map();
    for (let i = 0; i < sortedLeaders.length; i++) {
        pcToBlockId.set(sortedLeaders[i], i);
    }

    // 2. Bangun daftar Basic Blocks dengan target jump simbolik (blockId)
    const blocks = [];
    for (let i = 0; i < sortedLeaders.length; i++) {
        const start = sortedLeaders[i];
        const end = i + 1 < sortedLeaders.length ? sortedLeaders[i + 1] : code.length;
        const instrs = [];

        for (let pc = start; pc < end; pc++) {
            const orig = code[pc];
            const copy = { ...orig };
            if (JUMP_OPCODES.has(copy.op)) {
                const targetBlockId = pcToBlockId.get(copy.b);
                if (targetBlockId === undefined) {
                    throw new Error(`CFG error: jump target pc=${copy.b} is not a block leader`);
                }
                copy.b = targetBlockId;
                copy._isSymJump = true;
            }
            instrs.push(copy);
        }

        const lastIns = instrs[instrs.length - 1];
        const hasFallthrough =
            i + 1 < sortedLeaders.length &&
            (!lastIns || !isUnconditionalTransfer(lastIns.op));

        blocks.push({
            id: i,
            isDecoy: false,
            instructions: instrs,
            fallthroughId: hasFallthrough ? i + 1 : null,
        });
    }

    if (blocks.length < 2 && !options.deadBlocks) {
        // Bersihkan flag internal
        for (const b of blocks) {
            for (const ins of b.instructions) delete ins._isSymJump;
        }
        return;
    }

    // 3. Injeksi Decoy / Dead Blocks (opsional)
    const decoyIds = [];
    const decoyCount = options.deadBlocks
        ? Math.max(1, Math.min(options.maxDeadBlocks || 4, Math.ceil(blocks.length * 0.4)))
        : 0;

    let nextBlockId = blocks.length;
    for (let i = 0; i < decoyCount; i++) {
        const fakeTarget = rng.int(0, blocks.length - 1);
        const decoy = buildDecoyBlock(proto, nextBlockId, fakeTarget, rng);
        decoyIds.push(nextBlockId);
        blocks.push(decoy);
        nextBlockId++;
    }

    // 4. Siapkan register scratch jika opaque predicates diaktifkan
    let scratchA = -1;
    let scratchB = -1;
    if (options.opaquePredicates && decoyIds.length > 0) {
        scratchA = proto.maxStackSize;
        scratchB = proto.maxStackSize + 1;
        proto.maxStackSize += 2;
    }

    // 5. Acak urutan seluruh blok dan tambahkan trampoline di PC 0 menuju entry block asli (id=0)
    rng.shuffle(blocks);
    stats.blocksShuffled += blocks.length;

    const entryTrampoline = {
        id: nextBlockId++,
        isDecoy: false,
        instructions: [
            { op: OpCode.JMP, a: 0, b: 0, c: 0, line: 0, _isSymJump: true },
        ],
        fallthroughId: null,
    };

    const orderedBlocks = [entryTrampoline, ...blocks];

    // 6. Perbaiki fallthrough yang terputus akibat pengacakan (dengan JMP / opaque predicate)
    for (let i = 0; i < orderedBlocks.length; i++) {
        const blk = orderedBlocks[i];
        if (blk.fallthroughId === null) continue;

        const nextBlk = orderedBlocks[i + 1];
        if (nextBlk && nextBlk.id === blk.fallthroughId) {
            // Kebetulan blok tujuan masih tepat di bawahnya -> fallthrough alami tetap valid
            continue;
        }

        const lastIns = blk.instructions[blk.instructions.length - 1];
        const canUseOpaque =
            options.opaquePredicates &&
            decoyIds.length > 0 &&
            scratchA >= 0 &&
            !isMultiRetProducer(lastIns) &&
            rng.chance(0.5);

        if (canUseOpaque) {
            // Identitas aljabar selalu benar: x * y == (x * y)
            const x = rng.int(3, 97);
            const y = rng.int(3, 97);
            const kX = findOrAddConstant(proto, ConstantType.Number, x);
            const kY = findOrAddConstant(proto, ConstantType.Number, y);
            const kProd = findOrAddConstant(proto, ConstantType.Number, x * y);
            const decoyTarget = rng.pick(decoyIds);

            blk.instructions.push(
                { op: OpCode.LOADK, a: scratchA, b: kX, c: 0, line: 0 },
                { op: OpCode.LOADK, a: scratchB, b: kY, c: 0, line: 0 },
                { op: OpCode.MUL, a: scratchA, b: scratchA, c: scratchB, line: 0 },
                { op: OpCode.LOADK, a: scratchB, b: kProd, c: 0, line: 0 },
                { op: OpCode.EQ, a: scratchA, b: scratchA, c: scratchB, line: 0 },
                { op: OpCode.JUMPIF, a: scratchA, b: blk.fallthroughId, c: 0, line: 0, _isSymJump: true },
                { op: OpCode.JMP, a: 0, b: decoyTarget, c: 0, line: 0, _isSymJump: true }
            );
        } else {
            blk.instructions.push({
                op: OpCode.JMP,
                a: 0,
                b: blk.fallthroughId,
                c: 0,
                line: 0,
                _isSymJump: true,
            });
        }
    }

    // 7. Hitung PC baru untuk tiap blok, lalu flatten kembali & patch semua jump simbolik
    const blockIdToPc = new Map();
    let cursor = 0;
    for (const blk of orderedBlocks) {
        blockIdToPc.set(blk.id, cursor);
        cursor += blk.instructions.length;
    }

    const newCode = [];
    for (const blk of orderedBlocks) {
        for (const ins of blk.instructions) {
            if (ins._isSymJump) {
                const resolvedPc = blockIdToPc.get(ins.b);
                if (resolvedPc === undefined) {
                    throw new Error(`CFG error: unresolved symbolic block id ${ins.b}`);
                }
                ins.b = resolvedPc;
                delete ins._isSymJump;
            }
            newCode.push(ins);
        }
    }

    proto.code = newCode;
}

/**
 * Menjalankan Control-Flow Obfuscation pada root Proto dan seluruh child proto.
 */
export function runControlFlowPass(rootProto, rng, options, stats) {
    obfuscateProtoCFG(rootProto, rng, options, stats);
}
