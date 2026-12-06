// src/luau/compiler/disassembler.js
// Disassembler human-readable untuk memeriksa bytecode Proto hasil Tahap 3.

import { OpCode, OpCodeName, JUMP_OPCODES } from './opcodes.js';

function formatConstant(c) {
    if (!c) return '<invalid>';
    if (c.type === 'string') return JSON.stringify(c.value);
    if (c.type === 'nil') return 'nil';
    return String(c.value);
}

/**
 * Mengubah Proto (dan semua child proto secara rekursif) menjadi teks disassembly.
 * @param {object} proto
 */
export function disassemble(proto) {
    const out = [];

    function dump(p) {
        out.push(
            `; proto #${p.id} "${p.name}" ` +
            `(params=${p.numParams}, vararg=${p.isVararg}, maxStack=${p.maxStackSize}, ` +
            `code=${p.code.length}, consts=${p.constants.length}, upvals=${p.upvalues.length})`
        );

        for (let pc = 0; pc < p.code.length; pc++) {
            const ins = p.code[pc];
            const name = (OpCodeName[ins.op] || `OP_${ins.op}`).padEnd(10, ' ');
            const pcStr = String(pc).padStart(4, '0');
            let comment = '';

            if (ins.op === OpCode.LOADK || ins.op === OpCode.GETGLOBAL || ins.op === OpCode.SETGLOBAL) {
                comment = ` ; K[${ins.b}] = ${formatConstant(p.constants[ins.b])}`;
            } else if (ins.op === OpCode.GETTABLEK || ins.op === OpCode.SELF) {
                comment = ` ; K[${ins.c}] = ${formatConstant(p.constants[ins.c])}`;
            } else if (ins.op === OpCode.SETTABLEK) {
                comment = ` ; K[${ins.b}] = ${formatConstant(p.constants[ins.b])}`;
            } else if (ins.op === OpCode.CLOSURE) {
                const sub = p.protos[ins.b];
                comment = ` ; proto #${sub ? sub.id : '?'} "${sub ? sub.name : '?'}"`;
            } else if (JUMP_OPCODES.has(ins.op)) {
                comment = ` ; -> pc ${String(ins.b).padStart(4, '0')}`;
            }

            out.push(`  ${pcStr}  ${name} ${ins.a}, ${ins.b}, ${ins.c}${comment}`);
        }

        if (p.upvalues.length > 0) {
            out.push('  .upvalues:');
            p.upvalues.forEach((u, idx) => {
                out.push(`    [${idx}] ${u.isLocal ? 'local' : 'upval'} #${u.index} (${u.name})`);
            });
        }

        out.push('');
        for (const sub of p.protos) {
            dump(sub);
        }
    }

    dump(proto);
    return out.join('\n');
}
