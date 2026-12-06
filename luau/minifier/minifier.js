// src/luau/minifier/minifier.js
// Luau Source & VM Minifier berbasis Token (Tahap 1 Lexer) + Scope-Aware AST Renamer (Tahap 2 Parser).
// Menghapus komentar & spasi berlebih secara aman pada batas leksikal Luau/Lua,
// menghapus semicolon yang tidak perlu, serta memperpendek nama variabel lokal secara scope-aware.

import { tokenize, TokenType } from '../lexer/index.js';
import { parse, NodeType } from '../parser/index.js';

const RESERVED_AND_PINNED = new Set([
    // Reserved Lua/Luau keywords
    'and', 'break', 'do', 'else', 'elseif', 'end', 'false', 'for', 'function',
    'if', 'in', 'local', 'nil', 'not', 'or', 'repeat', 'return', 'then',
    'true', 'until', 'while',
    // Contextual Luau keywords & implicit/environment identifiers (jangan dipakai sebagai target rename)
    'self', 'continue', 'type', 'export', 'typeof', '_ENV', '_G',
]);

const FIRST_ID_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_';
const NEXT_ID_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_';

const TWO_CHAR_OP_PREFIXES = new Set([
    '==', '~=', '<=', '>=', '..', '::', '//', '->',
    '+=', '-=', '*=', '/=', '%=', '^=', '--', '[[',
]);

function isWordChar(ch) {
    if (!ch) return false;
    const code = ch.charCodeAt(0);
    return (
        (code >= 48 && code <= 57) ||  // 0-9
        (code >= 65 && code <= 90) ||  // A-Z
        (code >= 97 && code <= 122) || // a-z
        code === 95                    // _
    );
}

function indexToShortName(idx) {
    const firstLen = FIRST_ID_CHARS.length;
    if (idx < firstLen) {
        return FIRST_ID_CHARS[idx];
    }
    let n = idx - firstLen;
    let out = FIRST_ID_CHARS[n % firstLen];
    n = Math.floor(n / firstLen);
    const nextLen = NEXT_ID_CHARS.length;
    do {
        out += NEXT_ID_CHARS[n % nextLen];
        n = Math.floor(n / nextLen) - 1;
    } while (n >= 0);
    return out;
}

class Scope {
    constructor(parent = null) {
        this.parent = parent;
        this.bindings = new Map(); // active name -> BindingInfo
        this.allDeclared = [];     // semua BindingInfo yang dideklarasikan di scope ini
        this.children = [];
        if (parent) parent.children.push(this);
    }

    declare(name, declOffset, isPinned = false) {
        const info = {
            name,
            declOffset,
            refOffsets: [],
            isPinned,
            scope: this,
        };
        this.bindings.set(name, info);
        this.allDeclared.push(info);
        return info;
    }

    resolve(name) {
        let cur = this;
        while (cur) {
            const found = cur.bindings.get(name);
            if (found) return found;
            cur = cur.parent;
        }
        return null;
    }
}

/**
 * Melakukan analisis scope leksikal penuh pada AST Luau dan menghasilkan peta
 * `tokenStartOffset -> newShortName` untuk semua variabel lokal & parameter.
 */
function buildLocalRenameMap(ast, options = {}) {
    const preserveNames = new Set(options.preserveNames || []);
    const rootScope = new Scope(null);
    const freeGlobals = new Set();

    function visitType(typeNode, scope) {
        if (!typeNode || typeof typeNode !== 'object') return;
        switch (typeNode.type) {
            case NodeType.TypeTypeof:
                visitExpr(typeNode.expression, scope);
                break;
            case NodeType.TypeUnion:
            case NodeType.TypeIntersection:
                for (const t of typeNode.types || []) visitType(t, scope);
                break;
            case NodeType.TypeOptional:
                visitType(typeNode.inner, scope);
                break;
            case NodeType.TypeReference:
                for (const arg of typeNode.typeArgs || []) visitType(arg, scope);
                break;
            case NodeType.TypeTable:
                for (const prop of typeNode.properties || []) {
                    if (prop.type === NodeType.TypeTableIndexer) {
                        visitType(prop.keyType, scope);
                        visitType(prop.valueType, scope);
                    } else {
                        visitType(prop.valueType, scope);
                    }
                }
                break;
            case NodeType.TypeFunction:
                for (const p of typeNode.params || []) visitType(p.typeAnnotation || p, scope);
                visitType(typeNode.varargType, scope);
                visitType(typeNode.returnType, scope);
                break;
            case NodeType.TypePack:
                for (const t of typeNode.types || []) visitType(t, scope);
                visitType(typeNode.tail, scope);
                break;
            case NodeType.TypeVariadic:
                visitType(typeNode.inner, scope);
                break;
            default:
                break;
        }
    }

    function declareBinding(binding, scope) {
        if (!binding) return;
        visitType(binding.typeAnnotation, scope);
        const offset = binding.loc ? binding.loc.start.offset : -1;
        const pinned = preserveNames.has(binding.name) || RESERVED_AND_PINNED.has(binding.name);
        scope.declare(binding.name, offset, pinned);
    }

    function visitFunctionBody(node, parentScope, isMethod) {
        const fnScope = new Scope(parentScope);
        if (isMethod) {
            fnScope.declare('self', -1, true);
        }
        for (const param of node.params || []) {
            declareBinding(param, fnScope);
        }
        visitType(node.varargType, fnScope);
        visitType(node.returnType, fnScope);
        visitBlock(node.body || [], fnScope);
    }

    function visitBlock(statements, scope) {
        for (const stmt of statements) {
            visitStatement(stmt, scope);
        }
    }

    function visitStatement(stmt, scope) {
        if (!stmt) return;
        switch (stmt.type) {
            case NodeType.LocalStatement:
                // RHS dievaluasi SEBELUM local baru masuk ke scope (`local x = x + 1`)
                for (const initExpr of stmt.init || []) {
                    visitExpr(initExpr, scope);
                }
                for (const binding of stmt.variables || []) {
                    declareBinding(binding, scope);
                }
                break;

            case NodeType.AssignmentStatement:
                for (const target of stmt.targets || []) visitExpr(target, scope);
                for (const val of stmt.values || []) visitExpr(val, scope);
                break;

            case NodeType.CompoundAssignmentStatement:
                visitExpr(stmt.target, scope);
                visitExpr(stmt.value, scope);
                break;

            case NodeType.CallStatement:
                visitExpr(stmt.expression, scope);
                break;

            case NodeType.FunctionDeclaration:
                if (stmt.isLocal) {
                    const id = stmt.identifier;
                    const offset = id && id.loc ? id.loc.start.offset : -1;
                    const pinned = preserveNames.has(id.name) || RESERVED_AND_PINNED.has(id.name);
                    // Aktifkan nama fungsi sebelum body agar rekursi ter-resolve
                    scope.declare(id.name, offset, pinned);
                    visitFunctionBody(stmt, scope, false);
                } else {
                    visitExpr(stmt.identifier, scope);
                    visitFunctionBody(stmt, scope, Boolean(stmt.isMethod));
                }
                break;

            case NodeType.IfStatement: {
                visitExpr(stmt.test, scope);
                visitBlock(stmt.consequent || [], new Scope(scope));
                for (const clause of stmt.elseifs || []) {
                    visitExpr(clause.test, scope);
                    visitBlock(clause.body || [], new Scope(scope));
                }
                if (stmt.alternate) {
                    visitBlock(stmt.alternate, new Scope(scope));
                }
                break;
            }

            case NodeType.WhileStatement:
                visitExpr(stmt.test, scope);
                visitBlock(stmt.body || [], new Scope(scope));
                break;

            case NodeType.RepeatStatement: {
                // Kondisi `until` dapat mengakses local yang dideklarasikan di dalam body `repeat`!
                const repScope = new Scope(scope);
                visitBlock(stmt.body || [], repScope);
                visitExpr(stmt.test, repScope);
                break;
            }

            case NodeType.DoStatement:
                visitBlock(stmt.body || [], new Scope(scope));
                break;

            case NodeType.ForNumericStatement: {
                visitExpr(stmt.start, scope);
                visitExpr(stmt.end, scope);
                if (stmt.step) visitExpr(stmt.step, scope);
                const loopScope = new Scope(scope);
                declareBinding(stmt.variable, loopScope);
                visitBlock(stmt.body || [], loopScope);
                break;
            }

            case NodeType.ForGenericStatement: {
                for (const iter of stmt.iterators || []) visitExpr(iter, scope);
                const loopScope = new Scope(scope);
                for (const v of stmt.variables || []) {
                    declareBinding(v, loopScope);
                }
                visitBlock(stmt.body || [], loopScope);
                break;
            }

            case NodeType.ReturnStatement:
                for (const val of stmt.values || []) visitExpr(val, scope);
                break;

            case NodeType.TypeAliasStatement:
                visitType(stmt.typeAnnotation, scope);
                break;

            case NodeType.BreakStatement:
            case NodeType.ContinueStatement:
                break;

            default:
                break;
        }
    }

    function visitExpr(node, scope) {
        if (!node) return;
        switch (node.type) {
            case NodeType.Identifier: {
                const resolved = scope.resolve(node.name);
                if (resolved) {
                    if (node.loc) resolved.refOffsets.push(node.loc.start.offset);
                } else {
                    freeGlobals.add(node.name);
                }
                break;
            }

            case NodeType.MemberExpression:
                // Hanya visit `base`; jangan pernah rename nama field `.identifier`!
                visitExpr(node.base, scope);
                break;

            case NodeType.IndexExpression:
                visitExpr(node.base, scope);
                visitExpr(node.index, scope);
                break;

            case NodeType.CallExpression:
                visitExpr(node.base, scope);
                for (const arg of node.arguments || []) visitExpr(arg, scope);
                break;

            case NodeType.MethodCallExpression:
                // Jangan pernah rename nama method `:method`!
                visitExpr(node.base, scope);
                for (const arg of node.arguments || []) visitExpr(arg, scope);
                break;

            case NodeType.FunctionExpression:
                visitFunctionBody(node, scope, false);
                break;

            case NodeType.TableConstructorExpression:
                for (const field of node.fields || []) {
                    if (field.type === NodeType.TableValue) {
                        visitExpr(field.value, scope);
                    } else if (field.type === NodeType.TableKeyString) {
                        visitExpr(field.value, scope);
                    } else if (field.type === NodeType.TableKey) {
                        visitExpr(field.key, scope);
                        visitExpr(field.value, scope);
                    }
                }
                break;

            case NodeType.UnaryExpression:
                visitExpr(node.argument, scope);
                break;

            case NodeType.BinaryExpression:
            case NodeType.LogicalExpression:
                visitExpr(node.left, scope);
                visitExpr(node.right, scope);
                break;

            case NodeType.GroupExpression:
                visitExpr(node.expression, scope);
                break;

            case NodeType.TypeCastExpression:
                visitExpr(node.expression, scope);
                visitType(node.typeAnnotation, scope);
                break;

            case NodeType.IfExpression:
                visitExpr(node.test, scope);
                visitExpr(node.consequent, scope);
                for (const clause of node.elseifs || []) {
                    visitExpr(clause.test, scope);
                    visitExpr(clause.value, scope);
                }
                visitExpr(node.alternate, scope);
                break;

            case NodeType.InterpolatedStringExpression:
                for (const expr of node.expressions || []) visitExpr(expr, scope);
                break;

            case NodeType.NumericLiteral:
            case NodeType.StringLiteral:
            case NodeType.BooleanLiteral:
            case NodeType.NilLiteral:
            case NodeType.VarargLiteral:
                break;

            default:
                break;
        }
    }

    visitBlock(ast.body || [], rootScope);

    // Pass B: Alokasi nama terpendek per scope tanpa bentrok dengan global maupun ancestor
    const renameMap = new Map();
    let localsRenamed = 0;

    function assignScope(scope, inheritedNames) {
        const usedInScope = new Set(inheritedNames);
        // Pinned bindings mempertahankan nama aslinya
        for (const info of scope.allDeclared) {
            if (info.isPinned) {
                usedInScope.add(info.name);
            }
        }

        // Prioritaskan variabel yang paling sering dirujuk agar mendapat nama 1 huruf (a, b, c...)
        const candidates = scope.allDeclared
            .filter((info) => !info.isPinned)
            .sort((x, y) => y.refOffsets.length - x.refOffsets.length);

        let nameIdx = 0;
        for (const info of candidates) {
            let shortName;
            while (true) {
                shortName = indexToShortName(nameIdx++);
                if (
                    !RESERVED_AND_PINNED.has(shortName) &&
                    !freeGlobals.has(shortName) &&
                    !preserveNames.has(shortName) &&
                    !usedInScope.has(shortName)
                ) {
                    break;
                }
            }
            usedInScope.add(shortName);
            if (info.declOffset >= 0) {
                renameMap.set(info.declOffset, shortName);
            }
            for (const refOff of info.refOffsets) {
                renameMap.set(refOff, shortName);
            }
            if (shortName !== info.name) {
                localsRenamed++;
            }
        }

        for (const child of scope.children) {
            assignScope(child, usedInScope);
        }
    }

    assignScope(rootScope, new Set());
    return { renameMap, localsRenamed };
}

/**
 * Menentukan apakah dua token bersebelahan wajib dipisahkan 1 spasi agar
 * Luau/Lua lexer tidak menggabungkannya secara salah.
 */
function needsSpace(prevTok, prevText, currTok, currText) {
    if (!prevTok || !prevText || !currText) return false;

    const prevLast = prevText[prevText.length - 1];
    const currFirst = currText[0];

    // 1. Word-like + Word-like (keyword, identifier, boolean, nil, number)
    if (isWordChar(prevLast) && isWordChar(currFirst)) {
        return true;
    }

    // 2. Number diikuti `.` / `..` / `...` (mis. `1 .. "a"` agar tidak jadi `1.."a"`)
    if (prevTok.type === TokenType.Number && currFirst === '.') {
        return true;
    }

    // 3. `.` / `..` diikuti `.` atau digit (mencegah `.` + `.` -> `..` atau `.` + `5` -> `.5`)
    if (prevLast === '.' && (currFirst === '.' || (currFirst >= '0' && currFirst <= '9'))) {
        return true;
    }

    // 4. `-` diikuti `-` (mencegah `a - -b` menjadi komentar `a--b`!)
    if (prevLast === '-' && currFirst === '-') {
        return true;
    }

    // 5. `[` diikuti `[` atau `=` (mencegah `t[ [[s]] ]` menjadi long string `[[[`!)
    if (prevText === '[' && (currFirst === '[' || currFirst === '=')) {
        return true;
    }

    // 6. Kombinasi operator 2-karakter ambigu (selain string literal)
    const prevIsStr = prevTok.type === TokenType.String ||
        prevTok.type === TokenType.InterpStringSimple ||
        prevTok.type === TokenType.InterpStringBegin ||
        prevTok.type === TokenType.InterpStringMid ||
        prevTok.type === TokenType.InterpStringEnd;
    const currIsStr = currTok.type === TokenType.String ||
        currTok.type === TokenType.InterpStringSimple ||
        currTok.type === TokenType.InterpStringBegin ||
        currTok.type === TokenType.InterpStringMid ||
        currTok.type === TokenType.InterpStringEnd;

    if (!prevIsStr && !currIsStr && TWO_CHAR_OP_PREFIXES.has(prevLast + currFirst)) {
        return true;
    }

    return false;
}

/**
 * Melakukan minifikasi penuh pada kode sumber Luau.
 * @param {string} source - Kode sumber Luau
 * @param {object} [options]
 * @param {boolean} [options.renameLocals=true] - Perpendek nama variabel lokal & parameter secara scope-aware
 * @param {boolean} [options.removeSemicolons=true] - Hapus semicolon yang aman dihapus
 * @param {boolean} [options.preserveLines=false] - Pertahankan pemisahan baris jika true (default 1 baris)
 * @param {string[]} [options.preserveNames] - Daftar nama lokal yang tidak boleh di-rename
 * @returns {{ code: string, stats: { originalSize: number, minifiedSize: number, savedBytes: number, ratio: number, localsRenamed: number, tokenCount: number } }}
 */
export function minifyLuau(source, options = {}) {
    const renameLocals = options.renameLocals !== undefined ? Boolean(options.renameLocals) : true;
    const removeSemicolons = options.removeSemicolons !== undefined ? Boolean(options.removeSemicolons) : true;
    const preserveLines = Boolean(options.preserveLines);

    const rawTokens = tokenize(source);
    const tokens = rawTokens.filter((t) => t.type !== TokenType.EOF);

    let renameMap = new Map();
    let localsRenamed = 0;

    if (renameLocals && tokens.length > 0) {
        const ast = parse(rawTokens, source);
        const res = buildLocalRenameMap(ast, options);
        renameMap = res.renameMap;
        localsRenamed = res.localsRenamed;
    }

    const parts = [];
    let prevTok = null;
    let prevText = '';
    let emittedTokens = 0;

    for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        const nextTok = i + 1 < tokens.length ? tokens[i + 1] : null;

        // Hapus semicolon berlebih kecuali saat diikuti `(` (mencegah statement merge ambigu)
        if (removeSemicolons && tok.type === TokenType.Semicolon) {
            if (!nextTok || nextTok.type !== TokenType.LParen) {
                continue;
            }
        }

        const text = (tok.type === TokenType.Identifier && tok.loc && renameMap.has(tok.loc.start.offset))
            ? renameMap.get(tok.loc.start.offset)
            : tok.raw;

        if (prevTok) {
            if (preserveLines && tok.loc.start.line > prevTok.loc.end.line) {
                parts.push('\n');
            } else if (needsSpace(prevTok, prevText, tok, text)) {
                parts.push(' ');
            }
        }

        parts.push(text);
        prevTok = tok;
        prevText = text;
        emittedTokens++;
    }

    const code = parts.join('');
    const originalSize = source.length;
    const minifiedSize = code.length;
    const savedBytes = Math.max(0, originalSize - minifiedSize);
    const ratio = originalSize > 0 ? Number(((minifiedSize / originalSize) * 100).toFixed(1)) : 100;

    return {
        code,
        stats: {
            originalSize,
            minifiedSize,
            savedBytes,
            ratio,
            localsRenamed,
            tokenCount: emittedTokens,
        },
    };
}
