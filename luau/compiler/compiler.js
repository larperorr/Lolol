// src/luau/compiler/compiler.js
// Tahap 3: Luau AST -> Custom Register-Based VM Bytecode Compiler.

import { parse, NodeType } from '../parser/index.js';
import { OpCode, ConstantType, LuauCompileError } from './opcodes.js';

const FIELDS_PER_FLUSH = 50;

const BINOP_TO_OPCODE = Object.freeze({
    '+':  OpCode.ADD,
    '-':  OpCode.SUB,
    '*':  OpCode.MUL,
    '/':  OpCode.DIV,
    '//': OpCode.IDIV,
    '%':  OpCode.MOD,
    '^':  OpCode.POW,
    '==': OpCode.EQ,
    '~=': OpCode.NEQ,
    '<':  OpCode.LT,
    '<=': OpCode.LE,
});

const COMPOUND_TO_OPCODE = Object.freeze({
    '+=':  OpCode.ADD,
    '-=':  OpCode.SUB,
    '*=':  OpCode.MUL,
    '/=':  OpCode.DIV,
    '//=': OpCode.IDIV,
    '%=':  OpCode.MOD,
    '^=':  OpCode.POW,
    '..=': OpCode.CONCAT,
});

class FuncState {
    constructor(id, name, parent = null) {
        this.proto = {
            id,
            name,
            numParams: 0,
            isVararg: false,
            maxStackSize: 2,
            code: [],
            constants: [],
            protos: [],
            upvalues: [],
        };
        this.parent = parent;
        /** @type {Array<{ name: string, reg: number, depth: number, captured: boolean }>} */
        this.locals = [];
        /** @type {Map<string, number>} */
        this.constMap = new Map();
        /** @type {Map<string, number>} */
        this.upvalMap = new Map();
        this.scopeDepth = 0;
        this.nextReg = 0;
        /** @type {Array<{ breakJumps: number[], continueJumps: number[], bodyBaseReg: number, scopeDepth: number, hadCaptured: boolean }>} */
        this.loopStack = [];
    }

    allocReg() {
        const reg = this.nextReg++;
        if (this.nextReg > this.proto.maxStackSize) {
            this.proto.maxStackSize = this.nextReg;
        }
        return reg;
    }

    reserveRegs(count) {
        const base = this.nextReg;
        this.nextReg += count;
        if (this.nextReg > this.proto.maxStackSize) {
            this.proto.maxStackSize = this.nextReg;
        }
        return base;
    }

    setNextReg(reg) {
        this.nextReg = reg;
        if (this.nextReg > this.proto.maxStackSize) {
            this.proto.maxStackSize = this.nextReg;
        }
    }

    emit(op, a = 0, b = 0, c = 0, line = 0) {
        const idx = this.proto.code.length;
        this.proto.code.push({ op, a, b, c, line });
        return idx;
    }

    pc() {
        return this.proto.code.length;
    }

    patchJump(instrIdx, targetPc = this.pc()) {
        this.proto.code[instrIdx].b = targetPc;
    }

    addConstant(type, value) {
        let key;
        if (type === ConstantType.Number) {
            if (Number.isNaN(value)) {
                key = 'num:NaN';
            } else if (Object.is(value, -0)) {
                key = 'num:-0';
            } else {
                key = `num:${value}`;
            }
        } else {
            key = `${type}:${String(value)}`;
        }

        if (this.constMap.has(key)) {
            return this.constMap.get(key);
        }
        const idx = this.proto.constants.length;
        this.proto.constants.push({ type, value });
        this.constMap.set(key, idx);
        return idx;
    }

    addLocal(name) {
        const reg = this.allocReg();
        const local = {
            name,
            reg,
            depth: this.scopeDepth,
            captured: false,
        };
        this.locals.push(local);
        return local;
    }

    enterScope() {
        this.scopeDepth++;
    }

    /**
     * Keluar dari scope saat ini, mengembalikan true jika ada local yang ter-capture upvalue.
     */
    leaveScope(emitClose = true) {
        let minCapturedReg = -1;
        while (this.locals.length > 0 && this.locals[this.locals.length - 1].depth === this.scopeDepth) {
            const popped = this.locals.pop();
            if (popped.captured) {
                minCapturedReg = popped.reg;
            }
        }
        if (minCapturedReg >= 0) {
            // Tandai semua loop aktif yang melingkupi scope ini jika ada upvalue yang ter-capture
            for (let i = this.loopStack.length - 1; i >= 0; i--) {
                if (this.scopeDepth >= this.loopStack[i].scopeDepth) {
                    this.loopStack[i].hadCaptured = true;
                }
            }
            if (emitClose) {
                this.emit(OpCode.CLOSE, minCapturedReg, 0, 0);
            }
        }
        this.nextReg = this.locals.length;
        this.scopeDepth--;
        return minCapturedReg >= 0;
    }

    resolveLocal(name) {
        for (let i = this.locals.length - 1; i >= 0; i--) {
            if (this.locals[i].name === name) {
                return this.locals[i];
            }
        }
        return null;
    }

    addUpvalue(isLocal, index, name) {
        const key = `${isLocal ? 'L' : 'U'}:${index}`;
        if (this.upvalMap.has(key)) {
            return this.upvalMap.get(key);
        }
        const idx = this.proto.upvalues.length;
        this.proto.upvalues.push({ isLocal, index, name });
        this.upvalMap.set(key, idx);
        return idx;
    }

    resolveUpvalue(name) {
        if (!this.parent) return -1;
        const parentLocal = this.parent.resolveLocal(name);
        if (parentLocal) {
            parentLocal.captured = true;
            return this.addUpvalue(true, parentLocal.reg, name);
        }
        const parentUpval = this.parent.resolveUpvalue(name);
        if (parentUpval >= 0) {
            return this.addUpvalue(false, parentUpval, name);
        }
        return -1;
    }
}

export class LuauCompiler {
    constructor(options = {}) {
        this.chunkName = options.chunkName || '<main>';
        this._nextProtoId = 0;
        /** @type {FuncState | null} */
        this.fs = null;
    }

    /**
     * Mengompilasi AST Chunk (atau source string Luau) menjadi root Proto bytecode.
     * @param {string | object} input
     */
    compile(input) {
        const ast = typeof input === 'string' ? parse(input) : input;
        if (!ast || ast.type !== NodeType.Chunk) {
            throw new LuauCompileError('Compiler expects a Luau Chunk AST');
        }

        const mainFs = new FuncState(this._nextProtoId++, this.chunkName, null);
        mainFs.proto.isVararg = true;
        this.fs = mainFs;

        this._compileBlock(ast.body);
        mainFs.emit(OpCode.RETURN, 0, 1, 0);

        this.fs = null;
        return mainFs.proto;
    }

    // -------------------------------------------------------------------------
    // Helper Queries
    // -------------------------------------------------------------------------

    _line(node) {
        return node && node.loc && node.loc.start ? node.loc.start.line : 0;
    }

    _isMultiRet(node) {
        return (
            node.type === NodeType.CallExpression ||
            node.type === NodeType.MethodCallExpression ||
            node.type === NodeType.VarargLiteral
        );
    }

    _resolveVar(name) {
        const local = this.fs.resolveLocal(name);
        if (local) return { kind: 'local', reg: local.reg };
        const upval = this.fs.resolveUpvalue(name);
        if (upval >= 0) return { kind: 'upvalue', index: upval };
        return { kind: 'global', name };
    }

    // -------------------------------------------------------------------------
    // Statements
    // -------------------------------------------------------------------------

    _compileBlock(statements) {
        for (const stmt of statements) {
            this._compileStatement(stmt);
        }
    }

    _compileStatement(stmt) {
        switch (stmt.type) {
            case NodeType.LocalStatement:
                this._compileLocalStatement(stmt);
                break;
            case NodeType.AssignmentStatement:
                this._compileAssignmentStatement(stmt);
                break;
            case NodeType.CompoundAssignmentStatement:
                this._compileCompoundAssignment(stmt);
                break;
            case NodeType.CallStatement:
                this._compileCallStatement(stmt);
                break;
            case NodeType.FunctionDeclaration:
                this._compileFunctionDeclaration(stmt);
                break;
            case NodeType.IfStatement:
                this._compileIfStatement(stmt);
                break;
            case NodeType.WhileStatement:
                this._compileWhileStatement(stmt);
                break;
            case NodeType.RepeatStatement:
                this._compileRepeatStatement(stmt);
                break;
            case NodeType.DoStatement:
                this.fs.enterScope();
                this._compileBlock(stmt.body);
                this.fs.leaveScope();
                break;
            case NodeType.ForNumericStatement:
                this._compileForNumeric(stmt);
                break;
            case NodeType.ForGenericStatement:
                this._compileForGeneric(stmt);
                break;
            case NodeType.ReturnStatement:
                this._compileReturnStatement(stmt);
                break;
            case NodeType.BreakStatement:
                this._compileBreakStatement(stmt);
                break;
            case NodeType.ContinueStatement:
                this._compileContinueStatement(stmt);
                break;
            case NodeType.TypeAliasStatement:
                // Type-only declaration: dihapus saat kompilasi ke bytecode (type erasure)
                break;
            default:
                throw new LuauCompileError(`unsupported statement type '${stmt.type}'`, stmt.loc);
        }
    }

    _compileLocalStatement(stmt) {
        const fs = this.fs;
        const numVars = stmt.variables.length;
        const baseReg = fs.nextReg;
        const line = this._line(stmt);

        // Evaluasi semua initializer SEBELUM mengaktifkan local baru di scope
        // (agar `local x = x + 1` tetap merujuk ke `x` di scope luar)
        if (stmt.init.length === 0) {
            fs.reserveRegs(numVars);
            fs.emit(OpCode.LOADNIL, baseReg, numVars - 1, 0, line);
        } else {
            this._compileExprList(stmt.init, baseReg, numVars, line);
        }

        // Aktifkan local baru tepat di register baseReg .. baseReg + numVars - 1
        fs.nextReg = baseReg;
        for (const binding of stmt.variables) {
            fs.addLocal(binding.name);
        }
    }

    _compileAssignmentStatement(stmt) {
        const fs = this.fs;
        const savedReg = fs.nextReg;
        const line = this._line(stmt);
        const targets = stmt.targets;

        // 1. Evaluasi semua base/key LHS lebih dulu (sebelum mutasi apapun!)
        const prepared = [];
        for (const target of targets) {
            if (target.type === NodeType.Identifier) {
                prepared.push({ kind: 'var', resolved: this._resolveVar(target.name) });
            } else if (target.type === NodeType.MemberExpression) {
                const rBase = fs.allocReg();
                this._compileExpr(target.base, rBase);
                const kProp = fs.addConstant(ConstantType.String, target.identifier.name);
                prepared.push({ kind: 'member', rBase, kProp });
            } else if (target.type === NodeType.IndexExpression) {
                const rBase = fs.allocReg();
                this._compileExpr(target.base, rBase);
                const rKey = fs.allocReg();
                this._compileExpr(target.index, rKey);
                prepared.push({ kind: 'index', rBase, rKey });
            } else {
                throw new LuauCompileError('invalid assignment target', target.loc);
            }
        }

        // 2. Evaluasi semua nilai RHS ke blok register temp berurutan
        const valBase = fs.nextReg;
        this._compileExprList(stmt.values, valBase, targets.length, line);

        // 3. Simpan ke masing-masing target (aman untuk swap seperti `a, b = b, a`)
        for (let i = targets.length - 1; i >= 0; i--) {
            const p = prepared[i];
            const rVal = valBase + i;
            if (p.kind === 'var') {
                this._emitStoreVar(p.resolved, rVal, line);
            } else if (p.kind === 'member') {
                fs.emit(OpCode.SETTABLEK, p.rBase, p.kProp, rVal, line);
            } else if (p.kind === 'index') {
                fs.emit(OpCode.SETTABLE, p.rBase, p.rKey, rVal, line);
            }
        }

        fs.nextReg = savedReg;
    }

    _compileCompoundAssignment(stmt) {
        const fs = this.fs;
        const savedReg = fs.nextReg;
        const line = this._line(stmt);
        const op = COMPOUND_TO_OPCODE[stmt.operator];
        if (op === undefined) {
            throw new LuauCompileError(`unsupported compound operator '${stmt.operator}'`, stmt.loc);
        }

        const target = stmt.target;

        if (target.type === NodeType.Identifier) {
            const resolved = this._resolveVar(target.name);
            // Gunakan dua register bersebelahan rLeft & rRight agar kompatibel juga dengan CONCAT (`..=`)
            const rLeft = fs.allocReg();
            const rRight = fs.allocReg();
            this._emitLoadVar(resolved, rLeft, line);
            this._compileExpr(stmt.value, rRight);
            fs.emit(op, rLeft, rLeft, rRight, line);
            this._emitStoreVar(resolved, rLeft, line);
        } else if (target.type === NodeType.MemberExpression) {
            // Evaluasi `base` TEPAT SATU KALI
            const rBase = fs.allocReg();
            this._compileExpr(target.base, rBase);
            const kProp = fs.addConstant(ConstantType.String, target.identifier.name);
            const rLeft = fs.allocReg();
            const rRight = fs.allocReg();
            fs.emit(OpCode.GETTABLEK, rLeft, rBase, kProp, line);
            this._compileExpr(stmt.value, rRight);
            fs.emit(op, rLeft, rLeft, rRight, line);
            fs.emit(OpCode.SETTABLEK, rBase, kProp, rLeft, line);
        } else if (target.type === NodeType.IndexExpression) {
            // Evaluasi `base` dan `key` TEPAT SATU KALI
            const rBase = fs.allocReg();
            this._compileExpr(target.base, rBase);
            const rKey = fs.allocReg();
            this._compileExpr(target.index, rKey);
            const rLeft = fs.allocReg();
            const rRight = fs.allocReg();
            fs.emit(OpCode.GETTABLE, rLeft, rBase, rKey, line);
            this._compileExpr(stmt.value, rRight);
            fs.emit(op, rLeft, rLeft, rRight, line);
            fs.emit(OpCode.SETTABLE, rBase, rKey, rLeft, line);
        } else {
            throw new LuauCompileError('invalid compound assignment target', target.loc);
        }

        fs.nextReg = savedReg;
    }

    _compileCallStatement(stmt) {
        const fs = this.fs;
        const savedReg = fs.nextReg;
        const rCall = fs.allocReg();
        // Tidak butuh return value (c = 1 -> 0 results disimpan)
        this._compileCallOrMethod(stmt.expression, rCall, 0, true);
        fs.nextReg = savedReg;
    }

    _compileFunctionDeclaration(stmt) {
        const fs = this.fs;
        const line = this._line(stmt);

        if (stmt.isLocal) {
            // `local function f()` bersifat rekursif: aktifkan `f` SEBELUM kompilasi body
            const local = fs.addLocal(stmt.identifier.name);
            const protoIdx = this._compileFunctionBody(stmt, stmt.identifier.name, false);
            fs.emit(OpCode.CLOSURE, local.reg, protoIdx, 0, line);
            return;
        }

        const savedReg = fs.nextReg;
        const fnName = this._formatFunctionName(stmt.identifier);
        const protoIdx = this._compileFunctionBody(stmt, fnName, stmt.isMethod);
        const rClosure = fs.allocReg();
        fs.emit(OpCode.CLOSURE, rClosure, protoIdx, 0, line);

        if (stmt.identifier.type === NodeType.Identifier) {
            const resolved = this._resolveVar(stmt.identifier.name);
            this._emitStoreVar(resolved, rClosure, line);
        } else if (stmt.identifier.type === NodeType.MemberExpression) {
            const rBase = fs.allocReg();
            this._compileExpr(stmt.identifier.base, rBase);
            const kProp = fs.addConstant(ConstantType.String, stmt.identifier.identifier.name);
            fs.emit(OpCode.SETTABLEK, rBase, kProp, rClosure, line);
        }

        fs.nextReg = savedReg;
    }

    _formatFunctionName(node) {
        if (node.type === NodeType.Identifier) return node.name;
        if (node.type === NodeType.MemberExpression) {
            return `${this._formatFunctionName(node.base)}${node.indexer}${node.identifier.name}`;
        }
        return '<anonymous>';
    }

    _compileFunctionBody(node, name, isMethod) {
        const parentFs = this.fs;
        const childFs = new FuncState(this._nextProtoId++, name, parentFs);
        childFs.proto.isVararg = Boolean(node.vararg);

        this.fs = childFs;

        if (isMethod) {
            childFs.addLocal('self');
        }
        for (const param of node.params) {
            childFs.addLocal(param.name);
        }
        childFs.proto.numParams = childFs.locals.length;

        this._compileBlock(node.body);
        childFs.emit(OpCode.RETURN, 0, 1, 0, this._line(node));

        this.fs = parentFs;

        const protoIdx = parentFs.proto.protos.length;
        parentFs.proto.protos.push(childFs.proto);
        return protoIdx;
    }

    _compileIfStatement(stmt) {
        const fs = this.fs;
        const endJumps = [];

        // If utama
        {
            const saved = fs.nextReg;
            const rCond = fs.allocReg();
            this._compileExpr(stmt.test, rCond);
            const jFalse = fs.emit(OpCode.JUMPIFNOT, rCond, 0, 0, this._line(stmt));
            fs.nextReg = saved;

            fs.enterScope();
            this._compileBlock(stmt.consequent);
            fs.leaveScope();

            if (stmt.elseifs.length > 0 || stmt.alternate) {
                endJumps.push(fs.emit(OpCode.JMP, 0, 0, 0));
            }
            fs.patchJump(jFalse);
        }

        // Elseif clauses
        for (let i = 0; i < stmt.elseifs.length; i++) {
            const clause = stmt.elseifs[i];
            const saved = fs.nextReg;
            const rCond = fs.allocReg();
            this._compileExpr(clause.test, rCond);
            const jFalse = fs.emit(OpCode.JUMPIFNOT, rCond, 0, 0, this._line(clause));
            fs.nextReg = saved;

            fs.enterScope();
            this._compileBlock(clause.body);
            fs.leaveScope();

            if (i < stmt.elseifs.length - 1 || stmt.alternate) {
                endJumps.push(fs.emit(OpCode.JMP, 0, 0, 0));
            }
            fs.patchJump(jFalse);
        }

        // Else clause
        if (stmt.alternate) {
            fs.enterScope();
            this._compileBlock(stmt.alternate);
            fs.leaveScope();
        }

        for (const j of endJumps) {
            fs.patchJump(j);
        }
    }

    _compileWhileStatement(stmt) {
        const fs = this.fs;
        const loopStart = fs.pc();

        const saved = fs.nextReg;
        const rCond = fs.allocReg();
        this._compileExpr(stmt.test, rCond);
        const jExit = fs.emit(OpCode.JUMPIFNOT, rCond, 0, 0, this._line(stmt));
        fs.nextReg = saved;

        const loopCtx = {
            breakJumps: [],
            continueJumps: [],
            bodyBaseReg: fs.locals.length,
            scopeDepth: fs.scopeDepth + 1,
            hadCaptured: false,
        };
        fs.loopStack.push(loopCtx);

        fs.enterScope();
        this._compileBlock(stmt.body);
        fs.leaveScope();

        fs.emit(OpCode.JMP, 0, loopStart, 0);
        const exitPc = fs.pc();
        fs.patchJump(jExit, exitPc);

        this._patchLoopJumps(loopCtx, loopStart, exitPc);
        fs.loopStack.pop();
    }

    _compileRepeatStatement(stmt) {
        const fs = this.fs;
        const loopStart = fs.pc();

        fs.enterScope();
        const repeatBaseReg = fs.locals.length;
        const loopCtx = {
            breakJumps: [],
            continueJumps: [],
            bodyBaseReg: repeatBaseReg,
            scopeDepth: fs.scopeDepth,
            hadCaptured: false,
        };
        fs.loopStack.push(loopCtx);

        this._compileBlock(stmt.body);

        // `continue` di dalam `repeat ... until` lompat ke evaluasi kondisi `until`
        const condPc = fs.pc();

        // Kondisi `until` masih bisa melihat local yang dideklarasikan di dalam `repeat`!
        const saved = fs.nextReg;
        const rCond = fs.allocReg();
        this._compileExpr(stmt.test, rCond);
        fs.nextReg = saved;

        // Cek apakah ada local dalam scope `repeat` yang di-capture oleh closure
        const hasCaptured = fs.locals.some(
            (l) => l.depth === fs.scopeDepth && l.captured
        );

        if (hasCaptured) {
            const jExit = fs.emit(OpCode.JUMPIF, rCond, 0, 0, this._line(stmt));
            fs.emit(OpCode.CLOSE, repeatBaseReg, 0, 0);
            fs.emit(OpCode.JMP, 0, loopStart, 0);
            fs.patchJump(jExit);
        } else {
            fs.emit(OpCode.JUMPIFNOT, rCond, loopStart, 0, this._line(stmt));
        }

        fs.leaveScope(true);
        const exitPc = fs.pc();

        this._patchLoopJumps(loopCtx, condPc, exitPc);
        fs.loopStack.pop();
    }

    _compileForNumeric(stmt) {
        const fs = this.fs;
        const line = this._line(stmt);

        fs.enterScope();
        const base = fs.nextReg;

        // Evaluasi start, end, step SEBELUM mendeklarasikan variabel internal loop
        fs.reserveRegs(3);
        this._compileExpr(stmt.start, base);
        this._compileExpr(stmt.end, base + 1);
        if (stmt.step) {
            this._compileExpr(stmt.step, base + 2);
        } else {
            const kOne = fs.addConstant(ConstantType.Number, 1);
            fs.emit(OpCode.LOADK, base + 2, kOne, 0, line);
        }

        fs.nextReg = base;
        fs.addLocal('(for index)');
        fs.addLocal('(for limit)');
        fs.addLocal('(for step)');

        const prepIdx = fs.emit(OpCode.FORPREP, base, 0, 0, line);

        // Scope body terpisah agar variabel loop dapat di-capture per iterasi
        fs.enterScope();
        const bodyBaseReg = fs.locals.length; // base + 3
        fs.addLocal(stmt.variable.name);

        const loopCtx = {
            breakJumps: [],
            continueJumps: [],
            bodyBaseReg,
            scopeDepth: fs.scopeDepth,
            hadCaptured: false,
        };
        fs.loopStack.push(loopCtx);

        const bodyStart = fs.pc();
        this._compileBlock(stmt.body);
        fs.leaveScope(true);

        const loopPc = fs.pc();
        fs.patchJump(prepIdx, loopPc);
        fs.emit(OpCode.FORLOOP, base, bodyStart, 0, line);
        const exitPc = fs.pc();

        this._patchLoopJumps(loopCtx, loopPc, exitPc);
        fs.loopStack.pop();
        fs.leaveScope(true);
    }

    _compileForGeneric(stmt) {
        const fs = this.fs;
        const line = this._line(stmt);

        fs.enterScope();
        const base = fs.nextReg;

        // Evaluasi ekspresi iterator menjadi tepat 3 slot: generator, state, control
        this._compileExprList(stmt.iterators, base, 3, line);

        fs.nextReg = base;
        fs.addLocal('(for generator)');
        fs.addLocal('(for state)');
        fs.addLocal('(for control)');

        const prepIdx = fs.emit(OpCode.FORGPREP, base, 0, 0, line);

        // Scope body dengan variabel loop (k, v, ...) di base + 3 ..
        fs.enterScope();
        const bodyBaseReg = fs.locals.length;
        for (const v of stmt.variables) {
            fs.addLocal(v.name);
        }

        const loopCtx = {
            breakJumps: [],
            continueJumps: [],
            bodyBaseReg,
            scopeDepth: fs.scopeDepth,
            hadCaptured: false,
        };
        fs.loopStack.push(loopCtx);

        const bodyStart = fs.pc();
        this._compileBlock(stmt.body);
        fs.leaveScope(true);

        const loopPc = fs.pc();
        fs.patchJump(prepIdx, loopPc);
        fs.emit(OpCode.FORGLOOP, base, bodyStart, stmt.variables.length, line);
        const exitPc = fs.pc();

        this._patchLoopJumps(loopCtx, loopPc, exitPc);
        fs.loopStack.pop();
        fs.leaveScope(true);
    }

    _compileBreakStatement(stmt) {
        const fs = this.fs;
        if (fs.loopStack.length === 0) {
            throw new LuauCompileError("'break' outside of loop", stmt.loc);
        }
        const loop = fs.loopStack[fs.loopStack.length - 1];
        const j = fs.emit(OpCode.JMP, 0, 0, 0, this._line(stmt));
        loop.breakJumps.push(j);
    }

    _compileContinueStatement(stmt) {
        const fs = this.fs;
        if (fs.loopStack.length === 0) {
            throw new LuauCompileError("'continue' outside of loop", stmt.loc);
        }
        const loop = fs.loopStack[fs.loopStack.length - 1];
        const j = fs.emit(OpCode.JMP, 0, 0, 0, this._line(stmt));
        loop.continueJumps.push(j);
    }

    _patchLoopJumps(loopCtx, continueTarget, breakTarget) {
        const fs = this.fs;
        const closeArg = loopCtx.hadCaptured ? loopCtx.bodyBaseReg + 1 : 0;
        for (const j of loopCtx.continueJumps) {
            fs.proto.code[j].a = closeArg;
            fs.patchJump(j, continueTarget);
        }
        for (const j of loopCtx.breakJumps) {
            fs.proto.code[j].a = closeArg;
            fs.patchJump(j, breakTarget);
        }
    }

    _compileReturnStatement(stmt) {
        const fs = this.fs;
        const line = this._line(stmt);
        const vals = stmt.values;

        if (vals.length === 0) {
            fs.emit(OpCode.RETURN, 0, 1, 0, line);
            return;
        }

        const saved = fs.nextReg;
        const base = fs.nextReg;
        const last = vals[vals.length - 1];

        if (this._isMultiRet(last)) {
            for (let i = 0; i < vals.length - 1; i++) {
                const r = fs.allocReg();
                this._compileExpr(vals[i], r);
            }
            const rLast = fs.allocReg();
            this._compileExprMulti(last, rLast, 0);
            fs.emit(OpCode.RETURN, base, 0, 0, line);
        } else {
            for (let i = 0; i < vals.length; i++) {
                const r = fs.allocReg();
                this._compileExpr(vals[i], r);
            }
            fs.emit(OpCode.RETURN, base, vals.length + 1, 0, line);
        }

        fs.nextReg = saved;
    }

    // -------------------------------------------------------------------------
    // Expression Lists & Multiret
    // -------------------------------------------------------------------------

    /**
     * Mengompilasi daftar ekspresi `exprs` menjadi tepat `numWanted` nilai
     * di register berurutan `baseReg .. baseReg + numWanted - 1`.
     */
    _compileExprList(exprs, baseReg, numWanted, line) {
        const fs = this.fs;
        fs.setNextReg(baseReg);

        if (exprs.length === 0) {
            if (numWanted > 0) {
                fs.reserveRegs(numWanted);
                fs.emit(OpCode.LOADNIL, baseReg, numWanted - 1, 0, line);
            }
            return;
        }

        // Kompilasi semua ekspresi kecuali yang terakhir (masing-masing 1 nilai)
        const fixedCount = Math.min(exprs.length - 1, numWanted);
        for (let i = 0; i < exprs.length - 1; i++) {
            if (i < numWanted) {
                const r = fs.allocReg();
                this._compileExpr(exprs[i], r);
            } else {
                // Ekspresi berlebih tetap dievaluasi untuk side-effect!
                const saved = fs.nextReg;
                const rTmp = fs.allocReg();
                this._compileExpr(exprs[i], rTmp);
                fs.nextReg = saved;
            }
        }

        const last = exprs[exprs.length - 1];
        const remaining = numWanted - (exprs.length - 1);

        if (remaining <= 0) {
            // Ekspresi terakhir berlebih -> evaluasi untuk side-effect lalu buang
            const saved = fs.nextReg;
            const rTmp = fs.allocReg();
            this._compileExpr(last, rTmp);
            fs.nextReg = saved;
            return;
        }

        if (remaining === 1) {
            const r = fs.allocReg();
            this._compileExpr(last, r);
            return;
        }

        // remaining > 1: jika last adalah multiret, minta tepat `remaining` hasil!
        const lastBase = baseReg + fixedCount;
        if (this._isMultiRet(last)) {
            fs.setNextReg(lastBase);
            this._compileExprMulti(last, lastBase, remaining);
            fs.setNextReg(baseReg + numWanted);
        } else {
            const r = fs.allocReg();
            this._compileExpr(last, r);
            const nilStart = baseReg + exprs.length;
            const nilCount = numWanted - exprs.length;
            fs.reserveRegs(nilCount);
            fs.emit(OpCode.LOADNIL, nilStart, nilCount - 1, 0, line);
        }
    }

    /**
     * Mengompilasi ekspresi multiret (`CallExpression`, `MethodCallExpression`, `VarargLiteral`)
     * dengan target `baseReg` dan jumlah hasil `numResults` (0 = semua / set top).
     */
    _compileExprMulti(node, baseReg, numResults) {
        const fs = this.fs;
        const line = this._line(node);

        if (node.type === NodeType.VarargLiteral) {
            if (!fs.proto.isVararg) {
                throw new LuauCompileError("cannot use '...' outside a vararg function", node.loc);
            }
            fs.setNextReg(Math.max(fs.nextReg, baseReg + Math.max(1, numResults)));
            fs.emit(OpCode.VARARG, baseReg, numResults === 0 ? 0 : numResults + 1, 0, line);
            return;
        }

        if (node.type === NodeType.CallExpression || node.type === NodeType.MethodCallExpression) {
            this._compileCallOrMethod(node, baseReg, numResults, false);
            return;
        }

        throw new LuauCompileError(`node '${node.type}' is not a multiret expression`, node.loc);
    }

    _compileCallOrMethod(node, baseReg, numResults, discardResults) {
        const fs = this.fs;
        const line = this._line(node);
        const cOperand = discardResults ? 1 : (numResults === 0 ? 0 : numResults + 1);

        if (node.type === NodeType.CallExpression) {
            fs.setNextReg(baseReg + 1);
            this._compileExpr(node.base, baseReg);

            const args = node.arguments;
            let bOperand = args.length + 1;

            for (let i = 0; i < args.length; i++) {
                const arg = args[i];
                const argReg = baseReg + 1 + i;
                fs.setNextReg(argReg);
                if (i === args.length - 1 && this._isMultiRet(arg)) {
                    this._compileExprMulti(arg, argReg, 0);
                    bOperand = 0;
                } else {
                    fs.allocReg();
                    this._compileExpr(arg, argReg);
                }
            }

            fs.emit(OpCode.CALL, baseReg, bOperand, cOperand, line);
            fs.setNextReg(baseReg + (discardResults ? 0 : Math.max(1, numResults)));
            return;
        }

        // MethodCallExpression: obj:method(args...)
        fs.setNextReg(baseReg + 2);
        const rObj = fs.allocReg();
        this._compileExpr(node.base, rObj);
        const kMethod = fs.addConstant(ConstantType.String, node.method.name);
        // SELF menempatkan `obj[method]` di baseReg dan `obj` di baseReg + 1
        fs.emit(OpCode.SELF, baseReg, rObj, kMethod, line);
        fs.setNextReg(baseReg + 2);

        const args = node.arguments;
        let bOperand = args.length + 2; // termasuk `self`

        for (let i = 0; i < args.length; i++) {
            const arg = args[i];
            const argReg = baseReg + 2 + i;
            fs.setNextReg(argReg);
            if (i === args.length - 1 && this._isMultiRet(arg)) {
                this._compileExprMulti(arg, argReg, 0);
                bOperand = 0;
            } else {
                fs.allocReg();
                this._compileExpr(arg, argReg);
            }
        }

        fs.emit(OpCode.CALL, baseReg, bOperand, cOperand, line);
        fs.setNextReg(baseReg + (discardResults ? 0 : Math.max(1, numResults)));
    }

    // -------------------------------------------------------------------------
    // Single-Value Expressions
    // -------------------------------------------------------------------------

    _compileExpr(node, destReg) {
        const fs = this.fs;
        const line = this._line(node);

        switch (node.type) {
            case NodeType.NilLiteral:
                fs.emit(OpCode.LOADNIL, destReg, 0, 0, line);
                return;

            case NodeType.BooleanLiteral:
                fs.emit(OpCode.LOADBOOL, destReg, node.value ? 1 : 0, 0, line);
                return;

            case NodeType.NumericLiteral: {
                const k = fs.addConstant(ConstantType.Number, node.value);
                fs.emit(OpCode.LOADK, destReg, k, 0, line);
                return;
            }

            case NodeType.StringLiteral: {
                const k = fs.addConstant(ConstantType.String, node.value);
                fs.emit(OpCode.LOADK, destReg, k, 0, line);
                return;
            }

            case NodeType.Identifier: {
                const resolved = this._resolveVar(node.name);
                this._emitLoadVar(resolved, destReg, line);
                return;
            }

            case NodeType.GroupExpression:
                // Parenthesized `(expr)` selalu menghasilkan tepat 1 nilai
                this._compileExpr(node.expression, destReg);
                return;

            case NodeType.TypeCastExpression:
                // Type cast `expr :: Type` dihapus saat runtime (type erasure)
                this._compileExpr(node.expression, destReg);
                return;

            case NodeType.VarargLiteral: {
                const saved = fs.nextReg;
                const rTmp = fs.allocReg();
                this._compileExprMulti(node, rTmp, 1);
                if (rTmp !== destReg) {
                    fs.emit(OpCode.MOVE, destReg, rTmp, 0, line);
                }
                fs.nextReg = saved;
                return;
            }

            case NodeType.CallExpression:
            case NodeType.MethodCallExpression: {
                const saved = fs.nextReg;
                const rCall = fs.allocReg();
                this._compileCallOrMethod(node, rCall, 1, false);
                if (rCall !== destReg) {
                    fs.emit(OpCode.MOVE, destReg, rCall, 0, line);
                }
                fs.nextReg = saved;
                return;
            }

            case NodeType.FunctionExpression: {
                const protoIdx = this._compileFunctionBody(node, '<anonymous>', false);
                fs.emit(OpCode.CLOSURE, destReg, protoIdx, 0, line);
                return;
            }

            case NodeType.MemberExpression: {
                const saved = fs.nextReg;
                const rBase = fs.allocReg();
                this._compileExpr(node.base, rBase);
                const kProp = fs.addConstant(ConstantType.String, node.identifier.name);
                fs.emit(OpCode.GETTABLEK, destReg, rBase, kProp, line);
                fs.nextReg = saved;
                return;
            }

            case NodeType.IndexExpression: {
                const saved = fs.nextReg;
                const rBase = fs.allocReg();
                this._compileExpr(node.base, rBase);
                const rKey = fs.allocReg();
                this._compileExpr(node.index, rKey);
                fs.emit(OpCode.GETTABLE, destReg, rBase, rKey, line);
                fs.nextReg = saved;
                return;
            }

            case NodeType.UnaryExpression: {
                const saved = fs.nextReg;
                const rArg = fs.allocReg();
                this._compileExpr(node.argument, rArg);
                const op = node.operator === '-'
                    ? OpCode.UNM
                    : node.operator === 'not'
                        ? OpCode.NOT
                        : OpCode.LEN;
                fs.emit(op, destReg, rArg, 0, line);
                fs.nextReg = saved;
                return;
            }

            case NodeType.LogicalExpression:
                this._compileLogicalExpr(node, destReg);
                return;

            case NodeType.BinaryExpression:
                this._compileBinaryExpr(node, destReg);
                return;

            case NodeType.IfExpression:
                this._compileIfExpression(node, destReg);
                return;

            case NodeType.InterpolatedStringExpression:
                this._compileInterpolatedString(node, destReg);
                return;

            case NodeType.TableConstructorExpression:
                this._compileTableConstructor(node, destReg);
                return;

            default:
                throw new LuauCompileError(`unsupported expression type '${node.type}'`, node.loc);
        }
    }

    _compileLogicalExpr(node, destReg) {
        const fs = this.fs;
        const line = this._line(node);

        this._compileExpr(node.left, destReg);
        const jSkip = node.operator === 'and'
            ? fs.emit(OpCode.JUMPIFNOT, destReg, 0, 0, line)
            : fs.emit(OpCode.JUMPIF, destReg, 0, 0, line);
        this._compileExpr(node.right, destReg);
        fs.patchJump(jSkip);
    }

    _compileBinaryExpr(node, destReg) {
        const fs = this.fs;
        const line = this._line(node);
        const saved = fs.nextReg;

        // Concat: flatten chain `a .. b .. c` menjadi satu instruksi CONCAT!
        if (node.operator === '..') {
            const parts = [];
            const flatten = (n) => {
                if (n.type === NodeType.BinaryExpression && n.operator === '..') {
                    flatten(n.left);
                    flatten(n.right);
                } else {
                    parts.push(n);
                }
            };
            flatten(node);

            const base = fs.nextReg;
            for (const part of parts) {
                const r = fs.allocReg();
                this._compileExpr(part, r);
            }
            fs.emit(OpCode.CONCAT, destReg, base, base + parts.length - 1, line);
            fs.nextReg = saved;
            return;
        }

        const rLeft = fs.allocReg();
        this._compileExpr(node.left, rLeft);
        const rRight = fs.allocReg();
        this._compileExpr(node.right, rRight);

        // `>` dan `>=` diturunkan dengan menukar operand ke `<` dan `<=` (sesuai semantik Lua/Luau + NaN)
        if (node.operator === '>') {
            fs.emit(OpCode.LT, destReg, rRight, rLeft, line);
        } else if (node.operator === '>=') {
            fs.emit(OpCode.LE, destReg, rRight, rLeft, line);
        } else {
            const op = BINOP_TO_OPCODE[node.operator];
            if (op === undefined) {
                throw new LuauCompileError(`unsupported binary operator '${node.operator}'`, node.loc);
            }
            fs.emit(op, destReg, rLeft, rRight, line);
        }

        fs.nextReg = saved;
    }

    _compileIfExpression(node, destReg) {
        const fs = this.fs;
        const endJumps = [];

        // If utama
        {
            const saved = fs.nextReg;
            const rCond = fs.allocReg();
            this._compileExpr(node.test, rCond);
            const jFalse = fs.emit(OpCode.JUMPIFNOT, rCond, 0, 0, this._line(node));
            fs.nextReg = saved;

            this._compileExpr(node.consequent, destReg);
            endJumps.push(fs.emit(OpCode.JMP, 0, 0, 0));
            fs.patchJump(jFalse);
        }

        // Elseif clauses
        for (const clause of node.elseifs) {
            const saved = fs.nextReg;
            const rCond = fs.allocReg();
            this._compileExpr(clause.test, rCond);
            const jFalse = fs.emit(OpCode.JUMPIFNOT, rCond, 0, 0, this._line(clause));
            fs.nextReg = saved;

            this._compileExpr(clause.value, destReg);
            endJumps.push(fs.emit(OpCode.JMP, 0, 0, 0));
            fs.patchJump(jFalse);
        }

        // Else (wajib ada di Luau if-expression)
        this._compileExpr(node.alternate, destReg);

        for (const j of endJumps) {
            fs.patchJump(j);
        }
    }

    _compileInterpolatedString(node, destReg) {
        const fs = this.fs;
        const line = this._line(node);

        if (node.expressions.length === 0) {
            const k = fs.addConstant(ConstantType.String, node.parts[0] ?? '');
            fs.emit(OpCode.LOADK, destReg, k, 0, line);
            return;
        }

        const saved = fs.nextReg;
        const base = fs.nextReg;
        let count = 0;

        for (let i = 0; i < node.parts.length; i++) {
            const literalPart = node.parts[i];
            if (literalPart.length > 0) {
                const r = fs.allocReg();
                const k = fs.addConstant(ConstantType.String, literalPart);
                fs.emit(OpCode.LOADK, r, k, 0, line);
                count++;
            }
            if (i < node.expressions.length) {
                const r = fs.allocReg();
                this._compileExpr(node.expressions[i], r);
                fs.emit(OpCode.TOSTRING, r, r, 0, line);
                count++;
            }
        }

        if (count === 1) {
            if (base !== destReg) {
                fs.emit(OpCode.MOVE, destReg, base, 0, line);
            }
        } else {
            fs.emit(OpCode.CONCAT, destReg, base, base + count - 1, line);
        }

        fs.nextReg = saved;
    }

    _compileTableConstructor(node, destReg) {
        const fs = this.fs;
        const line = this._line(node);
        const saved = fs.nextReg;

        let arrayHint = 0;
        let hashHint = 0;
        for (const f of node.fields) {
            if (f.type === NodeType.TableValue) arrayHint++;
            else hashHint++;
        }

        // Selalu alokasikan tabel di register temp baru agar slot array rTable+1.. tidak bentrok
        const rTable = fs.allocReg();
        fs.emit(OpCode.NEWTABLE, rTable, arrayHint, hashHint, line);

        let pending = 0;
        let arrayOffset = 0;
        let lastWasMultiRet = false;

        const flushArray = () => {
            if (pending === 0) return;
            fs.emit(OpCode.SETLIST, rTable, pending, arrayOffset, line);
            arrayOffset += pending;
            pending = 0;
            fs.setNextReg(rTable + 1);
        };

        for (let i = 0; i < node.fields.length; i++) {
            const field = node.fields[i];
            const isLast = i === node.fields.length - 1;

            if (field.type === NodeType.TableValue) {
                if (isLast && this._isMultiRet(field.value)) {
                    const rSlot = fs.allocReg();
                    this._compileExprMulti(field.value, rSlot, 0);
                    fs.emit(OpCode.SETLIST, rTable, 0, arrayOffset, line);
                    pending = 0;
                    lastWasMultiRet = true;
                } else {
                    const rSlot = fs.allocReg();
                    this._compileExpr(field.value, rSlot);
                    pending++;
                    if (pending >= FIELDS_PER_FLUSH) {
                        flushArray();
                    }
                }
            } else if (field.type === NodeType.TableKeyString) {
                const tempStart = fs.nextReg;
                const rVal = fs.allocReg();
                this._compileExpr(field.value, rVal);
                const kKey = fs.addConstant(ConstantType.String, field.key.name);
                fs.emit(OpCode.SETTABLEK, rTable, kKey, rVal, line);
                fs.setNextReg(tempStart);
            } else if (field.type === NodeType.TableKey) {
                const tempStart = fs.nextReg;
                const rKey = fs.allocReg();
                this._compileExpr(field.key, rKey);
                const rVal = fs.allocReg();
                this._compileExpr(field.value, rVal);
                fs.emit(OpCode.SETTABLE, rTable, rKey, rVal, line);
                fs.setNextReg(tempStart);
            }
        }

        if (!lastWasMultiRet) {
            flushArray();
        }

        if (rTable !== destReg) {
            fs.emit(OpCode.MOVE, destReg, rTable, 0, line);
        }
        fs.nextReg = saved;
    }

    // -------------------------------------------------------------------------
    // Variable Load / Store Emitters
    // -------------------------------------------------------------------------

    _emitLoadVar(resolved, destReg, line) {
        const fs = this.fs;
        if (resolved.kind === 'local') {
            if (resolved.reg !== destReg) {
                fs.emit(OpCode.MOVE, destReg, resolved.reg, 0, line);
            }
        } else if (resolved.kind === 'upvalue') {
            fs.emit(OpCode.GETUPVAL, destReg, resolved.index, 0, line);
        } else {
            const kName = fs.addConstant(ConstantType.String, resolved.name);
            fs.emit(OpCode.GETGLOBAL, destReg, kName, 0, line);
        }
    }

    _emitStoreVar(resolved, srcReg, line) {
        const fs = this.fs;
        if (resolved.kind === 'local') {
            if (resolved.reg !== srcReg) {
                fs.emit(OpCode.MOVE, resolved.reg, srcReg, 0, line);
            }
        } else if (resolved.kind === 'upvalue') {
            fs.emit(OpCode.SETUPVAL, srcReg, resolved.index, 0, line);
        } else {
            const kName = fs.addConstant(ConstantType.String, resolved.name);
            fs.emit(OpCode.SETGLOBAL, srcReg, kName, 0, line);
        }
    }
}

/**
 * Helper singkat untuk langsung mengompilasi source code atau AST Luau ke Bytecode Proto.
 * @param {string | object} input
 * @param {{ chunkName?: string }} [options]
 */
export function compile(input, options = {}) {
    return new LuauCompiler(options).compile(input);
}
