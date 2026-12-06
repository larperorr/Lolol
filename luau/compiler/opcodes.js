// src/luau/compiler/opcodes.js
// Tahap 3: Definisi Custom Register-Based VM Instruction Set (ISA) untuk Luau.

export const OpCode = Object.freeze({
    // Register, Constant, Upvalue, Global
    LOADNIL:   0,   // R[a] .. R[a + b] = nil
    LOADBOOL:  1,   // R[a] = (b ~= 0); if c ~= 0 then pc += 1
    LOADK:     2,   // R[a] = K[b]
    MOVE:      3,   // R[a] = R[b]
    GETGLOBAL: 4,   // R[a] = ENV[K[b]]
    SETGLOBAL: 5,   // ENV[K[b]] = R[a]
    GETUPVAL:  6,   // R[a] = Upvals[b]
    SETUPVAL:  7,   // Upvals[b] = R[a]
    CLOSE:     8,   // close all open upvalues at register >= a

    // Table
    NEWTABLE:  9,   // R[a] = {} (b = arrayHint, c = hashHint)
    GETTABLE:  10,  // R[a] = R[b][R[c]]
    GETTABLEK: 11,  // R[a] = R[b][K[c]]
    SETTABLE:  12,  // R[a][R[b]] = R[c]
    SETTABLEK: 13,  // R[a][K[b]] = R[c]
    SETLIST:   14,  // R[a][c + 1 .. c + b] = R[a + 1 .. a + b] (b == 0 -> sampai top)
    SELF:      15,  // R[a + 1] = R[b]; R[a] = R[b][K[c]]

    // Arithmetic & String
    ADD:       16,  // R[a] = R[b] + R[c]
    SUB:       17,  // R[a] = R[b] - R[c]
    MUL:       18,  // R[a] = R[b] * R[c]
    DIV:       19,  // R[a] = R[b] / R[c]
    IDIV:      20,  // R[a] = math.floor(R[b] / R[c])   (Luau //)
    MOD:       21,  // R[a] = R[b] % R[c]
    POW:       22,  // R[a] = R[b] ^ R[c]
    UNM:       23,  // R[a] = -R[b]
    NOT:       24,  // R[a] = not R[b]
    LEN:       25,  // R[a] = #R[b]
    CONCAT:    26,  // R[a] = R[b] .. R[b+1] .. ... .. R[c]
    TOSTRING:  27,  // R[a] = tostring(R[b])           (Luau interpolated string)

    // Comparisons (menyimpan boolean ke R[a])
    EQ:        28,  // R[a] = (R[b] == R[c])
    NEQ:       29,  // R[a] = (R[b] ~= R[c])
    LT:        30,  // R[a] = (R[b] < R[c])
    LE:        31,  // R[a] = (R[b] <= R[c])

    // Control Flow (target pc 0-based ada di operand b)
    JMP:       32,  // if a > 0 then close(a - 1) end; pc = b
    JUMPIF:    33,  // if R[a] then pc = b end
    JUMPIFNOT: 34,  // if not R[a] then pc = b end

    // Calls, Closures, Varargs, Return
    CALL:      35,  // R[a .. a+c-2] = R[a](R[a+1 .. a+b-1]) (b==0 / c==0 multiret)
    RETURN:    36,  // return R[a .. a+b-2] (b==1 -> 0 vals, b==0 -> sampai top)
    CLOSURE:   37,  // R[a] = closure(protos[b])
    VARARG:    38,  // R[a .. a+b-2] = ... (b==0 -> semua varargs, set top)

    // Loops
    FORPREP:   39,  // R[a] -= R[a+2]; pc = b
    FORLOOP:   40,  // R[a] += R[a+2]; if inBounds then R[a+3] = R[a]; pc = b end
    FORGPREP:  41,  // Luau generalized iteration setup; pc = b
    FORGLOOP:  42,  // R[a+3 .. a+2+c] = R[a](R[a+1], R[a+2]); if R[a+3] ~= nil then R[a+2]=R[a+3]; pc=b
});

export const OpCodeName = Object.freeze(
    Object.fromEntries(Object.entries(OpCode).map(([k, v]) => [v, k]))
);

// Instruksi yang memiliki target jump (0-based instruction index) di operand `b`.
export const JUMP_OPCODES = Object.freeze(new Set([
    OpCode.JMP,
    OpCode.JUMPIF,
    OpCode.JUMPIFNOT,
    OpCode.FORPREP,
    OpCode.FORLOOP,
    OpCode.FORGPREP,
    OpCode.FORGLOOP,
]));

export const ConstantType = Object.freeze({
    Nil: 'nil',
    Boolean: 'boolean',
    Number: 'number',
    String: 'string',
});

export class LuauCompileError extends Error {
    constructor(message, loc = null) {
        const prefix = loc && loc.start
            ? `LuauCompileError [${loc.start.line}:${loc.start.column}]`
            : 'LuauCompileError';
        super(`${prefix}: ${message}`);
        this.name = 'LuauCompileError';
        this.loc = loc;
    }
}
