// src/luau/vm/emitter.js
// Tahap 5 (Bagian 2): Polymorphic Luau VM Runtime Code Generator.
// Menghasilkan script Luau standalone yang men-dekripsi & mengeksekusi ProtectedBundle.

import { OpCode } from '../compiler/opcodes.js';
import { SeededRng } from '../obfuscator/prng.js';
import { serializeBundle } from './serializer.js';
import { minifyLuau } from '../minifier/index.js';

const RESERVED_LUAU = new Set([
    'and', 'break', 'do', 'else', 'elseif', 'end', 'false', 'for', 'function',
    'if', 'in', 'local', 'nil', 'not', 'or', 'repeat', 'return', 'then',
    'true', 'until', 'while',
]);

class NameGen {
    constructor(rng, minify) {
        this.rng = rng;
        this.minify = minify;
        this.used = new Set(RESERVED_LUAU);
        this.map = new Map();
    }

    get(logicalName) {
        if (!this.minify) return logicalName;
        if (this.map.has(logicalName)) return this.map.get(logicalName);

        const headChars = 'lIO_';
        const tailChars = 'lI1O0_';
        let name = '';
        while (!name || this.used.has(name)) {
            const len = this.rng.int(4, 7);
            name = headChars[this.rng.int(0, headChars.length - 1)];
            for (let i = 1; i < len; i++) {
                name += tailChars[this.rng.int(0, tailChars.length - 1)];
            }
        }
        this.used.add(name);
        this.map.set(logicalName, name);
        return name;
    }
}

function fmtBiasExpr(rawExpr, bias, mba = false, rng = null) {
    if (!mba || !rng) {
        if (bias === 0) return rawExpr;
        if (bias > 0) return `(${rawExpr}-${bias})`;
        return `(${rawExpr}+${-bias})`;
    }

    // Tier 2 MBA / Split-Constant Operand Decoding:
    // Mengganti (x - bias) menjadi ekspresi aljabar ekuivalen sehingga konstanta bias
    // asli tidak pernah muncul secara langsung di kode VM.
    const variant = rng.int(0, 4);
    if (variant === 0) {
        const p = rng.int(17, 409);
        const q = bias - p;
        return q >= 0 ? `((${rawExpr}-${p})-${q})` : `((${rawExpr}-${p})+${-q})`;
    }
    if (variant === 1) {
        const r = rng.int(23, 521);
        const s = bias + r;
        return s >= 0 ? `((${rawExpr}+${r})-${s})` : `((${rawExpr}+${r})+${-s})`;
    }
    if (variant === 2) {
        const k = rng.int(3, 19);
        const m = rng.int(7, 37);
        const rem = bias - k * m;
        return rem >= 0 ? `((${rawExpr}-${k}*${m})-${rem})` : `((${rawExpr}-${k}*${m})+${-rem})`;
    }
    if (variant === 3) {
        const p = rng.int(13, 307);
        const q = bias - p;
        const inner = q >= 0 ? `(((-${rawExpr})+${p})+${q})` : `(((-${rawExpr})+${p})-${-q})`;
        return `(-${inner})`;
    }
    const c1 = rng.int(31, 613);
    const c2 = c1 + bias;
    return c2 >= 0 ? `(${rawExpr}+(${c1}-${c2}))` : `(${rawExpr}+(${c1}+${-c2}))`;
}

function emitBxorHelper(bxorVar, mba, rng) {
    const variant = mba ? rng.int(0, 2) : 0;
    if (variant === 1) {
        // Varian 1: branchless arithmetic 1-bit loop
        return [
            `  local ${bxorVar}=(bit32 and bit32.bxor) or function(_x,_y)`,
            `    local _r,_p=0,1`,
            `    while _x>0 or _y>0 do`,
            `      local _ax,_ay=_x%2,_y%2`,
            `      _r=_r+((_ax+_ay)%2)*_p`,
            `      _x=(_x-_ax)/2 _y=(_y-_ay)/2 _p=_p*2`,
            `    end`,
            `    return _r`,
            `  end`,
        ];
    }
    if (variant === 2) {
        // Varian 2: 2-bit base-4 unrolled loop
        return [
            `  local ${bxorVar}=(bit32 and bit32.bxor) or function(_x,_y)`,
            `    local _r,_p=0,1`,
            `    while _x>0 or _y>0 do`,
            `      local _ax,_ay=_x%4,_y%4`,
            `      local _lo=(_ax%2+_ay%2)%2`,
            `      local _hi=(((_ax-_ax%2)/2+(_ay-_ay%2)/2)%2)*2`,
            `      _r=_r+(_lo+_hi)*_p`,
            `      _x=(_x-_ax)/4 _y=(_y-_ay)/4 _p=_p*4`,
            `    end`,
            `    return _r`,
            `  end`,
        ];
    }
    // Varian 0: classic 1-bit loop
    return [
        `  local ${bxorVar}=(bit32 and bit32.bxor) or function(_x,_y)`,
        `    local _r,_p=0,1`,
        `    while _x>0 or _y>0 do`,
        `      local _rx,_ry=_x%2,_y%2`,
        `      if _rx~=_ry then _r=_r+_p end`,
        `      _x=(_x-_rx)/2`,
        `      _y=(_y-_ry)/2`,
        `      _p=_p*2`,
        `    end`,
        `    return _r`,
        `  end`,
    ];
}

/**
 * Memecah string literal menjadi beberapa potongan acak yang di-shuffle
 * lalu direkonstruksi saat runtime memakai tabel order ber-bias.
 */
function emitSplitStringDecl(targetVar, str, rng, concatVar, ng, minChunk, maxChunk) {
    if (str.length < minChunk * 2) {
        return [`  local ${targetVar}="${str}"`];
    }

    const pieces = [];
    let offset = 0;
    while (offset < str.length) {
        const size = rng.int(minChunk, maxChunk);
        pieces.push(str.slice(offset, offset + size));
        offset += size;
    }

    // Acak urutan potongan sambil menyimpan peta urutan asli -> indeks acak (1-based)
    const indexed = pieces.map((text, origIdx) => ({ text, origIdx }));
    rng.shuffle(indexed);

    const bias = rng.int(17, 240);
    const order = new Array(pieces.length);
    for (let shuffledPos = 0; shuffledPos < indexed.length; shuffledPos++) {
        order[indexed[shuffledPos].origIdx] = (shuffledPos + 1) + bias;
    }

    const chunksVar = ng.get(`_sc_${targetVar}`);
    const orderVar = ng.get(`_so_${targetVar}`);
    const accVar = ng.get(`_sa_${targetVar}`);

    return [
        `  local ${chunksVar}={${indexed.map((x) => `"${x.text}"`).join(',')}}`,
        `  local ${orderVar}={${order.join(',')}}`,
        `  local ${accVar}={}`,
        `  for _i=1,#${orderVar} do ${accVar}[_i]=${chunksVar}[${orderVar}[_i]-${bias}] end`,
        `  local ${targetVar}=${concatVar}(${accVar})`,
    ];
}

function makeRegHelpers(v, registerCipher) {
    const { R, unpack, regSlice } = v;
    if (registerCipher && registerCipher.enabled) {
        const { step, offset } = registerCipher;
        return {
            rKey: (idxExpr) => `(${idxExpr})*${step}+${offset}`,
            rRef: (idxExpr) => `${R}[(${idxExpr})*${step}+${offset}]`,
            rSlice: (loExpr, hiExpr) => `${regSlice}(${R},${loExpr},${hiExpr})`,
        };
    }
    return {
        rKey: (idxExpr) => `${idxExpr}`,
        rRef: (idxExpr) => `${R}[${idxExpr}]`,
        rSlice: (loExpr, hiExpr) => `${unpack}(${R},${loExpr},${hiExpr})`,
    };
}

/**
 * Menghasilkan body Luau untuk satu opcode standar dengan variabel lokal a, b, c.
 * Mendukung lazy constant decryption (`lazyStrings`), handler mutation (`mutateHandlers`),
 * dan encrypted register indexing (`encryptRegisters`).
 */
function emitStandardOp(baseOp, v, emitOpts) {
    const {
        K, pc, top, env, upvals, protos,
        vargs, vcount, pack, floor, tonumber, tostring,
        typeFn, getmt, nextFn, closeUpvals, getOpenUpval, wrapProto, getConst,
        a, b, c,
    } = v;
    const { lazyStrings, mutateHandlers, registerCipher, rng } = emitOpts;
    const { rRef, rSlice } = makeRegHelpers(v, registerCipher);

    const kRef = (idxExpr) => lazyStrings ? `${getConst}(${K},${idxExpr})` : `${K}[${idxExpr}]`;
    const pick = (variants) => (mutateHandlers && variants.length > 1) ? rng.pick(variants) : variants[0];

    switch (baseOp) {
        case OpCode.LOADNIL:
            return `for _i=${a},${a}+${b} do ${rRef('_i')}=nil end`;

        case OpCode.LOADBOOL:
            return pick([
                `${rRef(a)}=(${b}~=0) if ${c}~=0 then ${pc}=${pc}+1 end`,
                `if ${b}~=0 then ${rRef(a)}=true else ${rRef(a)}=false end if ${c}~=0 then ${pc}=${pc}+1 end`,
            ]);

        case OpCode.LOADK:
            return pick([
                `${rRef(a)}=${kRef(`${b}+1`)}`,
                `local _kv=${kRef(`${b}+1`)} ${rRef(a)}=_kv`,
            ]);

        case OpCode.MOVE:
            return pick([
                `${rRef(a)}=${rRef(b)}`,
                `local _mv=${rRef(b)} ${rRef(a)}=_mv`,
            ]);

        case OpCode.GETGLOBAL:
            return `${rRef(a)}=${env}[${kRef(`${b}+1`)}]`;

        case OpCode.SETGLOBAL:
            return `${env}[${kRef(`${b}+1`)}]=${rRef(a)}`;

        case OpCode.GETUPVAL:
            return `local _u=${upvals}[${b}+1] if _u[1] then ${rRef(a)}=_u[1][_u[2]] else ${rRef(a)}=_u[3] end`;

        case OpCode.SETUPVAL:
            return `local _u=${upvals}[${b}+1] if _u[1] then _u[1][_u[2]]=${rRef(a)} else _u[3]=${rRef(a)} end`;

        case OpCode.CLOSE:
            return `${closeUpvals}(${a})`;

        case OpCode.NEWTABLE:
            return pick([
                `${rRef(a)}={}`,
                `local _nt={} ${rRef(a)}=_nt`,
            ]);

        case OpCode.GETTABLE:
            return `${rRef(a)}=${rRef(b)}[${rRef(c)}]`;

        case OpCode.GETTABLEK:
            return `${rRef(a)}=${rRef(b)}[${kRef(`${c}+1`)}]`;

        case OpCode.SETTABLE:
            return `${rRef(a)}[${rRef(b)}]=${rRef(c)}`;

        case OpCode.SETTABLEK:
            return `${rRef(a)}[${kRef(`${b}+1`)}]=${rRef(c)}`;

        case OpCode.SETLIST:
            return `local _n=(${b}==0) and (${top}-${a}) or ${b} local _t=${rRef(a)} for _i=1,_n do _t[${c}+_i]=${rRef(`${a}+_i`)} end`;

        case OpCode.SELF:
            return `local _o=${rRef(b)} ${rRef(`${a}+1`)}=_o ${rRef(a)}=_o[${kRef(`${c}+1`)}]`;

        case OpCode.ADD:
            return pick([
                `${rRef(a)}=${rRef(b)}+${rRef(c)}`,
                `local _x,${b === '_x' ? '_z' : '_y'}=${rRef(b)},${rRef(c)} ${rRef(a)}=_x+${b === '_x' ? '_z' : '_y'}`,
            ]);

        case OpCode.SUB:
            return pick([
                `${rRef(a)}=${rRef(b)}-${rRef(c)}`,
                `local _x,_y=${rRef(b)},${rRef(c)} ${rRef(a)}=_x-_y`,
            ]);

        case OpCode.MUL:
            return pick([
                `${rRef(a)}=${rRef(b)}*${rRef(c)}`,
                `local _x,_y=${rRef(b)},${rRef(c)} ${rRef(a)}=_x*_y`,
            ]);

        case OpCode.DIV:
            return `${rRef(a)}=${rRef(b)}/${rRef(c)}`;

        case OpCode.IDIV:
            return `${rRef(a)}=${floor}(${rRef(b)}/${rRef(c)})`;

        case OpCode.MOD:
            return `${rRef(a)}=${rRef(b)}%${rRef(c)}`;

        case OpCode.POW:
            return `${rRef(a)}=${rRef(b)}^${rRef(c)}`;

        case OpCode.UNM:
            return `${rRef(a)}=-${rRef(b)}`;

        case OpCode.NOT:
            return pick([
                `${rRef(a)}=not ${rRef(b)}`,
                `if ${rRef(b)} then ${rRef(a)}=false else ${rRef(a)}=true end`,
            ]);

        case OpCode.LEN:
            return `${rRef(a)}=#${rRef(b)}`;

        case OpCode.CONCAT:
            return `local _s=${rRef(b)} for _i=${b}+1,${c} do _s=_s..${rRef('_i')} end ${rRef(a)}=_s`;

        case OpCode.TOSTRING:
            return `${rRef(a)}=${tostring}(${rRef(b)})`;

        case OpCode.EQ:
            return pick([
                `${rRef(a)}=(${rRef(b)}==${rRef(c)})`,
                `if ${rRef(b)}==${rRef(c)} then ${rRef(a)}=true else ${rRef(a)}=false end`,
            ]);

        case OpCode.NEQ:
            return pick([
                `${rRef(a)}=(${rRef(b)}~=${rRef(c)})`,
                `if ${rRef(b)}==${rRef(c)} then ${rRef(a)}=false else ${rRef(a)}=true end`,
            ]);

        case OpCode.LT:
            return `${rRef(a)}=(${rRef(b)}<${rRef(c)})`;

        case OpCode.LE:
            return `${rRef(a)}=(${rRef(b)}<=${rRef(c)})`;

        case OpCode.JMP:
            return pick([
                `if ${a}>0 then ${closeUpvals}(${a}-1) end ${pc}=${b}+1`,
                `local _jt=${b}+1 if ${a}>0 then ${closeUpvals}(${a}-1) end ${pc}=_jt`,
            ]);

        case OpCode.JUMPIF:
            return pick([
                `if ${rRef(a)} then ${pc}=${b}+1 end`,
                `if not ${rRef(a)} then else ${pc}=${b}+1 end`,
            ]);

        case OpCode.JUMPIFNOT:
            return pick([
                `if not ${rRef(a)} then ${pc}=${b}+1 end`,
                `if ${rRef(a)} then else ${pc}=${b}+1 end`,
            ]);

        case OpCode.CALL:
            return [
                `local _fn=${rRef(a)}`,
                `local _ae=(${b}==0) and ${top} or (${a}+${b}-1)`,
                `local _nr,_rt`,
                `if _ae>=${a}+1 then _nr,_rt=${pack}(_fn(${rSlice(`${a}+1`, '_ae')})) else _nr,_rt=${pack}(_fn()) end`,
                `if ${c}==0 then for _i=1,_nr do ${rRef(`${a}+_i-1`)}=_rt[_i] end ${top}=${a}+_nr-1`,
                `elseif ${c}>1 then for _i=1,${c}-1 do ${rRef(`${a}+_i-1`)}=_rt[_i] end end`,
            ].join(' ');

        case OpCode.RETURN:
            return [
                `${closeUpvals}(0)`,
                `if ${b}==1 then return`,
                `elseif ${b}==0 then if ${top}>=${a} then return ${rSlice(a, top)} else return end`,
                `else return ${rSlice(a, `${a}+${b}-2`)} end`,
            ].join(' ');

        case OpCode.CLOSURE:
            return [
                `local _sp=${protos}[${b}+1]`,
                `local _su={}`,
                `local _ud=_sp[7]`,
                `for _i=1,#_ud do local _d=_ud[_i] if _d[1]==1 then _su[_i]=${getOpenUpval}(_d[2]) else _su[_i]=${upvals}[_d[2]+1] end end`,
                `${rRef(a)}=${wrapProto}(_sp,_su)`,
            ].join(' ');

        case OpCode.VARARG:
            return [
                `if ${b}==0 then for _i=1,${vcount} do ${rRef(`${a}+_i-1`)}=${vargs}[_i] end ${top}=${a}+${vcount}-1`,
                `else for _i=1,${b}-1 do ${rRef(`${a}+_i-1`)}=${vargs}[_i] end end`,
            ].join(' ');

        case OpCode.FORPREP:
            return `${rRef(a)}=${tonumber}(${rRef(a)})-${tonumber}(${rRef(`${a}+2`)}) ${pc}=${b}+1`;

        case OpCode.FORLOOP:
            return `local _st=${rRef(`${a}+2`)} local _ix=${rRef(a)}+_st ${rRef(a)}=_ix if (_st>=0 and _ix<=${rRef(`${a}+1`)}) or (_st<0 and _ix>=${rRef(`${a}+1`)}) then ${rRef(`${a}+3`)}=_ix ${pc}=${b}+1 end`;

        case OpCode.FORGPREP:
            return [
                `if ${typeFn}(${rRef(a)})=="table" then`,
                `local _mt=${getmt}(${rRef(a)})`,
                `if _mt and _mt.__iter then local _g,_s,_k=_mt.__iter(${rRef(a)}) ${rRef(a)}=_g ${rRef(`${a}+1`)}=_s ${rRef(`${a}+2`)}=_k`,
                `elseif not (_mt and _mt.__call) then ${rRef(`${a}+1`)}=${rRef(a)} ${rRef(a)}=${nextFn} ${rRef(`${a}+2`)}=nil end`,
                `end ${pc}=${b}+1`,
            ].join(' ');

        case OpCode.FORGLOOP:
            return [
                `local _nr,_rt=${pack}(${rRef(a)}(${rRef(`${a}+1`)},${rRef(`${a}+2`)}))`,
                `for _i=1,${c} do ${rRef(`${a}+2+_i`)}=_rt[_i] end`,
                `if ${rRef(`${a}+3`)}~=nil then ${rRef(`${a}+2`)}=${rRef(`${a}+3`)} ${pc}=${b}+1 end`,
            ].join(' ');

        default:
            throw new Error(`Emitter: unsupported OpCode ${baseOp}`);
    }
}

function emitDecoyHandler(variant, v, emitOpts) {
    const { K, pc, env, a, b, c, getConst, floor } = v;
    const { rRef } = makeRegHelpers(v, emitOpts.registerCipher);
    const kRef = (idxExpr) => emitOpts.lazyStrings ? `${getConst}(${K},${idxExpr})` : `${K}[${idxExpr}]`;
    switch (variant % 6) {
        case 0:
            return `${rRef(a)}=(${rRef(b)} or 0)+(${rRef(c)} or 0)`;
        case 1:
            return `if ${rRef(a)}==${kRef(`${b}+1`)} then ${pc}=${c}+1 end`;
        case 2:
            return `${rRef(a)}=${floor}(((${rRef(b)} or 0)+1)/((${rRef(c)} or 1)+1))`;
        case 3:
            return `local _dt=${rRef(b)} if _dt then ${rRef(a)}=_dt[${rRef(c)}] end`;
        case 4:
            return `${rRef(a)}=${env}[${kRef(`${c}+1`)}]`;
        default:
            return `${rRef(a)}=(${rRef(b)}~=${rRef(c)}) ${pc}=${pc}+0`;
    }
}

function emitLeafHandler(vop, desc, v, emitOpts, indent) {
    const { ins, a, b, c } = v;
    const bi = desc.biases;
    const mba = Boolean(emitOpts.mbaExpressions);
    const rng = emitOpts.rng;

    if (desc.kind === 'decoy') {
        const lines = [
            `${indent}local ${a},${b},${c}=${fmtBiasExpr(`${ins}[2]`, bi.a, mba, rng)},${fmtBiasExpr(`${ins}[3]`, bi.b, mba, rng)},${fmtBiasExpr(`${ins}[4]`, bi.c, mba, rng)}`,
            `${indent}${emitDecoyHandler(desc.variant, v, emitOpts)}`,
        ];
        return lines.join('\n');
    }

    if (desc.kind === 'super') {
        const lines = [
            `${indent}local ${a},${b},${c}=${fmtBiasExpr(`${ins}[2]`, bi.a, mba, rng)},${fmtBiasExpr(`${ins}[3]`, bi.b, mba, rng)},${fmtBiasExpr(`${ins}[4]`, bi.c, mba, rng)}`,
            `${indent}do ${emitStandardOp(desc.steps[0], v, emitOpts)} end`,
            `${indent}${a},${b},${c}=${fmtBiasExpr(`${ins}[5]`, bi.d, mba, rng)},${fmtBiasExpr(`${ins}[6]`, bi.e, mba, rng)},${fmtBiasExpr(`${ins}[7]`, bi.f, mba, rng)}`,
            `${indent}do ${emitStandardOp(desc.steps[1], v, emitOpts)} end`,
        ];
        return lines.join('\n');
    }

    const lines = [
        `${indent}local ${a},${b},${c}=${fmtBiasExpr(`${ins}[2]`, bi.a, mba, rng)},${fmtBiasExpr(`${ins}[3]`, bi.b, mba, rng)},${fmtBiasExpr(`${ins}[4]`, bi.c, mba, rng)}`,
        `${indent}${emitStandardOp(desc.baseOp, v, emitOpts)}`,
    ];
    return lines.join('\n');
}

/**
 * Membangun binary-search dispatch tree O(log N) untuk semua virtual opcode aktif.
 */
function emitDispatchTree(vops, reverseOpcodeMap, v, emitOpts, depth = 0) {
    const indent = '  '.repeat(depth);
    if (vops.length === 1) {
        const vop = vops[0];
        return emitLeafHandler(vop, reverseOpcodeMap.get(vop), v, emitOpts, indent);
    }

    const midIdx = Math.floor(vops.length / 2);
    const pivot = vops[midIdx - 1];
    const left = vops.slice(0, midIdx);
    const right = vops.slice(midIdx);

    return [
        `${indent}if ${v.op}<=${pivot} then`,
        emitDispatchTree(left, reverseOpcodeMap, v, emitOpts, depth + 1),
        `${indent}else`,
        emitDispatchTree(right, reverseOpcodeMap, v, emitOpts, depth + 1),
        `${indent}end`,
    ].join('\n');
}

function emitAntiHookGuard(antiHook, v) {
    if (!antiHook || !antiHook.enabled) return [];
    const {
        pcallFn, xpcallFn, dbgVar, findFn, errorFn, typeFn,
        byte, char, concat, select, tostring, tonumber, env,
    } = v;
    const { probeA, probeB, errToken } = antiHook;

    return [
        `  local ${findFn}=string.find`,
        `  do`,
        `    if ${typeFn}(${pcallFn})~="function" or ${env}.pcall~=${pcallFn} or ${env}.error~=${errorFn} then ${errorFn}("VM",0) end`,
        `    local _o1,_v1,_v2=${pcallFn}(function() return ${probeA},${probeB} end)`,
        `    if not _o1 or _v1~=${probeA} or _v2~=${probeB} then ${errorFn}("VM",0) end`,
        `    local _o2,_em=${pcallFn}(${errorFn},"${errToken}",0)`,
        `    if _o2 or ${typeFn}(_em)~="string" or not ${findFn}(_em,"${errToken}",1,true) then ${errorFn}("VM",0) end`,
        `    if ${xpcallFn} then`,
        `      if ${env}.xpcall~=${xpcallFn} then ${errorFn}("VM",0) end`,
        `      local _hc=false`,
        `      local _o3,_r3=${xpcallFn}(function() ${errorFn}("${errToken}",0) end,function(_e) _hc=true return _e end)`,
        `      if _o3 or not _hc or ${typeFn}(_r3)~="string" or not ${findFn}(_r3,"${errToken}",1,true) then ${errorFn}("VM",0) end`,
        `    end`,
        `    if ${dbgVar} then`,
        `      if ${dbgVar}.gethook then`,
        `        local _hk=${dbgVar}.gethook()`,
        `        if _hk~=nil then ${errorFn}("VM",0) end`,
        `      end`,
        `      local _prb=function() end`,
        `      local _cl={${pcallFn},${errorFn},${byte},${char},${concat},${select},${typeFn},${tostring},${tonumber},${findFn}}`,
        `      if ${xpcallFn} then _cl[#_cl+1]=${xpcallFn} end`,
        `      if ${dbgVar}.info then`,
        `        local _po,_ps=${pcallFn}(${dbgVar}.info,_prb,"s")`,
        `        if not _po or _ps=="[C]" then ${errorFn}("VM",0) end`,
        `        local _do,_ds=${pcallFn}(${dbgVar}.info,${dbgVar}.info,"s")`,
        `        if not _do or _ds~="[C]" then ${errorFn}("VM",0) end`,
        `        for _i=1,#_cl do local _ko,_ks=${pcallFn}(${dbgVar}.info,_cl[_i],"s") if not _ko or _ks~="[C]" then ${errorFn}("VM",0) end end`,
        `      elseif ${dbgVar}.getinfo then`,
        `        local _po,_pi=${pcallFn}(${dbgVar}.getinfo,_prb,"S")`,
        `        if not _po or not _pi or _pi.what~="Lua" then ${errorFn}("VM",0) end`,
        `        local _do,_di=${pcallFn}(${dbgVar}.getinfo,${dbgVar}.getinfo,"S")`,
        `        if not _do or not _di or (_di.what~="C" and _di.what~="J") then ${errorFn}("VM",0) end`,
        `        if ${dbgVar}.gethook then local _ho,_hi=${pcallFn}(${dbgVar}.getinfo,${dbgVar}.gethook,"S") if not _ho or not _hi or (_hi.what~="C" and _hi.what~="J") then ${errorFn}("VM",0) end end`,
        `        for _i=1,#_cl do local _ko,_ki=${pcallFn}(${dbgVar}.getinfo,_cl[_i],"S") if not _ko or not _ki or (_ki.what~="C" and _ki.what~="J") then ${errorFn}("VM",0) end end`,
        `      end`,
        `    end`,
        `  end`,
    ];
}

/**
 * Tier 2 Anti-Environment Tamper Guard:
 * Memastikan tabel library bawaan (string, table, math) tidak diganti proxy/metatable
 * dan fungsi fundamental (rawget, math.floor, getmetatable, next) asli native.
 */
function emitAntiEnvGuard(enabled, v) {
    if (!enabled) return [];
    const {
        errorFn, typeFn, getmt, floor, byte, char, concat, nextFn, rawgetFn, pcallFn, dbgVar, env,
    } = v;

    return [
        `  do`,
        `    if ${typeFn}(${rawgetFn})~="function" or ${typeFn}(string)~="table" or ${typeFn}(table)~="table" or ${typeFn}(math)~="table" then ${errorFn}("VM",0) end`,
        `    if ${getmt}(string)~=nil or ${getmt}(table)~=nil or ${getmt}(math)~=nil then ${errorFn}("VM",0) end`,
        `    if ${env}.string~=string or ${env}.table~=table or ${env}.math~=math then ${errorFn}("VM",0) end`,
        `    if ${rawgetFn}(string,"char")~=${char} or ${rawgetFn}(string,"byte")~=${byte} or ${rawgetFn}(table,"concat")~=${concat} or ${rawgetFn}(math,"floor")~=${floor} then ${errorFn}("VM",0) end`,
        `    if ${dbgVar} then`,
        `      local _nl={${rawgetFn},${floor},${getmt},${nextFn}}`,
        `      if ${dbgVar}.info then`,
        `        for _i=1,#_nl do local _ok,_src=${pcallFn}(${dbgVar}.info,_nl[_i],"s") if not _ok or _src~="[C]" then ${errorFn}("VM",0) end end`,
        `      elseif ${dbgVar}.getinfo then`,
        `        for _i=1,#_nl do local _ok,_inf=${pcallFn}(${dbgVar}.getinfo,_nl[_i],"S") if not _ok or not _inf or (_inf.what~="C" and _inf.what~="J") then ${errorFn}("VM",0) end end`,
        `      end`,
        `    end`,
        `  end`,
    ];
}

/**
 * Tier 2/3 Encrypted Dispatch State Machine (Control-Flow Flattening untuk VM loop):
 * Mengubah fetch-decode-execute loop menjadi state machine ber-transisi XOR acak.
 * Pada mode `hardenedFsm` (Tier 3), ditambahkan prologue S_BOOT dengan opaque invariant
 * serta 2 decoy trap state + periodic runtime integrity heartbeat.
 */
function emitFsmDispatchLoop(v, opDecodeExpr, dispatchTree, rng, fsmOpts = {}) {
    const { hardenedFsm = false, heartbeatCode = '' } = fsmOpts;
    const used = new Set();
    const pickState = () => {
        let s;
        do {
            s = rng.int(128, 3999);
        } while (used.has(s));
        used.add(s);
        return s;
    };

    const S_FETCH = pickState();
    const S_DECODE = pickState();
    const S_EXEC = pickState();
    const S_EXIT = pickState();
    const S_DECOY1 = pickState();

    const D_F2D = S_FETCH ^ S_DECODE;
    const D_F2X = S_FETCH ^ S_EXIT;
    const D_D2E = S_DECODE ^ S_EXEC;
    const D_E2F = S_EXEC ^ S_FETCH;
    const D_DCY1 = S_DECOY1 ^ S_FETCH;

    const decodeBody = heartbeatCode
        ? `${heartbeatCode} ${v.op}=${opDecodeExpr} ${v.fsm}=${v.bxor}(${v.fsm},${D_D2E})`
        : `${v.op}=${opDecodeExpr} ${v.fsm}=${v.bxor}(${v.fsm},${D_D2E})`;

    const branches = [
        {
            id: S_FETCH,
            body: `if ${v.pc}<=_clen then _cpc=${v.pc} ${v.ins}=_cd[_cpc] ${v.pc}=_cpc+1 ${v.fsm}=${v.bxor}(${v.fsm},${D_F2D}) else ${v.fsm}=${v.bxor}(${v.fsm},${D_F2X}) end`,
        },
        {
            id: S_DECODE,
            body: decodeBody,
        },
        {
            id: S_EXEC,
            body: `${v.fsm}=${v.bxor}(${v.fsm},${D_E2F})\n${dispatchTree}`,
        },
        {
            id: S_DECOY1,
            body: `${v.pc}=${v.pc}+1 ${v.top}=${v.top}+0 ${v.fsm}=${v.bxor}(${v.fsm},${D_DCY1})`,
        },
    ];

    let entryState = S_FETCH;
    if (hardenedFsm) {
        const S_BOOT = pickState();
        const S_DECOY2 = pickState();
        entryState = S_BOOT;

        const opP = rng.int(13, 97);
        const opQ = rng.int(11, 89);
        const opR = rng.int(5, 73);
        const opM = rng.int(17, 61);
        const opExp = (opP * opQ + opR) % opM;

        branches.push({
            id: S_BOOT,
            body: `if (${opP}*${opQ}+${opR})%${opM}==${opExp} then ${v.fsm}=${v.bxor}(${v.fsm},${S_BOOT ^ S_FETCH}) else ${v.fsm}=${v.bxor}(${v.fsm},${S_BOOT ^ S_DECOY1}) end`,
        });
        branches.push({
            id: S_DECOY2,
            body: `local _dt=${v.pc}+2 ${v.top}=${v.top}+(_dt-_dt) ${v.fsm}=${v.bxor}(${v.fsm},${S_DECOY2 ^ S_DECOY1})`,
        });
    }

    rng.shuffle(branches);

    const out = [
        `      local ${v.fsm}=${entryState}`,
        `      local _cpc,${v.ins},${v.op}`,
        `      while ${v.fsm}~=${S_EXIT} do`,
    ];
    for (let i = 0; i < branches.length; i++) {
        const kw = i === 0 ? 'if' : 'elseif';
        out.push(`        ${kw} ${v.fsm}==${branches[i].id} then`);
        out.push(`          ${branches[i].body}`);
    }
    out.push(`        else`);
    out.push(`          break`);
    out.push(`        end`);
    out.push(`      end`);
    return out;
}

/**
 * Meng-generate script Luau standalone lengkap dengan embedded VM dari ProtectedBundle.
 * @param {object} bundle - Hasil dari `protect(...)` (Tahap 4)
 * @param {object} [options]
 * @param {boolean} [options.minify=true] - Acak nama variabel internal & padatkan output
 * @param {string} [options.watermark] - Komentar header opsional
 */
export function emitLuauVM(bundle, options = {}) {
    const minify = options.minify !== undefined ? options.minify : true;
    const watermark = options.watermark !== undefined
        ? options.watermark
        : '-- Protected by Larpfuscator Luau VM';

    const rng = new SeededRng((bundle.seed ^ 0x517cc1b7) >>> 0);
    const ng = new NameGen(rng, minify);
    // Guard Tier 6/7: mode cipher hash membutuhkan masterKey — cek sebelum
    // serialisasi agar errornya jelas (bukan TypeError dari dalam cipher).
    const _cc = bundle.profile && bundle.profile.constantCipher;
    if (_cc && (_cc.mode === 'azt3' || _cc.mode === 'rc4hmac' || _cc.authTag) && !_cc.masterKey) {
        throw new Error('Mode cipher string Tier 6/7 membutuhkan constantCipher.masterKey — bangun bundle lewat protect() (stringCipherMode/stringCipher3Pass/stringAuthTag).');
    }
    const serialized = serializeBundle(bundle);
    const { profile } = bundle;
    const {
        constantCipher,
        opcodeCipher,
        registerCipher,
        layer2Cipher,
        antiTamper,
        antiHook,
        activeVirtualOps,
        reverseOpcodeMap,
        upvalueCipher,
        protoBind,
        canary,
        timing,
    } = profile;

    // Daftar simbol variabel internal VM
    const v = {
        bxor: ng.get('_bxor'),
        unpack: ng.get('_unpack'),
        select: ng.get('_select'),
        pack: ng.get('_pack'),
        floor: ng.get('_floor'),
        byte: ng.get('_byte'),
        char: ng.get('_char'),
        concat: ng.get('_concat'),
        typeFn: ng.get('_type'),
        getmt: ng.get('_getmt'),
        nextFn: ng.get('_next'),
        tostring: ng.get('_tostring'),
        tonumber: ng.get('_tonumber'),
        errorFn: ng.get('_error'),
        rawgetFn: ng.get('_rawget'),
        pcallFn: ng.get('_pcall'),
        xpcallFn: ng.get('_xpcall'),
        dbgVar: ng.get('_dbg'),
        findFn: ng.get('_find'),
        env: ng.get('_env'),
        encTag: ng.get('_etag'),
        getConst: ng.get('_gk'),
        anchorTop: ng.get('_lb1'),
        anchorBot: ng.get('_lb2'),
        fsm: ng.get('_fsm'),
        hb: ng.get('_hb'),
        regSlice: ng.get('_rsl'),
        stage0: ng.get('_st0'),
        runK2: ng.get('_rk2'),
        runKeySeed: ng.get('_rks'),
        payload: ng.get('_payload'),
        alphabet: ng.get('_alpha'),
        key: ng.get('_key'),
        numMask: ng.get('_nmask'),
        superTbl: ng.get('_supers'),
        bytes: ng.get('_bytes'),
        outLen: ng.get('_len'),
        pos: ng.get('_pos'),
        readByte: ng.get('_rb'),
        readVarint: ng.get('_rv'),
        readSigned: ng.get('_rs'),
        readDouble: ng.get('_rd'),
        readProto: ng.get('_rp'),
        wrapProto: ng.get('_wrap'),
        rootProto: ng.get('_root'),
        R: ng.get('_R'),
        K: ng.get('_K'),
        pc: ng.get('_pc'),
        top: ng.get('_top'),
        ins: ng.get('_ins'),
        op: ng.get('_op'),
        upvals: ng.get('_upv'),
        openUpvals: ng.get('_ouv'),
        protos: ng.get('_sub'),
        vargs: ng.get('_va'),
        vcount: ng.get('_vn'),
        closeUpvals: ng.get('_cl'),
        getOpenUpval: ng.get('_gu'),
        a: ng.get('_a'),
        b: ng.get('_b'),
        c: ng.get('_c'),
        clock: ng.get('_clk'),
        tbase: ng.get('_tb'),
        tcyc: ng.get('_tcy'),
        tcnt: ng.get('_tcn'),
    };

    // Tabel lookup virtual opcode super-operator agar deserializer tahu mana yang punya 6 operand
    const superEntries = [];
    for (const vop of activeVirtualOps) {
        if (reverseOpcodeMap.get(vop).kind === 'super') {
            superEntries.push(`[${vop}]=1`);
        }
    }

    // Tier 6/7: mode cipher string dari cipher konstanta hasil pipeline
    // ('azt3' | 'rc4hmac' | undefined=rolling), double-layer, dan tag HMAC.
    const stringCipherMode = (constantCipher && constantCipher.mode) || 'rolling';
    const stringCipher3 = stringCipherMode === 'azt3';
    const stringCipherRc4 = stringCipherMode === 'rc4hmac';
    const stringAuth = Boolean(constantCipher && constantCipher.authTag);
    const doubleString = Boolean(constantCipher && constantCipher.doubleLayer) && (stringCipher3 || stringCipherRc4);
    const tier7Active = stringCipherRc4 || stringAuth || doubleString;
    const hashHelpersOn = stringCipher3 || stringCipherRc4 || stringAuth;
    if (hashHelpersOn && !(constantCipher && constantCipher.masterKey)) {
        throw new Error('Mode cipher string Tier 6/7 membutuhkan constantCipher.masterKey — bangun bundle lewat protect() (stringCipherMode/stringCipher3Pass/stringAuthTag).');
    }
    const encryptStrings = Boolean(bundle.options.encryptStrings) || stringCipher3 || stringCipherRc4 || stringAuth;
    const lazyStrings = encryptStrings && Boolean(bundle.options.lazyStrings);
    const dynamicOpcodes = Boolean(opcodeCipher && opcodeCipher.enabled);
    const mutateHandlers = Boolean(bundle.options.mutateHandlers);
    const antiBeautify = Boolean(bundle.options.antiBeautify) && minify;

    // Tier 2 options
    const flattenDispatch = Boolean(bundle.options.flattenDispatch);
    const bindIntegrityKey = antiTamper.enabled && Boolean(bundle.options.bindIntegrityKey);
    const mbaExpressions = Boolean(bundle.options.mbaExpressions);
    const antiEnvTamper = Boolean(bundle.options.antiEnvTamper);
    const wipePayload = Boolean(bundle.options.wipePayload);

    // Tier 3 options
    const encryptRegisters = Boolean(registerCipher && registerCipher.enabled);
    const multiLayerStub = Boolean(layer2Cipher && layer2Cipher.enabled);
    const runtimeIntegrity = Boolean(bundle.options.runtimeIntegrity);
    const hardenedFsm = flattenDispatch && Boolean(bundle.options.hardenedFsm);

    // Tier 4 options
    const encryptUpvals = Boolean(upvalueCipher && upvalueCipher.enabled);
    const stackCanaries = Boolean(canary && canary.enabled);
    const antiTiming = Boolean(timing && timing.enabled);

    const emitOpts = {
        lazyStrings,
        mutateHandlers,
        mbaExpressions,
        registerCipher,
        rng,
    };

    const { rKey, rRef } = makeRegHelpers(v, registerCipher);

    // Tier 3: Helper untuk mengambil rentang register terenkripsi (CALL args & RETURN)
    const regSliceHelperLines = encryptRegisters
        ? [
            `  local function ${v.regSlice}(_rt,_lo,_hi)`,
            `    local _so,_sn={},0`,
            `    for _si=_lo,_hi do _sn=_sn+1 _so[_sn]=_rt[_si*${registerCipher.step}+${registerCipher.offset}] end`,
            `    return ${v.unpack}(_so,1,_sn)`,
            `  end`,
        ]
        : [];

    // Tier 3: Mid-Execution Runtime Integrity Heartbeat
    // Tier 4: heartbeat diperluas dengan kanari register-file & pemeriksaan timing.
    const hbStride = rng.int(17, 31);
    const poisonStmt = bindIntegrityKey ? `${v.runK2}=${v.bxor}(${v.runK2},165) ` : '';

    const riHeartbeat = runtimeIntegrity
        ? `if ${v.dbgVar} and ${v.dbgVar}.gethook and ${v.dbgVar}.gethook()~=nil then ${poisonStmt}${v.errorFn}("VM",0) end if ${v.env}.pcall~=${v.pcallFn} or ${v.rawgetFn}(string,"char")~=${v.char} then ${poisonStmt}${v.errorFn}("VM",0) end`
        : '';

    // Tier 4 Stack Canaries: verifikasi kanari di slot register negatif (di luar
    // jangkauan compiler) — mendeteksi memory-poke / bulk-dump pada register file.
    const canaryTokens = stackCanaries ? canary.tokens : [0, 0, 0];
    const canaryHeartbeat = stackCanaries
        ? `if ${rRef('-1')}~=${canaryTokens[0]} or ${rRef('-2')}~=${canaryTokens[1]} or ${rRef('-3')}~=${canaryTokens[2]} then ${poisonStmt}${v.errorFn}("VM",0) end`
        : '';
    const canaryPlantLines = stackCanaries
        ? [`      ${rRef('-1')}=${canaryTokens[0]} ${rRef('-2')}=${canaryTokens[1]} ${rRef('-3')}=${canaryTokens[2]}`]
        : [];

    // Tier 4 Anti-Timing: loop kalibrasi di-load time vs loop mini periodik di
    // heartbeat — mendeteksi single-step debugger / hook berat (> slowFactor x).
    const timingThreshold = antiTiming
        ? ((timing.slowFactor * timing.mini) / timing.calib).toFixed(4)
        : '0';
    const timingHeartbeat = antiTiming
        ? `if ${v.clock} and ${v.tbase}>0 then ${v.tcyc}=${v.tcyc}+1 if ${v.tcyc}>=8 then ${v.tcyc}=0 local _t1=${v.clock}() local _ty=0 for _tj=1,${timing.mini} do _ty=_ty+1 end if ${v.clock}()-_t1>${v.tbase}*${timingThreshold} then ${v.tcnt}=${v.tcnt}+1 if ${v.tcnt}>=2 then ${poisonStmt}${v.errorFn}("VM",0) end else ${v.tcnt}=0 end end end`
        : '';

    const hbParts = [riHeartbeat, canaryHeartbeat, timingHeartbeat].filter(Boolean).join(' ');
    const heartbeatCode = hbParts
        ? `${v.hb}=${v.hb}+1 if ${v.hb}>=${hbStride} then ${v.hb}=0 ${hbParts} end`
        : '';
    const hbDeclLines = hbParts ? [`  local ${v.hb}=0`] : [];

    const timingDeclLines = antiTiming
        ? [
            `  local ${v.clock}=os and os.clock`,
            `  local ${v.tbase}=0`,
            `  local ${v.tcyc}=0`,
            `  local ${v.tcnt}=0`,
            `  if ${v.clock} then local _t0=${v.clock}() local _tx=0 for _ti=1,${timing.calib} do _tx=_tx+1 end ${v.tbase}=${v.clock}()-_t0 end`,
        ]
        : [];

    // Tier 3: Layer 2 Payload Envelope Decryption (dijalankan sebelum Layer 1 stream cipher)
    const layer2DecodeLines = multiLayerStub
        ? [
            `  for _i=1,${v.outLen} do`,
            `    local _t=${v.bxor}(${v.bytes}[_i],${layer2Cipher.xorSalt})`,
            `    ${v.bytes}[_i]=(_t+256-(((_i-1)*${layer2Cipher.mul}+${layer2Cipher.add})%256))%256`,
            `  end`,
            `  local _bs=${layer2Cipher.blockSize}`,
            `  for _bi=1,${v.outLen}-_bs+1,_bs do`,
            `    local _l,_r=_bi,_bi+_bs-1`,
            `    while _l<_r do`,
            `      ${v.bytes}[_l],${v.bytes}[_r]=${v.bytes}[_r],${v.bytes}[_l]`,
            `      _l=_l+1 _r=_r-1`,
            `    end`,
            `  end`,
        ]
        : [];

    // Tier 3: Stage 0 Shuffled Builtin Table Bootstrapper (100% tanpa loadstring!)
    const builtinSpecs = [
        [v.floor, 'math.floor'],
        ['_toint', 'math.tointeger'],
        [v.byte, 'string.byte'],
        [v.char, 'string.char'],
        [v.concat, 'table.concat'],
        [v.unpack, 'table.unpack or unpack'],
        [v.select, 'select'],
        [v.typeFn, 'type'],
        [v.getmt, 'getmetatable'],
        [v.nextFn, 'next'],
        [v.tostring, 'tostring'],
        [v.tonumber, 'tonumber'],
        [v.errorFn, 'error'],
        [v.rawgetFn, 'rawget'],
        [v.pcallFn, 'pcall'],
        [v.xpcallFn, 'xpcall'],
        [v.dbgVar, 'debug'],
    ];

    let outerHeadLine;
    let outerTailLine;
    let builtinBindLines;

    if (multiLayerStub) {
        const usedKeys = new Set();
        const keyed = builtinSpecs.map(([localName, expr]) => {
            let k;
            do {
                k = rng.int(101, 4999);
            } while (usedKeys.has(k));
            usedKeys.add(k);
            return { localName, expr, k };
        });
        const tableOrder = rng.shuffle(keyed.slice());
        const tableLiteral = `{${tableOrder.map((e) => `[${e.k}]=${e.expr}`).join(',')}}`;
        outerHeadLine = `return (function(${v.stage0},...)`;
        outerTailLine = `end)(${tableLiteral},...)`;
        builtinBindLines = keyed.map((e) => `  local ${e.localName}=${v.stage0}[${e.k}]`);
    } else {
        outerHeadLine = `return (function(...)`;
        outerTailLine = `end)(...)`;
        builtinBindLines = builtinSpecs.map(([localName, expr]) => `  local ${localName}=${expr}`);
    }

    // Tier 2 Silent Checksum Key-Binding:
    // Masking k2 & keySeed dengan checksum bytecode sehingga meskipun check eksplisit
    // dihapus oleh attacker, modifikasi 1 byte saja diam-diam merusak seluruh dekripsi!
    const k2Expr = bindIntegrityKey ? v.runK2 : String(opcodeCipher ? opcodeCipher.k2 : 0);
    const keySeedExpr = bindIntegrityKey ? v.runKeySeed : String(constantCipher.keySeed);
    const k2Masked = ((opcodeCipher ? opcodeCipher.k2 : 0) ^ (serialized.checksum & 0xff)) & 0xff;
    const seedMasked = (constantCipher.keySeed ^ ((serialized.checksum >>> 8) & 0xff)) & 0xff;

    // Tier 6: Dekriptor string 3-pass pure Luau (SHA-256/HMAC/RC4/stream 258B).
    // Harus identik dengan hashSuite.js: msg2=[idxLo,idxHi,xLo,xHi],
    // pass3 -> XOR stream -> RC4-drop32(HMAC(masterKey,msg2)) -> rolling XOR.
    const s3KList = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ].join(',');
    const stringCipher3HelperLines = hashHelpersOn
        ? [
            `  local _s3mk={${constantCipher.masterKey.join(',')}}`,
            `  local _s3band=(bit32 and bit32.band) or function(_x,_y) local _r,_p=0,1 while _x>0 and _y>0 do local _ax,_ay=_x%2,_y%2 if _ax==1 and _ay==1 then _r=_r+_p end _x=(_x-_ax)/2 _y=(_y-_ay)/2 _p=_p*2 end return _r end`,
            `  local function _s3ror(_x,_n) local _p=2^_n return (${v.floor}(_x/_p)+(_x%_p)*(4294967296/_p))%4294967296 end`,
            `  local _s3K={${s3KList}}`,
            `  local function _s3sha(_dt)`,
            `    local _n=#_dt local _pl=${v.floor}((_n+72)/64)*64 local _pd={}`,
            `    for _i=1,_pl do _pd[_i]=0 end`,
            `    for _i=1,_n do _pd[_i]=_dt[_i] end`,
            `    _pd[_n+1]=128`,
            `    local _bl=_n*8 local _hi=${v.floor}(_bl/4294967296) local _lo=_bl%4294967296`,
            `    _pd[_pl-7]=${v.floor}(_hi/16777216)%256 _pd[_pl-6]=${v.floor}(_hi/65536)%256 _pd[_pl-5]=${v.floor}(_hi/256)%256 _pd[_pl-4]=_hi%256`,
            `    _pd[_pl-3]=${v.floor}(_lo/16777216)%256 _pd[_pl-2]=${v.floor}(_lo/65536)%256 _pd[_pl-1]=${v.floor}(_lo/256)%256 _pd[_pl]=_lo%256`,
            `    local _H={1779033703,3144134277,1013904242,2773480762,1359893119,2600822924,528734635,1541459225}`,
            `    local _W={}`,
            `    for _of=1,_pl,64 do`,
            `      for _t=1,16 do local _p=_of+(_t-1)*4 _W[_t]=_pd[_p]*16777216+_pd[_p+1]*65536+_pd[_p+2]*256+_pd[_p+3] end`,
            `      for _t=17,64 do local _x15=_W[_t-15] local _s0=${v.bxor}(${v.bxor}(_s3ror(_x15,7),_s3ror(_x15,18)),${v.floor}(_x15/8)) local _x2=_W[_t-2] local _s1=${v.bxor}(${v.bxor}(_s3ror(_x2,17),_s3ror(_x2,19)),${v.floor}(_x2/1024)) _W[_t]=(_W[_t-16]+_s0+_W[_t-7]+_s1)%4294967296 end`,
            `      local _a,_b,_c,_d,_e,_f,_g,_h=_H[1],_H[2],_H[3],_H[4],_H[5],_H[6],_H[7],_H[8]`,
            `      for _t=1,64 do`,
            `        local _S1=${v.bxor}(${v.bxor}(_s3ror(_e,6),_s3ror(_e,11)),_s3ror(_e,25))`,
            `        local _ch=${v.bxor}(_s3band(_e,_f),_s3band(4294967295-_e,_g))`,
            `        local _t1=(_h+_S1+_ch+_s3K[_t]+_W[_t])%4294967296`,
            `        local _S0=${v.bxor}(${v.bxor}(_s3ror(_a,2),_s3ror(_a,13)),_s3ror(_a,22))`,
            `        local _mj=${v.bxor}(${v.bxor}(_s3band(_a,_b),_s3band(_a,_c)),_s3band(_b,_c))`,
            `        local _t2=(_S0+_mj)%4294967296`,
            `        _h=_g _g=_f _f=_e _e=(_d+_t1)%4294967296 _d=_c _c=_b _b=_a _a=(_t1+_t2)%4294967296`,
            `      end`,
            `      _H[1]=(_H[1]+_a)%4294967296 _H[2]=(_H[2]+_b)%4294967296 _H[3]=(_H[3]+_c)%4294967296 _H[4]=(_H[4]+_d)%4294967296`,
            `      _H[5]=(_H[5]+_e)%4294967296 _H[6]=(_H[6]+_f)%4294967296 _H[7]=(_H[7]+_g)%4294967296 _H[8]=(_H[8]+_h)%4294967296`,
            `    end`,
            `    local _o={}`,
            `    for _i=1,8 do local _w=_H[_i] local _p=(_i-1)*4 _o[_p+1]=${v.floor}(_w/16777216)%256 _o[_p+2]=${v.floor}(_w/65536)%256 _o[_p+3]=${v.floor}(_w/256)%256 _o[_p+4]=_w%256 end`,
            `    return _o`,
            `  end`,
            `  local function _s3hmac(_ky,_ms)`,
            `    local _k=_ky if #_ky>64 then _k=_s3sha(_ky) end`,
            `    local _ip={} local _op={}`,
            `    for _i=1,64 do local _kb=_k[_i] or 0 _ip[_i]=${v.bxor}(_kb,54) _op[_i]=${v.bxor}(_kb,92) end`,
            `    for _i=1,#_ms do _ip[64+_i]=_ms[_i] end`,
            `    local _in=_s3sha(_ip)`,
            `    for _i=1,32 do _op[64+_i]=_in[_i] end`,
            `    return _s3sha(_op)`,
            `  end`,
            `  local function _s3rc4(_ky,_dt,_dr)`,
            `    local _S={} for _i=0,255 do _S[_i]=_i end`,
            `    local _j=0 local _kl=#_ky`,
            `    for _i=0,255 do _j=(_j+_S[_i]+_ky[(_i%_kl)+1])%256 local _tmp=_S[_i] _S[_i]=_S[_j] _S[_j]=_tmp end`,
            `    local _i2=0 _j=0`,
            `    for _d=1,_dr do _i2=(_i2+1)%256 _j=(_j+_S[_i2])%256 local _tmp=_S[_i2] _S[_i2]=_S[_j] _S[_j]=_tmp end`,
            `    local _o={}`,
            `    for _k=1,#_dt do _i2=(_i2+1)%256 _j=(_j+_S[_i2])%256 local _tmp=_S[_i2] _S[_i2]=_S[_j] _S[_j]=_tmp _o[_k]=${v.bxor}(_dt[_k],_S[(_S[_i2]+_S[_j])%256]) end`,
            `    return _o`,
            `  end`,
            `  local function _s3stream(_msg,_seed)`,
            `    local _o={} local _r=0`,
            `    while #_o<258 do`,
            `      local _blk={${v.floor}(_seed/16777216)%256,${v.floor}(_seed/65536)%256,${v.floor}(_seed/256)%256,_seed%256}`,
            `      for _i=1,#_msg do _blk[#_blk+1]=_msg[_i] end`,
            `      _blk[#_blk+1]=_r%256`,
            `      local _h=_s3sha(_blk)`,
            `      for _i=1,32 do _o[#_o+1]=_h[_i] end`,
            `      _r=_r+1`,
            `    end`,
            `    return _o`,
            `  end`,
            `  local function _s3decBytes(_ct,_ci,_ai,_pb,_pc)`,
            `    local _df=((_pc-_pb)%65521+65521)%65521 local _x=(_df*_ai)%65521`,
            `    local _m2={_ci%256,${v.floor}(_ci/256)%256,_x%256,${v.floor}(_x/256)%256}`,
            `    local _stream=_s3stream(_m2,${constantCipher.customShaSeed})`,
            `    local _p2={} for _i=1,#_ct do _p2[_i]=${v.bxor}(_ct[_i],_stream[((_i-1)%258)+1]) end`,
            `    local _p1=_s3rc4(_s3hmac(_s3mk,_m2),_p2,32)`,
            `    local _k1=${v.bxor}(_x,(_ci*29+17)%256)%256`,
            `    local _raw={}`,
            `    for _i=1,#_p1 do _raw[_i]=${v.bxor}(_p1[_i],_k1) _k1=(_k1*37+(_x%128)+19)%256 end`,
            `    return _raw`,
            `  end`,
            `  local function _s3dec(_ct,_ci,_ai,_pb,_pc) local _raw=_s3decBytes(_ct,_ci,_ai,_pb,_pc) local _ch={} for _i=1,#_raw do _ch[_i]=${v.char}(_raw[_i]) end return ${v.concat}(_ch) end`,
            ...(tier7Active
                ? [
                    `  local function _t7roll(_dt,_pid,_ci)`,
                    `    local _st=(${keySeedExpr}+_pid*31+_ci*17)%256 local _o={}`,
                    `    for _i=1,#_dt do _st=(_st*${constantCipher.keyMul}+${constantCipher.keyAdd})%256 _o[_i]=${v.bxor}(_dt[_i],_st) end`,
                    `    return _o`,
                    `  end`,
                    `  local function _t7dec(_ct,_ci,_pid,_ai,_pb,_pc,_tg)`,
                    ...(stringCipher3
                        ? [`    local _df=((_pc-_pb)%65521+65521)%65521 local _x=(_df*_ai)%65521 local _tm={_ci%256,${v.floor}(_ci/256)%256,_x%256,${v.floor}(_x/256)%256}`]
                        : [`    local _tm={_pid%256,${v.floor}(_pid/256)%256,_ci%256,${v.floor}(_ci/256)%256}`]),
                    ...(stringAuth
                        ? [
                            `    local _tmcat={} for _i=1,#_tm do _tmcat[#_tmcat+1]=_tm[_i] end for _i=1,#_ct do _tmcat[#_tmcat+1]=_ct[_i] end`,
                            `    local _exp=_s3hmac(_s3mk,_tmcat)`,
                            `    if _exp[1]~=_tg[1] or _exp[2]~=_tg[2] or _exp[3]~=_tg[3] or _exp[4]~=_tg[4] then return ${v.errorFn}("VM",0) end`,
                        ]
                        : []),
                    ...(stringCipher3
                        ? [`    local _raw=_s3decBytes(_ct,_ci,_ai,_pb,_pc)`]
                        : stringCipherRc4
                            ? [`    local _raw=_s3rc4(_s3hmac(_s3mk,_tm),_ct,64)`]
                            : [`    local _raw=_t7roll(_ct,_pid,_ci)`]),
                    ...(doubleString
                        ? [`    _raw=_t7roll(_raw,_pid,_ci)`]
                        : []),
                    `    local _ch={} for _i=1,#_raw do _ch[_i]=${v.char}(_raw[_i]) end return ${v.concat}(_ch)`,
                    `  end`,
                ]
                : []),
        ]
        : [];

    const lazyConstHelperLines = lazyStrings
        ? (tier7Active
            ? [
                `  local ${v.encTag}={}`,
                `  local function ${v.getConst}(_kt,_ix)`,
                `    local _cv=_kt[_ix]`,
                `    if ${v.typeFn}(_cv)=="table" and _cv[1]==${v.encTag} then return _t7dec(_cv[7],_cv[2],_cv[3],_cv[4],_cv[5],_cv[6],_cv[8]) end`,
                `    return _cv`,
                `  end`,
            ]
            : stringCipher3
            ? [
                `  local ${v.encTag}={}`,
                `  local function ${v.getConst}(_kt,_ix)`,
                `    local _cv=_kt[_ix]`,
                `    if ${v.typeFn}(_cv)=="table" and _cv[1]==${v.encTag} then return _s3dec(_cv[6],_cv[2],_cv[3],_cv[4],_cv[5]) end`,
                `    return _cv`,
                `  end`,
            ]
            : [
                `  local ${v.encTag}={}`,
                `  local function ${v.getConst}(_kt,_ix)`,
                `    local _cv=_kt[_ix]`,
                `    if ${v.typeFn}(_cv)=="table" and _cv[1]==${v.encTag} then`,
                `      local _st=(${keySeedExpr}+_cv[2]*31+_cv[3]*17)%256`,
                `      local _rw=_cv[4]`,
                `      local _ch={}`,
                `      for _j=1,#_rw do _st=(_st*${constantCipher.keyMul}+${constantCipher.keyAdd})%256 _ch[_j]=${v.char}(${v.bxor}(_rw[_j],_st)) end`,
                `      return ${v.concat}(_ch)`,
                `    end`,
                `    return _cv`,
                `  end`,
            ])
        : [];

    // Tier 4: Verifier checksum per-proto di runtime.
    // Definisi feed identik dengan computeProtoChk di serializer.js: seluruh feed
    // = 4-byte little-endian. Urutan: pid, maxStackSize, jumlah & isi string
    // constant (raw), jumlah & isi instruksi (op mentah + operand), jumlah & isi
    // upvalue (terdekripsi). Nilai checksum divalidasi saat load DAN ikut dalam
    // rolling opcode mask — patch bytecode apa pun terdeteksi atau merusak decode.
    const protoVerifyOn = Boolean(protoBind && protoBind.enabled);
    const F = (...args) => (protoVerifyOn ? args.map((a) => `_vf(${a})`).join(' ') : '');
    const vfDeclCode = protoVerifyOn
        ? `local _vh=${protoBind.salt}%1048573 local function _vf(_n) for _vk=1,4 do _vh=(_vh*33+(_n%256)+17)%1048573 _n=${v.floor}(_n/256) end end`
        : '';

    // Tier 6: format baca string 3-pass = puzzle u16x3 (aInv,b,c LE) + varint
    // len + cipher bytes. Feed protoBind tetap HANYA len+cipher (identik
    // computeProtoChk JS), field puzzle tidak di-feed.
    const puzzleReadCode = `local _ai=${v.readByte}()+${v.readByte}()*256 local _pb=${v.readByte}()+${v.readByte}()*256 local _pc=${v.readByte}()+${v.readByte}()*256`;
    // Tier 7: baca format tier7 = [puzzle bila azt3] + varint len + cipher + [tag 4B bila auth]
    const t7PuzzleCode = stringCipher3 ? puzzleReadCode : `local _ai=0 local _pb=0 local _pc=0`;
    const t7TagReadCode = stringAuth
        ? `local _tg={${v.readByte}(),${v.readByte}(),${v.readByte}(),${v.readByte}()}`
        : `local _tg={0,0,0,0}`;
    const stringReadCode = tier7Active && lazyStrings
        ? [
            t7PuzzleCode,
            `local _sl=${v.readVarint}() ${F('_sl')}`,
            `local _rw={}`,
            protoVerifyOn
                ? `for _j=1,_sl do local _sb=${v.readByte}() ${F('_sb')} _rw[_j]=_sb end`
                : `for _j=1,_sl do _rw[_j]=${v.readByte}() end`,
            t7TagReadCode,
            `_ks[_ci]={${v.encTag},_ci-1,_pid,_ai,_pb,_pc,_rw,_tg}`,
        ].join(' ')
        : tier7Active
            ? [
                t7PuzzleCode,
                `local _sl=${v.readVarint}() ${F('_sl')}`,
                `local _rw={}`,
                protoVerifyOn
                    ? `for _j=1,_sl do local _sb=${v.readByte}() ${F('_sb')} _rw[_j]=_sb end`
                    : `for _j=1,_sl do _rw[_j]=${v.readByte}() end`,
                t7TagReadCode,
                `_ks[_ci]=_t7dec(_rw,_ci-1,_pid,_ai,_pb,_pc,_tg)`,
            ].join(' ')
            : stringCipher3 && lazyStrings
        ? [
            puzzleReadCode,
            `local _sl=${v.readVarint}() ${F('_sl')}`,
            `local _rw={}`,
            protoVerifyOn
                ? `for _j=1,_sl do local _sb=${v.readByte}() ${F('_sb')} _rw[_j]=_sb end`
                : `for _j=1,_sl do _rw[_j]=${v.readByte}() end`,
            `_ks[_ci]={${v.encTag},_ci-1,_ai,_pb,_pc,_rw}`,
        ].join(' ')
        : stringCipher3
            ? [
                puzzleReadCode,
                `local _sl=${v.readVarint}() ${F('_sl')}`,
                `local _rw={}`,
                protoVerifyOn
                    ? `for _j=1,_sl do local _sb=${v.readByte}() ${F('_sb')} _rw[_j]=_sb end`
                    : `for _j=1,_sl do _rw[_j]=${v.readByte}() end`,
                `_ks[_ci]=_s3dec(_rw,_ci-1,_ai,_pb,_pc)`,
            ].join(' ')
            : lazyStrings
        ? [
            `local _sl=${v.readVarint}() ${F('_sl')}`,
            `local _rw={}`,
            protoVerifyOn
                ? `for _j=1,_sl do local _sb=${v.readByte}() ${F('_sb')} _rw[_j]=_sb end`
                : `for _j=1,_sl do _rw[_j]=${v.readByte}() end`,
            `_ks[_ci]={${v.encTag},_pid,_ci-1,_rw}`,
        ].join(' ')
        : encryptStrings
            ? [
                `local _sl=${v.readVarint}() ${F('_sl')}`,
                `local _st=(${keySeedExpr}+_pid*31+(_ci-1)*17)%256`,
                `local _ch={}`,
                protoVerifyOn
                    ? `for _j=1,_sl do _st=(_st*${constantCipher.keyMul}+${constantCipher.keyAdd})%256 local _sb=${v.readByte}() ${F('_sb')} _ch[_j]=${v.char}(${v.bxor}(_sb,_st)) end`
                    : `for _j=1,_sl do _st=(_st*${constantCipher.keyMul}+${constantCipher.keyAdd})%256 _ch[_j]=${v.char}(${v.bxor}(${v.readByte}(),_st)) end`,
                `_ks[_ci]=${v.concat}(_ch)`,
            ].join(' ')
            : [
                `local _sl=${v.readVarint}() ${F('_sl')}`,
                `local _ch={}`,
                protoVerifyOn
                    ? `for _j=1,_sl do local _sb=${v.readByte}() ${F('_sb')} _ch[_j]=${v.char}(_sb) end`
                    : `for _j=1,_sl do _ch[_j]=${v.char}(${v.readByte}()) end`,
                `_ks[_ci]=${v.concat}(_ch)`,
            ].join(' ');

    // Tier 4: Dekripsi deskriptor upvalue terenkripsi (XOR + bias per posisi & proto)
    const upvalueReadCode = encryptUpvals
        ? protoVerifyOn
            ? `for _ui=1,_un do local _ul=${v.bxor}(${v.readByte}(),(${upvalueCipher.mul}*_ui+${upvalueCipher.add}+_pid)%256) local _ux=${v.readVarint}()-((${upvalueCipher.biasMul}*_ui+${upvalueCipher.biasAdd}+_pid)%1024) ${F('_ul', '_ux')} _ud[_ui]={_ul,_ux} end`
            : `for _ui=1,_un do _ud[_ui]={${v.bxor}(${v.readByte}(),(${upvalueCipher.mul}*_ui+${upvalueCipher.add}+_pid)%256),${v.readVarint}()-((${upvalueCipher.biasMul}*_ui+${upvalueCipher.biasAdd}+_pid)%1024)} end`
        : protoVerifyOn
            ? `for _ui=1,_un do local _ul=${v.readByte}() local _ux=${v.readVarint}() ${F('_ul', '_ux')} _ud[_ui]={_ul,_ux} end`
            : `for _ui=1,_un do _ud[_ui]={${v.readByte}(),${v.readVarint}()} end`;

    const integrityLines = antiTamper.enabled
        ? [
            `  if _m1~=${serialized.magic[0]} or _m2~=${serialized.magic[1]} then ${v.errorFn}("VM",0) end`,
            `  local _chk=${antiTamper.integritySalt}%1048573`,
            `  for _i=${v.pos},${v.outLen} do _chk=(_chk*33+${v.bytes}[_i]+17)%1048573 end`,
            `  if _chk~=_ec then ${v.errorFn}("VM",0) end`,
            ...(bindIntegrityKey
                ? [
                    `  local ${v.runK2}=${v.bxor}(${k2Masked},_chk%256)`,
                    `  local ${v.runKeySeed}=${v.bxor}(${seedMasked},${v.floor}(_chk/256)%256)`,
                ]
                : []),
        ]
        : [];

    const antiHookLines = emitAntiHookGuard(antiHook, v);
    const antiEnvLines = emitAntiEnvGuard(antiEnvTamper, v);
    const bxorLines = emitBxorHelper(v.bxor, mbaExpressions, rng);
    const antiBeautifyTop = antiBeautify ? [`  local ${v.anchorTop}=function() end`] : [];
    const antiBeautifyBot = antiBeautify
        ? [
            `  local ${v.anchorBot}=function() end`,
            `  do`,
            `    local _bd=debug`,
            `    if _bd then`,
            `      if _bd.info then`,
            `        local _l1,_l2=_bd.info(${v.anchorTop},"l"),_bd.info(${v.anchorBot},"l")`,
            `        if _l1~=_l2 then ${v.errorFn}("VM",0) end`,
            `      elseif _bd.getinfo then`,
            `        local _i1,_i2=_bd.getinfo(${v.anchorTop},"S"),_bd.getinfo(${v.anchorBot},"S")`,
            `        if _i1 and _i2 and _i1.linedefined~=_i2.linedefined then ${v.errorFn}("VM",0) end`,
            `      end`,
            `    end`,
            `  end`,
        ]
        : [];

    const wipePayloadLines = wipePayload
        ? [
            `  for _wi=1,${v.outLen} do ${v.bytes}[_wi]=0 end`,
            `  for _wi=1,#${v.key} do ${v.key}[_wi]=0 end`,
            `  for _wi=1,#${v.numMask} do ${v.numMask}[_wi]=0 end`,
            `  ${v.bytes}=nil ${v.payload}=nil ${v.alphabet}=nil`,
        ]
        : [];

    const useSplitPayload = Boolean(bundle.options.splitPayload);
    const payloadDeclLines = useSplitPayload
        ? emitSplitStringDecl(v.payload, serialized.encodedPayload, rng, v.concat, ng, 14, 32)
        : [`  local ${v.payload}="${serialized.encodedPayload}"`];
    const alphabetDeclLines = useSplitPayload
        ? emitSplitStringDecl(v.alphabet, serialized.alphabet, rng, v.concat, ng, 8, 16)
        : [`  local ${v.alphabet}="${serialized.alphabet}"`];

    const superCheckOpExpr = dynamicOpcodes
        ? `${v.bxor}(_vo,(_ii*${opcodeCipher.k1}+(_pid+_pchk%256)*${opcodeCipher.k3}+${k2Expr})%256)`
        : `_vo`;

    const opDecodeExpr = dynamicOpcodes
        ? `${v.bxor}(${v.ins}[1],(_cpc*${opcodeCipher.k1}+(_pid+_pchk%256)*${opcodeCipher.k3}+${k2Expr})%256)`
        : `${v.ins}[1]`;

    const dispatchTree = emitDispatchTree(activeVirtualOps, reverseOpcodeMap, v, emitOpts, 3);
    const dispatchLoopLines = flattenDispatch
        ? emitFsmDispatchLoop(v, opDecodeExpr, dispatchTree, rng, { hardenedFsm, heartbeatCode })
        : [
            `      while ${v.pc}<=_clen do`,
            `        local _cpc=${v.pc}`,
            `        local ${v.ins}=_cd[_cpc]`,
            `        ${v.pc}=_cpc+1`,
            ...(heartbeatCode ? [`        ${heartbeatCode}`] : []),
            `        local ${v.op}=${opDecodeExpr}`,
            dispatchTree,
            `      end`,
        ];

    // Tier 5: Decoder envelope AZT di runtime Luau (kebalikan wrapAzFrame di
    // serializer.js). Menghasilkan {v.bytes, v.outLen} identik dengan hasil
    // Base64 decode biasa, sehingga Layer 2 & Layer 1 di bawahnya tidak berubah.
    // Urutan decode: Base85+Dict -> LZ77 -> Feistel -> Delta -> NibbleRot.
    const aztEnv = serialized.aztEnvelope || null;
    const aztOn = Boolean(aztEnv && aztEnv.enabled);
    const base64DecodeLines = [
        `  local _bm={}`,
        `  for _i=1,64 do _bm[${v.byte}(${v.alphabet},_i)]=_i-1 end`,
        `  local ${v.bytes}={}`,
        `  local ${v.outLen}=0`,
        `  for _i=1,#${v.payload},4 do`,
        `    local _c0=_bm[${v.byte}(${v.payload},_i)]`,
        `    local _c1=_bm[${v.byte}(${v.payload},_i+1)]`,
        `    local _r2=${v.byte}(${v.payload},_i+2)`,
        `    local _r3=${v.byte}(${v.payload},_i+3)`,
        `    local _c2=(_r2==61) and 0 or _bm[_r2]`,
        `    local _c3=(_r3==61) and 0 or _bm[_r3]`,
        `    local _tr=((_c0*64+_c1)*64+_c2)*64+_c3`,
        `    ${v.outLen}=${v.outLen}+1`,
        `    ${v.bytes}[${v.outLen}]=${v.floor}(_tr/65536)%256`,
        `    if _r2~=61 then ${v.outLen}=${v.outLen}+1 ${v.bytes}[${v.outLen}]=${v.floor}(_tr/256)%256 end`,
        `    if _r3~=61 then ${v.outLen}=${v.outLen}+1 ${v.bytes}[${v.outLen}]=_tr%256 end`,
        `  end`,
    ];
    let aztDecodeLines = [];
    if (aztOn) {
        const ac = aztEnv.codec;
        const dictEntries = Object.entries(aztEnv.dict)
            .map(([tok, chunk]) => `[${tok.charCodeAt(0)}]="${chunk}"`)
            .join(',');
        const feistelPairs = Math.floor(aztEnv.rawLen / 2);
        const nibbleLines = ac.rotShift === 0
            ? [
                `  for _i=1,${v.outLen} do local _azb=${v.bytes}[_i] _azb=((_azb%16)*16)+${v.floor}(_azb/16) ${v.bytes}[_i]=${v.bxor}(_azb,(${ac.rotMask}+(_i-1)*7)%256) end`,
            ]
            : [
                `  local _azps=${2 ** ac.rotShift} local _azpe=${2 ** (8 - ac.rotShift)}`,
                `  for _i=1,${v.outLen} do local _azb=${v.bytes}[_i] _azb=((_azb%16)*16)+${v.floor}(_azb/16) _azb=(${v.floor}(_azb/_azps)+(_azb%_azps)*_azpe)%256 ${v.bytes}[_i]=${v.bxor}(_azb,(${ac.rotMask}+(_i-1)*7)%256) end`,
            ];
        aztDecodeLines = [
            `  local _azm={}`,
            `  for _i=1,85 do _azm[${v.byte}(${v.alphabet},_i)]=_i-1 end`,
            `  local _azdict={${dictEntries}}`,
            `  local _azexp={}`,
            `  local _azen=0`,
            `  for _i=6,#${v.payload}-7 do`,
            `    local _azc=${v.byte}(${v.payload},_i)`,
            `    local _azrep=_azdict[_azc]`,
            `    _azen=_azen+1`,
            `    if _azrep then _azexp[_azen]=_azrep else _azexp[_azen]=${v.char}(_azc) end`,
            `  end`,
            `  local _azex=${v.concat}(_azexp)`,
            `  local _azcb={}`,
            `  local _azcn=0`,
            `  for _i=1,#_azex,5 do`,
            `    local _azv=_azm[${v.byte}(_azex,_i)]+_azm[${v.byte}(_azex,_i+1)]*85+_azm[${v.byte}(_azex,_i+2)]*7225+_azm[${v.byte}(_azex,_i+3)]*614125+_azm[${v.byte}(_azex,_i+4)]*52200625`,
            `    _azcn=_azcn+1 _azcb[_azcn]=_azv%256`,
            `    _azcn=_azcn+1 _azcb[_azcn]=${v.floor}(_azv/256)%256`,
            `    _azcn=_azcn+1 _azcb[_azcn]=${v.floor}(_azv/65536)%256`,
            `    _azcn=_azcn+1 _azcb[_azcn]=${v.floor}(_azv/16777216)%256`,
            `  end`,
            `  local ${v.bytes}={}`,
            `  local ${v.outLen}=0`,
            `  local _azip=1`,
            `  while _azip<=${aztEnv.compLen} and ${v.outLen}<${aztEnv.rawLen} do`,
            `    local _azfl=_azcb[_azip] _azip=_azip+1`,
            `    if _azfl<128 then`,
            `      local _azln=_azfl+1`,
            `      for _azk=1,_azln do ${v.outLen}=${v.outLen}+1 ${v.bytes}[${v.outLen}]=_azcb[_azip] _azip=_azip+1 end`,
            `    else`,
            `      local _azln=(_azfl%128)+3`,
            `      local _azds=_azcb[_azip]+_azcb[_azip+1]*256 _azip=_azip+2`,
            `      for _azk=1,_azln do ${v.outLen}=${v.outLen}+1 ${v.bytes}[${v.outLen}]=${v.bytes}[${v.outLen}-_azds] end`,
            `    end`,
            `  end`,
            ...(feistelPairs > 0
                ? [
                    `  for _azp=0,${feistelPairs - 1} do`,
                    `    local _aza=_azp*2+1 local _azb=_aza+1`,
                    `    local _azr1=${v.bytes}[_aza]`,
                    `    local _azf2=${v.bxor}(((_azr1*19+${ac.feistelK2}+_azp*11)%256),${v.floor}(_azr1/4))`,
                    `    local _azl1=${v.bxor}(${v.bytes}[_azb],_azf2)`,
                    `    local _azf1=${v.bxor}(((_azl1*13+${ac.feistelK1}+_azp*5)%256),${v.floor}(_azl1/8))`,
                    `    ${v.bytes}[_aza]=${v.bxor}(_azr1,_azf1)`,
                    `    ${v.bytes}[_azb]=_azl1`,
                    `  end`,
                ]
                : []),
            `  local _azpv=${ac.deltaSeed}`,
            `  for _i=1,${v.outLen} do local _azvl=(${v.bytes}[_i]+_azpv)%256 ${v.bytes}[_i]=_azvl _azpv=_azvl end`,
            ...nibbleLines,
        ];
    }

    const lines = [
        watermark ? watermark : null,
        outerHeadLine,
        ...builtinBindLines,
        `  local ${v.env}=(getfenv and getfenv()) or _ENV or _G`,
        ...antiBeautifyTop,
        ...antiHookLines,
        ...antiEnvLines,
        ...bxorLines,
        ...regSliceHelperLines,
        ...hbDeclLines,
        ...timingDeclLines,
        `  local function ${v.pack}(...) return ${v.select}("#",...),{...} end`,
        ...payloadDeclLines,
        ...alphabetDeclLines,
        `  local ${v.key}={${antiTamper.bytecodeKey.join(',')}}`,
        `  local ${v.numMask}={${constantCipher.numberMask.join(',')}}`,
        `  local ${v.superTbl}={${superEntries.join(',')}}`,
        // Payload decode: Base64 alfabet acak (default) atau envelope AZT Tier 5
        ...(aztOn ? aztDecodeLines : base64DecodeLines),
        // Tier 3 Layer 2 envelope decryption (sebelum Layer 1 outer stream decryption)
        ...layer2DecodeLines,
        // Outer stream decryption (Layer 1)
        `  local _ks=${v.key}[1]`,
        `  for _i=1,${v.outLen} do`,
        `    local _i0=_i-1`,
        `    local _kv=${v.bxor}(${v.key}[(_i0%16)+1],_ks)`,
        `    ${v.bytes}[_i]=${v.bxor}(${v.bytes}[_i],_kv)`,
        `    _ks=(_ks*29+${v.key}[((_i0+3)%16)+1]+7)%256`,
        `  end`,
        // Binary reader helpers
        `  local ${v.pos}=1`,
        `  local function ${v.readByte}() local _b=${v.bytes}[${v.pos}] ${v.pos}=${v.pos}+1 return _b end`,
        `  local function ${v.readVarint}()`,
        `    local _res,_mul=0,1`,
        `    while true do`,
        `      local _b=${v.readByte}()`,
        `      _res=_res+(_b%128)*_mul`,
        `      if _b<128 then return _res end`,
        `      _mul=_mul*128`,
        `    end`,
        `  end`,
        `  local function ${v.readSigned}()`,
        `    local _z=${v.readVarint}()`,
        `    if _z%2==0 then return _z/2 else return -((_z+1)/2) end`,
        `  end`,
        `  local function ${v.readDouble}()`,
        `    local _b1=${v.bxor}(${v.readByte}(),${v.numMask}[1])`,
        `    local _b2=${v.bxor}(${v.readByte}(),${v.numMask}[2])`,
        `    local _b3=${v.bxor}(${v.readByte}(),${v.numMask}[3])`,
        `    local _b4=${v.bxor}(${v.readByte}(),${v.numMask}[4])`,
        `    local _b5=${v.bxor}(${v.readByte}(),${v.numMask}[5])`,
        `    local _b6=${v.bxor}(${v.readByte}(),${v.numMask}[6])`,
        `    local _b7=${v.bxor}(${v.readByte}(),${v.numMask}[7])`,
        `    local _b8=${v.bxor}(${v.readByte}(),${v.numMask}[8])`,
        `    local _sg=(_b8>=128) and -1 or 1`,
        `    local _ex=(_b8%128)*16+${v.floor}(_b7/16)`,
        `    local _mn=((((((_b7%16)*256.0+_b6)*256.0+_b5)*256.0+_b4)*256.0+_b3)*256.0+_b2)*256.0+_b1`,
        `    if _ex==0 then`,
        `      if _mn==0 then if _sg==1 then return 0 else return -0.0 end end`,
        `      return _sg*(_mn*(2^-52))*(2^-1022)`,
        `    elseif _ex==2047 then`,
        `      if _mn==0 then return _sg*(1/0) end`,
        `      return 0/0`,
        `    end`,
        `    local _val=_sg*(1+_mn*(2^-52))*(2^(_ex-1023))`,
        `    return (_toint and _toint(_val)) or _val`,
        `  end`,
        // Header + Anti-Tamper verification + Silent Integrity Key-Binding
        `  local _m1,_m2=${v.readByte}(),${v.readByte}()`,
        `  local _ec=${v.readVarint}()`,
        ...integrityLines,
        ...stringCipher3HelperLines,
        ...lazyConstHelperLines,
        // Proto Deserializer
        `  local function ${v.readProto}()`,
        `    local _pid=${v.readVarint}()`,
        `    local _np=${v.readVarint}()`,
        `    local _va=${v.readByte}()==1`,
        `    local _ms=${v.readVarint}()`,
        `    local _pchk=${v.readVarint}()`,
        `    ${vfDeclCode} ${F('_pid', '_ms')}`,
        `    local _kn=${v.readVarint}() ${F('_kn')}`,
        `    local _ks={}`,
        `    for _ci=1,_kn do`,
        `      local _tg=${v.readByte}()`,
        `      if _tg==${serialized.constTags.nil} then _ks[_ci]=nil`,
        `      elseif _tg==${serialized.constTags.boolean} then _ks[_ci]=(${v.readByte}()~=0)`,
        `      elseif _tg==${serialized.constTags.number} then _ks[_ci]=${v.readDouble}()`,
        `      elseif _tg==${serialized.constTags.string} then ${stringReadCode}`,
        `      end`,
        `    end`,
        `    local _cn=${v.readVarint}() ${F('_cn')}`,
        `    local _cd={}`,
        `    for _ii=1,_cn do`,
        `      local _vo=${v.readByte}()`,
        `      local _ia=${v.readSigned}()`,
        `      local _ib=${v.readSigned}()`,
        `      local _ic=${v.readSigned}()`,
        `      local _vu=${superCheckOpExpr} ${F('_vu', '_ia', '_ib', '_ic')}`,
        `      if ${v.superTbl}[_vu] then`,
        `        local _id=${v.readSigned}() local _ie=${v.readSigned}() local _if=${v.readSigned}() ${F('_id', '_ie', '_if')}`,
        `        _cd[_ii]={_vo,_ia,_ib,_ic,_id,_ie,_if}`,
        `      else`,
        `        _cd[_ii]={_vo,_ia,_ib,_ic}`,
        `      end`,
        `    end`,
        `    local _un=${v.readVarint}() ${F('_un')}`,
        `    local _ud={}`,
        `    ${upvalueReadCode}`,
        `    ${protoVerifyOn ? `if _vh~=_pchk then ${poisonStmt}${v.errorFn}("VM",0) end` : ''}`,
        `    local _pn=${v.readVarint}()`,
        `    local _ps={}`,
        `    for _pi=1,_pn do _ps[_pi]=${v.readProto}() end`,
        `    return {_pid,_np,_va,_ms,_ks,_cd,_ud,_ps,_pchk}`,
        `  end`,
        // VM Closure Wrapper & Execution Loop
        `  local function ${v.wrapProto}(_pr,${v.upvals})`,
        `    local _pid,_np,_isv,_ms,${v.K},_cd,${v.protos},_pchk=_pr[1],_pr[2],_pr[3],_pr[4],_pr[5],_pr[6],_pr[8],_pr[9]`,
        `    return function(...)`,
        `      local ${v.R}={}`,
        ...canaryPlantLines,
        `      local ${v.openUpvals}={}`,
        `      local _an,_av=${v.pack}(...)`,
        `      for _i=1,_np do ${rRef('_i-1')}=_av[_i] end`,
        `      local ${v.vargs}`,
        `      local ${v.vcount}=0`,
        `      if _isv then`,
        `        ${v.vargs}={}`,
        `        if _an>_np then`,
        `          ${v.vcount}=_an-_np`,
        `          for _i=1,${v.vcount} do ${v.vargs}[_i]=_av[_np+_i] end`,
        `        end`,
        `      end`,
        `      local function ${v.getOpenUpval}(_rg)`,
        `        local _u=${v.openUpvals}[_rg]`,
        `        if not _u then _u={${v.R},${rKey('_rg')},nil} ${v.openUpvals}[_rg]=_u end`,
        `        return _u`,
        `      end`,
        `      local function ${v.closeUpvals}(_fr)`,
        `        for _rg,_u in ${v.nextFn},${v.openUpvals} do`,
        `          if _rg>=_fr then _u[3]=_u[1][_u[2]] _u[1]=nil ${v.openUpvals}[_rg]=nil end`,
        `        end`,
        `      end`,
        `      local ${v.pc}=1`,
        `      local ${v.top}=_ms-1`,
        `      local _clen=#_cd`,
        ...dispatchLoopLines,
        `    end`,
        `  end`,
        ...antiBeautifyBot,
        `  local ${v.rootProto}=${v.readProto}()`,
        ...wipePayloadLines,
        `  return ${v.wrapProto}(${v.rootProto},{})(...)`,
        outerTailLine,
    ].filter((l) => l !== null && l !== '');

    let code = lines.join('\n');
    let minifyStats = null;
    if (minify) {
        // Jalankan token-based Luau Minifier + scope-aware local renamer pada body VM
        // agar seluruh spasi tidak perlu & nama helper internal (_chk, _pid, _toint, dll.)
        // ikut di-minify menjadi 1 baris ultra-padat & Anti-Beautifier tetap akurat.
        const bodySource = (watermark ? lines.slice(1) : lines).join('\n');
        const compactNames = options.compactNames !== undefined ? Boolean(options.compactNames) : true;
        const minRes = minifyLuau(bodySource, {
            renameLocals: compactNames,
            removeSemicolons: true,
            preserveLines: false,
        });
        minifyStats = minRes.stats;
        code = watermark ? `${watermark}\n${minRes.code}` : minRes.code;
    }

    return {
        code,
        serialized,
        minifyStats,
    };
}
