// src/luau/parser/parser.js
// Tahap 2: Luau Recursive-Descent + Pratt Parser
// Menghasilkan AST lengkap untuk spesifikasi Luau (Roblox / standalone Luau).

import { tokenize, TokenType, COMPOUND_ASSIGN_TOKENS } from '../lexer/index.js';
import { NodeType, LuauParseError, makeLoc } from './ast.js';

const BINARY_OPS = Object.freeze({
    // Logical
    'or':  { prec: 1, rightAssoc: false, logical: true },
    'and': { prec: 2, rightAssoc: false, logical: true },
    // Relational
    '==':  { prec: 3, rightAssoc: false, logical: false },
    '~=':  { prec: 3, rightAssoc: false, logical: false },
    '<':   { prec: 3, rightAssoc: false, logical: false },
    '<=':  { prec: 3, rightAssoc: false, logical: false },
    '>':   { prec: 3, rightAssoc: false, logical: false },
    '>=':  { prec: 3, rightAssoc: false, logical: false },
    // Concat (right-associative)
    '..':  { prec: 4, rightAssoc: true,  logical: false },
    // Additive
    '+':   { prec: 5, rightAssoc: false, logical: false },
    '-':   { prec: 5, rightAssoc: false, logical: false },
    // Multiplicative
    '*':   { prec: 6, rightAssoc: false, logical: false },
    '/':   { prec: 6, rightAssoc: false, logical: false },
    '//':  { prec: 6, rightAssoc: false, logical: false },
    '%':   { prec: 6, rightAssoc: false, logical: false },
    // Power (right-associative, binds tighter than unary!)
    '^':   { prec: 8, rightAssoc: true,  logical: false },
});

const UNARY_PREC = 7;

const BLOCK_TERMINATOR_KEYWORDS = new Set(['end', 'else', 'elseif', 'until']);

const CONTINUE_NON_STMT_FOLLOW = new Set([
    TokenType.LParen,
    TokenType.LBrace,
    TokenType.String,
    TokenType.Dot,
    TokenType.Colon,
    TokenType.LBracket,
    TokenType.Equal,
    TokenType.Comma,
    ...COMPOUND_ASSIGN_TOKENS,
]);

export class LuauParser {
    /**
     * @param {string | Array<object>} input - Kode sumber Luau atau array token dari LuauLexer
     * @param {string} [source=''] - Kode sumber asli (untuk format pesan error)
     */
    constructor(input, source = '') {
        if (typeof input === 'string') {
            this.source = input;
            this.tokens = tokenize(input);
        } else if (Array.isArray(input)) {
            this.source = source;
            this.tokens = input;
        } else {
            throw new TypeError('LuauParser expects a source string or a token array');
        }
        this.pos = 0;
    }

    // -------------------------------------------------------------------------
    // Token Stream Helpers
    // -------------------------------------------------------------------------

    _peek(delta = 0) {
        const idx = this.pos + delta;
        if (idx >= this.tokens.length) {
            return this.tokens[this.tokens.length - 1];
        }
        return this.tokens[idx];
    }

    _current() {
        return this._peek(0);
    }

    _previous() {
        return this.tokens[Math.max(0, this.pos - 1)];
    }

    _advance() {
        const tok = this._current();
        if (tok.type !== TokenType.EOF) {
            this.pos++;
        }
        return tok;
    }

    _check(type, value) {
        const tok = this._current();
        if (tok.type !== type) return false;
        if (value !== undefined && tok.value !== value) return false;
        return true;
    }

    _checkKeyword(kw) {
        return this._check(TokenType.Keyword, kw);
    }

    _checkIdent(name) {
        return this._check(TokenType.Identifier, name);
    }

    _match(type, value) {
        if (this._check(type, value)) {
            return this._advance();
        }
        return null;
    }

    _matchKeyword(kw) {
        return this._match(TokenType.Keyword, kw);
    }

    _expect(type, value, message) {
        if (this._check(type, value)) {
            return this._advance();
        }
        const tok = this._current();
        const expected = value !== undefined ? `'${value}'` : type;
        const got = tok.type === TokenType.EOF ? '<eof>' : `'${tok.raw || tok.value}'`;
        throw this._error(message || `expected ${expected}, got ${got}`, tok.loc.start);
    }

    _expectKeyword(kw) {
        return this._expect(TokenType.Keyword, kw, `expected '${kw}'`);
    }

    _error(message, pos = this._current().loc.start) {
        return new LuauParseError(message, pos, this.source);
    }

    _isBlockTerminator() {
        const tok = this._current();
        if (tok.type === TokenType.EOF) return true;
        if (tok.type === TokenType.Keyword && BLOCK_TERMINATOR_KEYWORDS.has(tok.value)) {
            return true;
        }
        return false;
    }

    // -------------------------------------------------------------------------
    // Entry Point
    // -------------------------------------------------------------------------

    parse() {
        const startLoc = this._current().loc;
        const body = this._parseBlock();
        if (!this._check(TokenType.EOF)) {
            const tok = this._current();
            throw this._error(`unexpected token '${tok.raw || tok.value}'`, tok.loc.start);
        }
        const endLoc = this._current().loc;
        return {
            type: NodeType.Chunk,
            body,
            loc: makeLoc(startLoc, endLoc),
        };
    }

    // -------------------------------------------------------------------------
    // Block & Statements
    // -------------------------------------------------------------------------

    _parseBlock() {
        const statements = [];

        while (!this._isBlockTerminator()) {
            // Lewati titik koma kosong
            while (this._match(TokenType.Semicolon)) { /* skip */ }
            if (this._isBlockTerminator()) break;

            const stmt = this._parseStatement();
            statements.push(stmt);

            // Konsumsi titik koma opsional setelah statement
            while (this._match(TokenType.Semicolon)) { /* skip */ }

            // Di Luau, return / break / continue harus menjadi statement terakhir di blok
            if (
                stmt.type === NodeType.ReturnStatement ||
                stmt.type === NodeType.BreakStatement ||
                stmt.type === NodeType.ContinueStatement
            ) {
                if (!this._isBlockTerminator()) {
                    throw this._error(
                        `expected end of block after '${stmt.type === NodeType.ReturnStatement ? 'return' : stmt.type === NodeType.BreakStatement ? 'break' : 'continue'}'`,
                        this._current().loc.start
                    );
                }
                break;
            }
        }

        return statements;
    }

    _parseStatement() {
        const tok = this._current();

        // Attributes: @native, @checked, @[...] -> harus diikuti function / local function
        if (tok.type === TokenType.At) {
            const attributes = this._parseAttributes();
            if (this._checkKeyword('local')) {
                const localTok = this._advance();
                if (!this._checkKeyword('function')) {
                    throw this._error("attributes can only be applied to functions", this._current().loc.start);
                }
                return this._parseLocalFunction(localTok.loc, attributes);
            }
            if (this._checkKeyword('function')) {
                return this._parseFunctionDeclaration(attributes);
            }
            throw this._error("expected 'function' or 'local function' after attributes", this._current().loc.start);
        }

        if (tok.type === TokenType.Keyword) {
            switch (tok.value) {
                case 'local':    return this._parseLocalStatement();
                case 'function': return this._parseFunctionDeclaration([]);
                case 'if':       return this._parseIfStatement();
                case 'while':    return this._parseWhileStatement();
                case 'repeat':   return this._parseRepeatStatement();
                case 'do':       return this._parseDoStatement();
                case 'for':      return this._parseForStatement();
                case 'return':   return this._parseReturnStatement();
                case 'break':    return this._parseBreakStatement();
                default:
                    throw this._error(`unexpected keyword '${tok.value}'`, tok.loc.start);
            }
        }

        // Contextual keyword: `continue`
        if (this._checkIdent('continue') && !CONTINUE_NON_STMT_FOLLOW.has(this._peek(1).type)) {
            const contTok = this._advance();
            return {
                type: NodeType.ContinueStatement,
                loc: contTok.loc,
            };
        }

        // Contextual keyword: `export type Name... = ...`
        if (
            this._checkIdent('export') &&
            this._peek(1).type === TokenType.Identifier &&
            this._peek(1).value === 'type' &&
            this._peek(2).type === TokenType.Identifier
        ) {
            const exportTok = this._advance();
            return this._parseTypeAliasStatement(true, exportTok.loc);
        }

        // Contextual keyword: `type Name... = ...`
        if (
            this._checkIdent('type') &&
            this._peek(1).type === TokenType.Identifier &&
            (this._peek(2).type === TokenType.Equal || this._peek(2).type === TokenType.Less)
        ) {
            return this._parseTypeAliasStatement(false, tok.loc);
        }

        // Assignment, Compound Assignment, atau Function Call statement
        return this._parseExprStatement();
    }

    _parseAttributes() {
        const attributes = [];
        while (this._check(TokenType.At)) {
            const atTok = this._advance();
            if (this._match(TokenType.LBracket)) {
                // Parameterized attribute list: @[native, deprecated { use = "foo" }]
                while (!this._check(TokenType.RBracket) && !this._check(TokenType.EOF)) {
                    const nameTok = this._expect(TokenType.Identifier, undefined, 'expected attribute name');
                    const args = [];
                    if (this._check(TokenType.LParen) || this._check(TokenType.LBrace) || this._check(TokenType.String)) {
                        args.push(...this._parseCallArguments());
                    }
                    attributes.push({
                        type: NodeType.Attribute,
                        name: nameTok.value,
                        args,
                        loc: makeLoc(atTok.loc, this._previous().loc),
                    });
                    if (!this._match(TokenType.Comma)) break;
                }
                this._expect(TokenType.RBracket);
            } else {
                const nameTok = this._expect(TokenType.Identifier, undefined, 'expected attribute name after @');
                attributes.push({
                    type: NodeType.Attribute,
                    name: nameTok.value,
                    args: [],
                    loc: makeLoc(atTok.loc, nameTok.loc),
                });
            }
        }
        return attributes;
    }

    _parseLocalStatement() {
        const localTok = this._expectKeyword('local');

        if (this._checkKeyword('function')) {
            return this._parseLocalFunction(localTok.loc, []);
        }

        const variables = [];
        do {
            variables.push(this._parseBinding());
        } while (this._match(TokenType.Comma));

        const init = [];
        if (this._match(TokenType.Equal)) {
            do {
                init.push(this._parseExpression());
            } while (this._match(TokenType.Comma));
        }

        return {
            type: NodeType.LocalStatement,
            variables,
            init,
            loc: makeLoc(localTok.loc, this._previous().loc),
        };
    }

    _parseBinding() {
        const nameTok = this._expect(TokenType.Identifier, undefined, 'expected variable name');
        let typeAnnotation = null;
        if (this._match(TokenType.Colon)) {
            typeAnnotation = this._parseType();
        }
        return {
            type: NodeType.Binding,
            name: nameTok.value,
            typeAnnotation,
            loc: makeLoc(nameTok.loc, this._previous().loc),
        };
    }

    _parseLocalFunction(startLoc, attributes) {
        this._expectKeyword('function');
        const nameTok = this._expect(TokenType.Identifier, undefined, 'expected function name');
        const identifier = {
            type: NodeType.Identifier,
            name: nameTok.value,
            loc: nameTok.loc,
        };
        const fnBody = this._parseFunctionBody();
        return {
            type: NodeType.FunctionDeclaration,
            isLocal: true,
            isMethod: false,
            attributes,
            identifier,
            generics: fnBody.generics,
            params: fnBody.params,
            vararg: fnBody.vararg,
            varargType: fnBody.varargType,
            returnType: fnBody.returnType,
            body: fnBody.body,
            loc: makeLoc(startLoc, fnBody.endLoc),
        };
    }

    _parseFunctionDeclaration(attributes) {
        const fnTok = this._expectKeyword('function');
        const startLoc = attributes.length > 0 ? attributes[0].loc : fnTok.loc;

        const baseTok = this._expect(TokenType.Identifier, undefined, 'expected function name');
        let identifier = {
            type: NodeType.Identifier,
            name: baseTok.value,
            loc: baseTok.loc,
        };

        while (this._match(TokenType.Dot)) {
            const propTok = this._expect(TokenType.Identifier, undefined, 'expected property name after "."');
            identifier = {
                type: NodeType.MemberExpression,
                indexer: '.',
                base: identifier,
                identifier: {
                    type: NodeType.Identifier,
                    name: propTok.value,
                    loc: propTok.loc,
                },
                loc: makeLoc(identifier.loc, propTok.loc),
            };
        }

        let isMethod = false;
        if (this._match(TokenType.Colon)) {
            isMethod = true;
            const methodTok = this._expect(TokenType.Identifier, undefined, 'expected method name after ":"');
            identifier = {
                type: NodeType.MemberExpression,
                indexer: ':',
                base: identifier,
                identifier: {
                    type: NodeType.Identifier,
                    name: methodTok.value,
                    loc: methodTok.loc,
                },
                loc: makeLoc(identifier.loc, methodTok.loc),
            };
        }

        const fnBody = this._parseFunctionBody();
        return {
            type: NodeType.FunctionDeclaration,
            isLocal: false,
            isMethod,
            attributes,
            identifier,
            generics: fnBody.generics,
            params: fnBody.params,
            vararg: fnBody.vararg,
            varargType: fnBody.varargType,
            returnType: fnBody.returnType,
            body: fnBody.body,
            loc: makeLoc(startLoc, fnBody.endLoc),
        };
    }

    _parseFunctionBody() {
        const generics = this._check(TokenType.Less) ? this._parseGenericParams(false) : [];
        this._expect(TokenType.LParen);

        const params = [];
        let vararg = false;
        let varargType = null;

        if (!this._check(TokenType.RParen)) {
            while (true) {
                if (this._match(TokenType.Vararg)) {
                    vararg = true;
                    if (this._match(TokenType.Colon)) {
                        varargType = this._parseTypeOrGenericPack();
                    }
                    break;
                }
                params.push(this._parseBinding());
                if (!this._match(TokenType.Comma)) break;
            }
        }
        this._expect(TokenType.RParen);

        let returnType = null;
        if (this._match(TokenType.Colon)) {
            returnType = this._parseReturnType();
        }

        const body = this._parseBlock();
        const endTok = this._expectKeyword('end');

        return {
            generics,
            params,
            vararg,
            varargType,
            returnType,
            body,
            endLoc: endTok.loc,
        };
    }

    _parseIfStatement() {
        const ifTok = this._expectKeyword('if');
        const test = this._parseExpression();
        this._expectKeyword('then');
        const consequent = this._parseBlock();

        const elseifs = [];
        while (this._matchKeyword('elseif')) {
            const eStart = this._previous().loc;
            const eTest = this._parseExpression();
            this._expectKeyword('then');
            const eBody = this._parseBlock();
            elseifs.push({
                test: eTest,
                body: eBody,
                loc: makeLoc(eStart, this._previous().loc),
            });
        }

        let alternate = null;
        if (this._matchKeyword('else')) {
            alternate = this._parseBlock();
        }

        const endTok = this._expectKeyword('end');
        return {
            type: NodeType.IfStatement,
            test,
            consequent,
            elseifs,
            alternate,
            loc: makeLoc(ifTok.loc, endTok.loc),
        };
    }

    _parseWhileStatement() {
        const whileTok = this._expectKeyword('while');
        const test = this._parseExpression();
        this._expectKeyword('do');
        const body = this._parseBlock();
        const endTok = this._expectKeyword('end');
        return {
            type: NodeType.WhileStatement,
            test,
            body,
            loc: makeLoc(whileTok.loc, endTok.loc),
        };
    }

    _parseRepeatStatement() {
        const repeatTok = this._expectKeyword('repeat');
        const body = this._parseBlock();
        this._expectKeyword('until');
        const test = this._parseExpression();
        return {
            type: NodeType.RepeatStatement,
            body,
            test,
            loc: makeLoc(repeatTok.loc, test.loc),
        };
    }

    _parseDoStatement() {
        const doTok = this._expectKeyword('do');
        const body = this._parseBlock();
        const endTok = this._expectKeyword('end');
        return {
            type: NodeType.DoStatement,
            body,
            loc: makeLoc(doTok.loc, endTok.loc),
        };
    }

    _parseForStatement() {
        const forTok = this._expectKeyword('for');
        const firstVar = this._parseBinding();

        // Numeric for: for i: number = start, limit [, step] do ... end
        if (this._match(TokenType.Equal)) {
            const start = this._parseExpression();
            this._expect(TokenType.Comma);
            const end = this._parseExpression();
            let step = null;
            if (this._match(TokenType.Comma)) {
                step = this._parseExpression();
            }
            this._expectKeyword('do');
            const body = this._parseBlock();
            const endTok = this._expectKeyword('end');
            return {
                type: NodeType.ForNumericStatement,
                variable: firstVar,
                start,
                end,
                step,
                body,
                loc: makeLoc(forTok.loc, endTok.loc),
            };
        }

        // Generic for (termasuk generalized iteration Luau: for k, v in tbl do ... end)
        const variables = [firstVar];
        while (this._match(TokenType.Comma)) {
            variables.push(this._parseBinding());
        }
        this._expectKeyword('in');
        const iterators = [];
        do {
            iterators.push(this._parseExpression());
        } while (this._match(TokenType.Comma));

        this._expectKeyword('do');
        const body = this._parseBlock();
        const endTok = this._expectKeyword('end');
        return {
            type: NodeType.ForGenericStatement,
            variables,
            iterators,
            body,
            loc: makeLoc(forTok.loc, endTok.loc),
        };
    }

    _parseReturnStatement() {
        const retTok = this._expectKeyword('return');
        const values = [];

        if (!this._isBlockTerminator() && !this._check(TokenType.Semicolon)) {
            do {
                values.push(this._parseExpression());
            } while (this._match(TokenType.Comma));
        }

        return {
            type: NodeType.ReturnStatement,
            values,
            loc: makeLoc(retTok.loc, this._previous().loc),
        };
    }

    _parseBreakStatement() {
        const brkTok = this._expectKeyword('break');
        return {
            type: NodeType.BreakStatement,
            loc: brkTok.loc,
        };
    }

    _parseTypeAliasStatement(exported, startLoc) {
        this._expect(TokenType.Identifier, 'type');
        const nameTok = this._expect(TokenType.Identifier, undefined, 'expected type alias name');
        const generics = this._check(TokenType.Less) ? this._parseGenericParams(true) : [];
        this._expect(TokenType.Equal);
        const typeAnnotation = this._parseType();
        return {
            type: NodeType.TypeAliasStatement,
            exported,
            name: nameTok.value,
            generics,
            typeAnnotation,
            loc: makeLoc(startLoc, typeAnnotation.loc),
        };
    }

    _isAssignable(node) {
        return (
            node.type === NodeType.Identifier ||
            node.type === NodeType.MemberExpression ||
            node.type === NodeType.IndexExpression
        );
    }

    _parseExprStatement() {
        const expr = this._parseSuffixedExpression();

        // Compound assignment (Luau): target += value, target //= value, target ..= value, dll.
        if (COMPOUND_ASSIGN_TOKENS.has(this._current().type)) {
            if (!this._isAssignable(expr)) {
                throw this._error('invalid left-hand side in compound assignment', expr.loc.start);
            }
            const opTok = this._advance();
            const value = this._parseExpression();
            return {
                type: NodeType.CompoundAssignmentStatement,
                operator: opTok.value,
                target: expr,
                value,
                loc: makeLoc(expr.loc, value.loc),
            };
        }

        // Standard assignment: a, b.c, d[1] = x, y, z
        if (this._check(TokenType.Equal) || this._check(TokenType.Comma)) {
            if (!this._isAssignable(expr)) {
                throw this._error('invalid left-hand side in assignment', expr.loc.start);
            }
            const targets = [expr];
            while (this._match(TokenType.Comma)) {
                const nextTarget = this._parseSuffixedExpression();
                if (!this._isAssignable(nextTarget)) {
                    throw this._error('invalid left-hand side in assignment', nextTarget.loc.start);
                }
                targets.push(nextTarget);
            }
            this._expect(TokenType.Equal);
            const values = [];
            do {
                values.push(this._parseExpression());
            } while (this._match(TokenType.Comma));

            return {
                type: NodeType.AssignmentStatement,
                targets,
                values,
                loc: makeLoc(expr.loc, values[values.length - 1].loc),
            };
        }

        // Function / method call statement
        if (expr.type === NodeType.CallExpression || expr.type === NodeType.MethodCallExpression) {
            return {
                type: NodeType.CallStatement,
                expression: expr,
                loc: expr.loc,
            };
        }

        throw this._error('expected assignment or function call', expr.loc.start);
    }

    // -------------------------------------------------------------------------
    // Expressions (Precedence Climbing / Pratt)
    // -------------------------------------------------------------------------

    _parseExpression(minPrec = 1) {
        let left = this._parseUnaryOrAssertion();

        while (true) {
            const opInfo = this._getBinaryOpInfo(this._current());
            if (!opInfo || opInfo.prec < minPrec) break;

            const opTok = this._advance();
            const nextMinPrec = opInfo.rightAssoc ? opInfo.prec : opInfo.prec + 1;
            const right = this._parseExpression(nextMinPrec);

            left = {
                type: opInfo.logical ? NodeType.LogicalExpression : NodeType.BinaryExpression,
                operator: opTok.value,
                left,
                right,
                loc: makeLoc(left.loc, right.loc),
            };
        }

        return left;
    }

    _getBinaryOpInfo(tok) {
        if (
            tok.type === TokenType.Keyword &&
            (tok.value === 'and' || tok.value === 'or')
        ) {
            return BINARY_OPS[tok.value];
        }
        return BINARY_OPS[tok.value] || null;
    }

    _parseUnaryOrAssertion() {
        const tok = this._current();
        if (
            tok.type === TokenType.Minus ||
            tok.type === TokenType.Hash ||
            (tok.type === TokenType.Keyword && tok.value === 'not')
        ) {
            this._advance();
            const argument = this._parseExpression(UNARY_PREC);
            return {
                type: NodeType.UnaryExpression,
                operator: tok.value,
                argument,
                loc: makeLoc(tok.loc, argument.loc),
            };
        }
        return this._parseAssertionExpression();
    }

    // expr :: Type (Luau type assertion / cast)
    _parseAssertionExpression() {
        let expr = this._parseSimpleExpression();
        while (this._match(TokenType.DoubleColon)) {
            const typeAnnotation = this._parseType();
            expr = {
                type: NodeType.TypeCastExpression,
                expression: expr,
                typeAnnotation,
                loc: makeLoc(expr.loc, typeAnnotation.loc),
            };
        }
        return expr;
    }

    _parseSimpleExpression() {
        const tok = this._current();

        switch (tok.type) {
            case TokenType.Number:
                this._advance();
                return {
                    type: NodeType.NumericLiteral,
                    value: tok.value,
                    raw: tok.raw,
                    loc: tok.loc,
                };

            case TokenType.String:
                this._advance();
                return {
                    type: NodeType.StringLiteral,
                    value: tok.value,
                    raw: tok.raw,
                    loc: tok.loc,
                };

            case TokenType.Boolean:
                this._advance();
                return {
                    type: NodeType.BooleanLiteral,
                    value: tok.value,
                    raw: tok.raw,
                    loc: tok.loc,
                };

            case TokenType.Nil:
                this._advance();
                return {
                    type: NodeType.NilLiteral,
                    value: null,
                    raw: tok.raw,
                    loc: tok.loc,
                };

            case TokenType.Vararg:
                this._advance();
                return {
                    type: NodeType.VarargLiteral,
                    raw: tok.raw,
                    loc: tok.loc,
                };

            case TokenType.InterpStringSimple:
                this._advance();
                return {
                    type: NodeType.InterpolatedStringExpression,
                    parts: [tok.value],
                    expressions: [],
                    loc: tok.loc,
                };

            case TokenType.InterpStringBegin:
                return this._parseInterpolatedString();

            case TokenType.LBrace:
                return this._parseTableConstructor();

            case TokenType.At: {
                const attributes = this._parseAttributes();
                return this._parseFunctionExpression(attributes);
            }

            case TokenType.Keyword:
                if (tok.value === 'function') {
                    return this._parseFunctionExpression([]);
                }
                if (tok.value === 'if') {
                    return this._parseIfExpression();
                }
                throw this._error(`unexpected keyword '${tok.value}' in expression`, tok.loc.start);

            default:
                return this._parseSuffixedExpression();
        }
    }

    _parseInterpolatedString() {
        const beginTok = this._expect(TokenType.InterpStringBegin);
        const parts = [beginTok.value];
        const expressions = [];

        while (true) {
            expressions.push(this._parseExpression());
            if (this._check(TokenType.InterpStringMid)) {
                parts.push(this._advance().value);
            } else if (this._check(TokenType.InterpStringEnd)) {
                const endTok = this._advance();
                parts.push(endTok.value);
                return {
                    type: NodeType.InterpolatedStringExpression,
                    parts,
                    expressions,
                    loc: makeLoc(beginTok.loc, endTok.loc),
                };
            } else {
                throw this._error("expected '}' to close interpolated string expression", this._current().loc.start);
            }
        }
    }

    _parseFunctionExpression(attributes) {
        const fnTok = this._expectKeyword('function');
        const startLoc = attributes.length > 0 ? attributes[0].loc : fnTok.loc;
        const fnBody = this._parseFunctionBody();
        return {
            type: NodeType.FunctionExpression,
            attributes,
            generics: fnBody.generics,
            params: fnBody.params,
            vararg: fnBody.vararg,
            varargType: fnBody.varargType,
            returnType: fnBody.returnType,
            body: fnBody.body,
            loc: makeLoc(startLoc, fnBody.endLoc),
        };
    }

    // Luau if-expression: if cond then a elseif cond2 then b else c (tanpa `end`)
    _parseIfExpression() {
        const ifTok = this._expectKeyword('if');
        const test = this._parseExpression();
        this._expectKeyword('then');
        const consequent = this._parseExpression();

        const elseifs = [];
        while (this._matchKeyword('elseif')) {
            const eStart = this._previous().loc;
            const eTest = this._parseExpression();
            this._expectKeyword('then');
            const eVal = this._parseExpression();
            elseifs.push({
                test: eTest,
                value: eVal,
                loc: makeLoc(eStart, eVal.loc),
            });
        }

        this._expectKeyword('else');
        const alternate = this._parseExpression();

        return {
            type: NodeType.IfExpression,
            test,
            consequent,
            elseifs,
            alternate,
            loc: makeLoc(ifTok.loc, alternate.loc),
        };
    }

    _parseTableConstructor() {
        const openTok = this._expect(TokenType.LBrace);
        const fields = [];

        while (!this._check(TokenType.RBrace) && !this._check(TokenType.EOF)) {
            if (this._check(TokenType.LBracket)) {
                // [keyExpr] = valueExpr
                const lbrack = this._advance();
                const key = this._parseExpression();
                this._expect(TokenType.RBracket);
                this._expect(TokenType.Equal);
                const value = this._parseExpression();
                fields.push({
                    type: NodeType.TableKey,
                    key,
                    value,
                    loc: makeLoc(lbrack.loc, value.loc),
                });
            } else if (
                this._check(TokenType.Identifier) &&
                this._peek(1).type === TokenType.Equal
            ) {
                // keyIdent = valueExpr
                const keyTok = this._advance();
                this._advance(); // '='
                const value = this._parseExpression();
                fields.push({
                    type: NodeType.TableKeyString,
                    key: {
                        type: NodeType.Identifier,
                        name: keyTok.value,
                        loc: keyTok.loc,
                    },
                    value,
                    loc: makeLoc(keyTok.loc, value.loc),
                });
            } else {
                // Array value: expr
                const value = this._parseExpression();
                fields.push({
                    type: NodeType.TableValue,
                    value,
                    loc: value.loc,
                });
            }

            if (!this._match(TokenType.Comma) && !this._match(TokenType.Semicolon)) {
                break;
            }
        }

        const closeTok = this._expect(TokenType.RBrace);
        return {
            type: NodeType.TableConstructorExpression,
            fields,
            loc: makeLoc(openTok.loc, closeTok.loc),
        };
    }

    _parsePrefixExpression() {
        const tok = this._current();
        if (tok.type === TokenType.Identifier) {
            this._advance();
            return {
                type: NodeType.Identifier,
                name: tok.value,
                loc: tok.loc,
            };
        }
        if (tok.type === TokenType.LParen) {
            const openTok = this._advance();
            const expression = this._parseExpression();
            const closeTok = this._expect(TokenType.RParen);
            return {
                type: NodeType.GroupExpression,
                expression,
                loc: makeLoc(openTok.loc, closeTok.loc),
            };
        }
        const got = tok.type === TokenType.EOF ? '<eof>' : `'${tok.raw || tok.value}'`;
        throw this._error(`expected expression, got ${got}`, tok.loc.start);
    }

    _parseSuffixedExpression() {
        let base = this._parsePrefixExpression();

        while (true) {
            const tok = this._current();

            if (tok.type === TokenType.Dot) {
                this._advance();
                const propTok = this._expect(TokenType.Identifier, undefined, 'expected property name after "."');
                base = {
                    type: NodeType.MemberExpression,
                    indexer: '.',
                    base,
                    identifier: {
                        type: NodeType.Identifier,
                        name: propTok.value,
                        loc: propTok.loc,
                    },
                    loc: makeLoc(base.loc, propTok.loc),
                };
            } else if (tok.type === TokenType.LBracket) {
                this._advance();
                const index = this._parseExpression();
                const closeTok = this._expect(TokenType.RBracket);
                base = {
                    type: NodeType.IndexExpression,
                    base,
                    index,
                    loc: makeLoc(base.loc, closeTok.loc),
                };
            } else if (tok.type === TokenType.Colon) {
                this._advance();
                const methodTok = this._expect(TokenType.Identifier, undefined, 'expected method name after ":"');
                const args = this._parseCallArguments();
                base = {
                    type: NodeType.MethodCallExpression,
                    base,
                    method: {
                        type: NodeType.Identifier,
                        name: methodTok.value,
                        loc: methodTok.loc,
                    },
                    arguments: args,
                    loc: makeLoc(base.loc, this._previous().loc),
                };
            } else if (
                tok.type === TokenType.LParen ||
                tok.type === TokenType.LBrace ||
                tok.type === TokenType.String
            ) {
                const args = this._parseCallArguments();
                base = {
                    type: NodeType.CallExpression,
                    base,
                    arguments: args,
                    loc: makeLoc(base.loc, this._previous().loc),
                };
            } else {
                break;
            }
        }

        return base;
    }

    _parseCallArguments() {
        const tok = this._current();
        if (tok.type === TokenType.LParen) {
            this._advance();
            const args = [];
            if (!this._check(TokenType.RParen)) {
                do {
                    args.push(this._parseExpression());
                } while (this._match(TokenType.Comma));
            }
            this._expect(TokenType.RParen);
            return args;
        }
        if (tok.type === TokenType.LBrace) {
            return [this._parseTableConstructor()];
        }
        if (tok.type === TokenType.String) {
            this._advance();
            return [{
                type: NodeType.StringLiteral,
                value: tok.value,
                raw: tok.raw,
                loc: tok.loc,
            }];
        }
        throw this._error('expected function call arguments', tok.loc.start);
    }

    // -------------------------------------------------------------------------
    // Luau Type Annotations
    // -------------------------------------------------------------------------

    _parseGenericParams(allowDefaults) {
        this._expect(TokenType.Less);
        const params = [];

        if (!this._check(TokenType.Greater)) {
            while (true) {
                const nameTok = this._expect(TokenType.Identifier, undefined, 'expected generic type parameter name');
                const isPack = Boolean(this._match(TokenType.Vararg));
                let defaultType = null;

                if (allowDefaults && this._match(TokenType.Equal)) {
                    defaultType = isPack ? this._parseTypePackOrGenericPack() : this._parseType();
                }

                params.push({
                    type: NodeType.TypeGenericParam,
                    name: nameTok.value,
                    isPack,
                    defaultType,
                    loc: makeLoc(nameTok.loc, this._previous().loc),
                });

                if (!this._match(TokenType.Comma)) break;
            }
        }

        this._expect(TokenType.Greater);
        return params;
    }

    _parseType() {
        // Luau mengizinkan leading `|` atau `&` pada multiline union/intersection
        const leadingPipe = this._match(TokenType.Pipe);
        const leadingAmp = !leadingPipe ? this._match(TokenType.Ampersand) : null;

        let node = this._parseIntersectionType();

        if (leadingPipe || this._check(TokenType.Pipe)) {
            const types = [node];
            while (this._match(TokenType.Pipe)) {
                types.push(this._parseIntersectionType());
            }
            if (types.length > 1 || leadingPipe) {
                node = {
                    type: NodeType.TypeUnion,
                    types,
                    loc: makeLoc((leadingPipe || types[0]).loc, types[types.length - 1].loc),
                };
            }
        } else if (leadingAmp) {
            if (node.type !== NodeType.TypeIntersection) {
                node = {
                    type: NodeType.TypeIntersection,
                    types: [node],
                    loc: makeLoc(leadingAmp.loc, node.loc),
                };
            }
        }

        return node;
    }

    _parseIntersectionType() {
        let node = this._parseSimpleType();
        if (this._check(TokenType.Ampersand)) {
            const types = [node];
            while (this._match(TokenType.Ampersand)) {
                types.push(this._parseSimpleType());
            }
            node = {
                type: NodeType.TypeIntersection,
                types,
                loc: makeLoc(types[0].loc, types[types.length - 1].loc),
            };
        }
        return node;
    }

    _parseSimpleType() {
        let node = this._parsePrimaryType();
        // Optional suffix: T?
        while (this._match(TokenType.Question)) {
            node = {
                type: NodeType.TypeOptional,
                inner: node,
                loc: makeLoc(node.loc, this._previous().loc),
            };
        }
        return node;
    }

    _parsePrimaryType() {
        const tok = this._current();

        // Singleton types: nil, true, false, "literal"
        if (tok.type === TokenType.Nil || tok.type === TokenType.Boolean || tok.type === TokenType.String) {
            this._advance();
            return {
                type: NodeType.TypeSingleton,
                value: tok.value,
                raw: tok.raw,
                loc: tok.loc,
            };
        }

        // typeof(expr)
        if (this._checkIdent('typeof') && this._peek(1).type === TokenType.LParen) {
            const typeofTok = this._advance();
            this._expect(TokenType.LParen);
            const expression = this._parseExpression();
            const closeTok = this._expect(TokenType.RParen);
            return {
                type: NodeType.TypeTypeof,
                expression,
                loc: makeLoc(typeofTok.loc, closeTok.loc),
            };
        }

        // Table type: { ... }
        if (tok.type === TokenType.LBrace) {
            return this._parseTableType();
        }

        // Generic function type: <T, U...>(...) -> ...
        if (tok.type === TokenType.Less) {
            const startLoc = tok.loc;
            const generics = this._parseGenericParams(false);
            return this._parseFunctionTypeAfterGenerics(generics, startLoc);
        }

        // Parenthesized type atau Function type: (...) atau (...) -> ...
        if (tok.type === TokenType.LParen) {
            return this._parseParenOrFunctionType();
        }

        // Named type / Module.Type / Type<Args>
        if (tok.type === TokenType.Identifier) {
            const startLoc = tok.loc;
            let name = this._advance().value;
            while (this._match(TokenType.Dot)) {
                name += '.' + this._expect(TokenType.Identifier).value;
            }
            const typeArgs = [];
            if (this._match(TokenType.Less)) {
                if (!this._check(TokenType.Greater)) {
                    while (true) {
                        typeArgs.push(this._parseTypeOrTypePackArg());
                        if (!this._match(TokenType.Comma)) break;
                    }
                }
                this._expect(TokenType.Greater);
            }
            return {
                type: NodeType.TypeReference,
                name,
                typeArgs,
                loc: makeLoc(startLoc, this._previous().loc),
            };
        }

        throw this._error(`expected type annotation, got '${tok.raw || tok.value}'`, tok.loc.start);
    }

    _parseTableType() {
        const openTok = this._expect(TokenType.LBrace);
        const properties = [];
        let indexer = null;

        while (!this._check(TokenType.RBrace) && !this._check(TokenType.EOF)) {
            const itemStart = this._current().loc;

            // Optional access modifier di Luau: `read` atau `write`
            let access = null;
            if (
                (this._checkIdent('read') || this._checkIdent('write')) &&
                (
                    this._peek(1).type === TokenType.LBracket ||
                    (this._peek(1).type === TokenType.Identifier && this._peek(2).type === TokenType.Colon)
                )
            ) {
                access = this._advance().value;
            }

            if (this._match(TokenType.LBracket)) {
                // Indexer: [KeyType]: ValueType atau ["literal"]: ValueType
                const keyType = this._parseType();
                this._expect(TokenType.RBracket);
                this._expect(TokenType.Colon);
                const valueType = this._parseType();
                indexer = {
                    type: NodeType.TypeTableIndexer,
                    access,
                    keyType,
                    valueType,
                    loc: makeLoc(itemStart, valueType.loc),
                };
            } else if (
                this._check(TokenType.Identifier) &&
                this._peek(1).type === TokenType.Colon
            ) {
                // Property: name: Type
                const propTok = this._advance();
                this._advance(); // ':'
                const valueType = this._parseType();
                properties.push({
                    type: NodeType.TypeTableProperty,
                    access,
                    name: propTok.value,
                    valueType,
                    loc: makeLoc(itemStart, valueType.loc),
                });
            } else if (properties.length === 0 && !indexer && !access) {
                // Shorthand array type: { T }
                const valueType = this._parseType();
                indexer = {
                    type: NodeType.TypeTableIndexer,
                    access: null,
                    keyType: {
                        type: NodeType.TypeReference,
                        name: 'number',
                        typeArgs: [],
                        loc: valueType.loc,
                    },
                    valueType,
                    loc: valueType.loc,
                };
                break;
            } else {
                throw this._error('expected table type property or indexer', this._current().loc.start);
            }

            if (!this._match(TokenType.Comma) && !this._match(TokenType.Semicolon)) {
                break;
            }
        }

        const closeTok = this._expect(TokenType.RBrace);
        return {
            type: NodeType.TypeTable,
            properties,
            indexer,
            loc: makeLoc(openTok.loc, closeTok.loc),
        };
    }

    _parseParenOrFunctionType() {
        const savedPos = this.pos;
        const openTok = this._expect(TokenType.LParen);

        // Coba parse sebagai daftar parameter function type
        const params = [];
        let tail = null;
        let hasNamedParam = false;

        if (!this._check(TokenType.RParen)) {
            while (true) {
                if (this._match(TokenType.Vararg)) {
                    const vStart = this._previous().loc;
                    const inner = this._parseType();
                    tail = {
                        type: NodeType.TypeVariadic,
                        inner,
                        loc: makeLoc(vStart, inner.loc),
                    };
                    break;
                }
                if (
                    this._check(TokenType.Identifier) &&
                    this._peek(1).type === TokenType.Vararg
                ) {
                    const idTok = this._advance();
                    const dots = this._advance();
                    tail = {
                        type: NodeType.TypeGenericPack,
                        name: idTok.value,
                        loc: makeLoc(idTok.loc, dots.loc),
                    };
                    break;
                }
                if (
                    this._check(TokenType.Identifier) &&
                    this._peek(1).type === TokenType.Colon
                ) {
                    hasNamedParam = true;
                    const pName = this._advance();
                    this._advance(); // ':'
                    const pType = this._parseType();
                    params.push({ name: pName.value, typeAnnotation: pType });
                } else {
                    const pType = this._parseType();
                    params.push({ name: null, typeAnnotation: pType });
                }

                if (!this._match(TokenType.Comma)) break;
            }
        }

        const closeTok = this._expect(TokenType.RParen);

        // Jika diikuti `->`, ini adalah TypeFunction!
        if (this._match(TokenType.Arrow)) {
            const returnType = this._parseReturnType();
            return {
                type: NodeType.TypeFunction,
                generics: [],
                params,
                tail,
                returnType,
                loc: makeLoc(openTok.loc, returnType.loc),
            };
        }

        // Bukan function type -> harus berupa parenthesized single type `(T)`
        if (!hasNamedParam && !tail && params.length === 1) {
            return params[0].typeAnnotation;
        }

        // Rollback untuk pesan error yang jelas
        this.pos = savedPos;
        throw this._error("expected '->' after function type parameter list", closeTok.loc.end);
    }

    _parseFunctionTypeAfterGenerics(generics, startLoc) {
        this._expect(TokenType.LParen);
        const params = [];
        let tail = null;

        if (!this._check(TokenType.RParen)) {
            while (true) {
                if (this._match(TokenType.Vararg)) {
                    const vStart = this._previous().loc;
                    const inner = this._parseType();
                    tail = {
                        type: NodeType.TypeVariadic,
                        inner,
                        loc: makeLoc(vStart, inner.loc),
                    };
                    break;
                }
                if (
                    this._check(TokenType.Identifier) &&
                    this._peek(1).type === TokenType.Vararg
                ) {
                    const idTok = this._advance();
                    const dots = this._advance();
                    tail = {
                        type: NodeType.TypeGenericPack,
                        name: idTok.value,
                        loc: makeLoc(idTok.loc, dots.loc),
                    };
                    break;
                }
                if (
                    this._check(TokenType.Identifier) &&
                    this._peek(1).type === TokenType.Colon
                ) {
                    const pName = this._advance();
                    this._advance(); // ':'
                    const pType = this._parseType();
                    params.push({ name: pName.value, typeAnnotation: pType });
                } else {
                    const pType = this._parseType();
                    params.push({ name: null, typeAnnotation: pType });
                }
                if (!this._match(TokenType.Comma)) break;
            }
        }

        this._expect(TokenType.RParen);
        this._expect(TokenType.Arrow);
        const returnType = this._parseReturnType();

        return {
            type: NodeType.TypeFunction,
            generics,
            params,
            tail,
            returnType,
            loc: makeLoc(startLoc, returnType.loc),
        };
    }

    _parseTypeOrGenericPack() {
        if (this._check(TokenType.Identifier) && this._peek(1).type === TokenType.Vararg) {
            const idTok = this._advance();
            const dots = this._advance();
            return {
                type: NodeType.TypeGenericPack,
                name: idTok.value,
                loc: makeLoc(idTok.loc, dots.loc),
            };
        }
        return this._parseType();
    }

    _parseTypeOrTypePackArg() {
        if (this._check(TokenType.LParen)) {
            const saved = this.pos;
            try {
                const pack = this._parseTypePack();
                // Jika setelah ')' ada '->', sebenarnya itu function type arg
                if (!this._check(TokenType.Arrow) && !this._check(TokenType.Pipe) && !this._check(TokenType.Ampersand) && !this._check(TokenType.Question)) {
                    return pack;
                }
            } catch (_e) {
                // Fallback ke _parseType
            }
            this.pos = saved;
        }
        if (this._match(TokenType.Vararg)) {
            const vStart = this._previous().loc;
            const inner = this._parseType();
            return {
                type: NodeType.TypeVariadic,
                inner,
                loc: makeLoc(vStart, inner.loc),
            };
        }
        return this._parseTypeOrGenericPack();
    }

    _parseTypePackOrGenericPack() {
        if (this._check(TokenType.LParen)) {
            return this._parseTypePack();
        }
        if (this._match(TokenType.Vararg)) {
            const vStart = this._previous().loc;
            const inner = this._parseType();
            return {
                type: NodeType.TypeVariadic,
                inner,
                loc: makeLoc(vStart, inner.loc),
            };
        }
        return this._parseTypeOrGenericPack();
    }

    _parseTypePack() {
        const openTok = this._expect(TokenType.LParen);
        const types = [];
        let tail = null;

        if (!this._check(TokenType.RParen)) {
            while (true) {
                if (this._match(TokenType.Vararg)) {
                    const vStart = this._previous().loc;
                    const inner = this._parseType();
                    tail = {
                        type: NodeType.TypeVariadic,
                        inner,
                        loc: makeLoc(vStart, inner.loc),
                    };
                    break;
                }
                if (this._check(TokenType.Identifier) && this._peek(1).type === TokenType.Vararg) {
                    const idTok = this._advance();
                    const dots = this._advance();
                    tail = {
                        type: NodeType.TypeGenericPack,
                        name: idTok.value,
                        loc: makeLoc(idTok.loc, dots.loc),
                    };
                    break;
                }
                types.push(this._parseType());
                if (!this._match(TokenType.Comma)) break;
            }
        }

        const closeTok = this._expect(TokenType.RParen);
        return {
            type: NodeType.TypePack,
            types,
            tail,
            loc: makeLoc(openTok.loc, closeTok.loc),
        };
    }

    _parseReturnType() {
        // Variadic return pack: ...any
        if (this._match(TokenType.Vararg)) {
            const vStart = this._previous().loc;
            const inner = this._parseType();
            return {
                type: NodeType.TypeVariadic,
                inner,
                loc: makeLoc(vStart, inner.loc),
            };
        }

        // Generic pack return: T...
        if (this._check(TokenType.Identifier) && this._peek(1).type === TokenType.Vararg) {
            const idTok = this._advance();
            const dots = this._advance();
            return {
                type: NodeType.TypeGenericPack,
                name: idTok.value,
                loc: makeLoc(idTok.loc, dots.loc),
            };
        }

        // Return type dimulai dengan `(`: bisa `()`, `(A, B)`, `(A) -> B`, atau `(A | B)?`
        if (this._check(TokenType.LParen)) {
            const saved = this.pos;
            try {
                const pack = this._parseTypePack();
                // Jika setelah `)` diikuti `->`, `|`, `&`, atau `?`, parse ulang sebagai full type!
                if (
                    !this._check(TokenType.Arrow) &&
                    !this._check(TokenType.Pipe) &&
                    !this._check(TokenType.Ampersand) &&
                    !this._check(TokenType.Question)
                ) {
                    return pack;
                }
            } catch (_e) {
                // Misalnya parameter bernama `(a: number) -> boolean` -> fallback ke _parseType()
            }
            this.pos = saved;
        }

        return this._parseType();
    }
}

/**
 * Helper singkat untuk langsung mem-parse source code Luau menjadi AST Chunk.
 * @param {string} source
 */
export function parse(source) {
    return new LuauParser(source).parse();
}
