// src/luau/lexer/lexer.js
// Tahap 1: Luau Lexer (Full Luau Specification)
// Mendukung:
//   - Semua keyword & operator standar Lua 5.1 + Luau
//   - Compound assignment: += -= *= /= //= %= ^= ..=
//   - Floor division: //
//   - Type annotations & cast punctuators: :: -> | & ? @
//   - Numeric literals: decimal, float, scientific, hex (0x + hex float), binary (0b), underscore separators (1_000_000)
//   - Short strings ('...', "...") dengan semua escape (\a \b \f \n \r \t \v \\ \" \' \` \{ \z \xHH \u{H+} \ddd \<newline>)
//   - Long bracket strings & comments ([[...]], [=[...]=], --[=[...]=])
//   - Luau interpolated strings (`hello {name}`, nested interpolation, table literals inside interpolation)
//   - UTF-8 BOM & Unix shebang (#!)
//   - Pelacakan posisi akurat (line, column, offset) & error diagnostics

import { TokenType, KEYWORDS, LuauLexerError } from './tokens.js';

function isAlpha(ch) {
    if (!ch) return false;
    const c = ch.charCodeAt(0);
    return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95; // A-Z a-z _
}

function isDigit(ch) {
    if (!ch) return false;
    const c = ch.charCodeAt(0);
    return c >= 48 && c <= 57; // 0-9
}

function isHexDigit(ch) {
    if (!ch) return false;
    const c = ch.charCodeAt(0);
    return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function isBinDigit(ch) {
    return ch === '0' || ch === '1';
}

function isIdentPart(ch) {
    return isAlpha(ch) || isDigit(ch);
}

function isWhitespace(ch) {
    return ch === ' ' || ch === '\t' || ch === '\v' || ch === '\f' || ch === '\r' || ch === '\n';
}

export class LuauLexer {
    /**
     * @param {string} source - Kode sumber Luau
     * @param {object} [options]
     * @param {boolean} [options.includeComments=false] - Sertakan token Comment di output
     */
    constructor(source, options = {}) {
        if (typeof source !== 'string') {
            throw new TypeError('LuauLexer expects source to be a string');
        }
        this.source = source;
        this.length = source.length;
        this.includeComments = Boolean(options.includeComments);

        this.offset = 0;
        this.line = 1;
        this.column = 1;

        // Stack untuk melacak kedalaman kurung kurawal `{}` di dalam interpolated string
        /** @type {Array<{ braceDepth: number }>} */
        this.interpStack = [];

        this._skipBomAndShebang();
    }

    // -------------------------------------------------------------------------
    // Cursor Helpers
    // -------------------------------------------------------------------------

    _pos() {
        return {
            line: this.line,
            column: this.column,
            offset: this.offset,
        };
    }

    _eof() {
        return this.offset >= this.length;
    }

    _peek(delta = 0) {
        const idx = this.offset + delta;
        return idx < this.length ? this.source[idx] : '';
    }

    _advance() {
        const ch = this.source[this.offset++];
        if (ch === '\n') {
            this.line++;
            this.column = 1;
        } else if (ch === '\r') {
            // Tangani \r\n sebagai satu newline
            if (this.offset < this.length && this.source[this.offset] === '\n') {
                this.offset++;
            }
            this.line++;
            this.column = 1;
        } else {
            this.column++;
        }
        return ch;
    }

    /**
     * Konsumsi satu logical newline (\r\n, \n\r, \n, atau \r).
     * Mengembalikan true jika newline dikonsumsi.
     */
    _consumeNewline() {
        const ch = this._peek();
        if (ch !== '\n' && ch !== '\r') return false;
        const next = this._peek(1);
        this.offset++;
        if ((ch === '\r' && next === '\n') || (ch === '\n' && next === '\r')) {
            this.offset++;
        }
        this.line++;
        this.column = 1;
        return true;
    }

    _makeToken(type, value, startPos, rawOverride) {
        const endPos = this._pos();
        const raw = rawOverride !== undefined
            ? rawOverride
            : this.source.slice(startPos.offset, endPos.offset);
        return {
            type,
            value,
            raw,
            loc: { start: startPos, end: endPos },
        };
    }

    _error(message, pos = this._pos()) {
        return new LuauLexerError(message, pos, this.source);
    }

    _skipBomAndShebang() {
        // UTF-8 BOM
        if (this._peek() === '\uFEFF') {
            this.offset++;
        }
        // Unix shebang (#!...) di baris 1
        if (this._peek() === '#' && this._peek(1) === '!') {
            while (!this._eof() && this._peek() !== '\n' && this._peek() !== '\r') {
                this._advance();
            }
            this._consumeNewline();
        }
    }

    _skipWhitespace() {
        while (!this._eof()) {
            const ch = this._peek();
            if (ch === '\n' || ch === '\r') {
                this._consumeNewline();
            } else if (isWhitespace(ch)) {
                this._advance();
            } else {
                break;
            }
        }
    }

    // -------------------------------------------------------------------------
    // Public API
    // -------------------------------------------------------------------------

    /**
     * Mengambil token berikutnya secara streaming.
     */
    nextToken() {
        while (true) {
            this._skipWhitespace();

            if (this._eof()) {
                const pos = this._pos();
                return this._makeToken(TokenType.EOF, null, pos, '');
            }

            const startPos = this._pos();
            const ch = this._peek();

            // Komentar: -- atau --[=[ ... ]=]
            if (ch === '-' && this._peek(1) === '-') {
                const commentToken = this._readComment(startPos);
                if (this.includeComments) {
                    return commentToken;
                }
                continue;
            }

            // Identifier / Keyword / Boolean / Nil
            if (isAlpha(ch)) {
                return this._readIdentifierOrKeyword(startPos);
            }

            // Number literal (dimulai dengan digit, atau '.' diikuti digit)
            if (isDigit(ch) || (ch === '.' && isDigit(this._peek(1)))) {
                return this._readNumber(startPos);
            }

            // Short string: '...' atau "..."
            if (ch === '"' || ch === "'") {
                return this._readShortString(startPos, ch);
            }

            // Interpolated string: `...`
            if (ch === '`') {
                return this._readInterpString(startPos, true);
            }

            // Long string: [[...]] atau [=[...]=]
            if (ch === '[') {
                const next = this._peek(1);
                if (next === '[' || next === '=') {
                    return this._readLongString(startPos);
                }
                this._advance();
                return this._makeToken(TokenType.LBracket, '[', startPos);
            }

            // Braces `{` dan `}` (penting untuk interpolated string)
            if (ch === '{') {
                this._advance();
                if (this.interpStack.length > 0) {
                    this.interpStack[this.interpStack.length - 1].braceDepth++;
                }
                return this._makeToken(TokenType.LBrace, '{', startPos);
            }

            if (ch === '}') {
                if (this.interpStack.length > 0) {
                    const top = this.interpStack[this.interpStack.length - 1];
                    if (top.braceDepth > 0) {
                        top.braceDepth--;
                        this._advance();
                        return this._makeToken(TokenType.RBrace, '}', startPos);
                    }
                    // Akhir ekspresi interpolasi -> lanjutkan membaca bagian string berikutnya
                    this.interpStack.pop();
                    return this._readInterpString(startPos, false);
                }
                this._advance();
                return this._makeToken(TokenType.RBrace, '}', startPos);
            }

            // Operators & Punctuators
            return this._readOperatorOrPunctuator(startPos);
        }
    }

    /**
     * Memecah seluruh source code menjadi array token (diakhiri token EOF).
     */
    tokenize() {
        const tokens = [];
        while (true) {
            const token = this.nextToken();
            tokens.push(token);
            if (token.type === TokenType.EOF) {
                break;
            }
        }
        return tokens;
    }

    // -------------------------------------------------------------------------
    // Comments
    // -------------------------------------------------------------------------

    _readComment(startPos) {
        // Konsumsi '--'
        this._advance();
        this._advance();

        // Cek apakah long comment: --[=*[
        if (this._peek() === '[') {
            const sep = this._probeLongBracket();
            if (sep >= 0) {
                const content = this._readLongBracketBody(sep, startPos, 'comment');
                return this._makeToken(TokenType.Comment, content, startPos);
            }
        }

        // Single-line comment
        const contentStart = this.offset;
        while (!this._eof() && this._peek() !== '\n' && this._peek() !== '\r') {
            this._advance();
        }
        const content = this.source.slice(contentStart, this.offset);
        return this._makeToken(TokenType.Comment, content, startPos);
    }

    // -------------------------------------------------------------------------
    // Identifiers & Keywords
    // -------------------------------------------------------------------------

    _readIdentifierOrKeyword(startPos) {
        while (!this._eof() && isIdentPart(this._peek())) {
            this._advance();
        }
        const raw = this.source.slice(startPos.offset, this.offset);

        if (raw === 'true') {
            return this._makeToken(TokenType.Boolean, true, startPos, raw);
        }
        if (raw === 'false') {
            return this._makeToken(TokenType.Boolean, false, startPos, raw);
        }
        if (raw === 'nil') {
            return this._makeToken(TokenType.Nil, null, startPos, raw);
        }
        if (KEYWORDS.has(raw)) {
            return this._makeToken(TokenType.Keyword, raw, startPos, raw);
        }
        return this._makeToken(TokenType.Identifier, raw, startPos, raw);
    }

    // -------------------------------------------------------------------------
    // Numbers (Decimal, Float, Scientific, Hex, Hex Float, Binary, Underscores)
    // -------------------------------------------------------------------------

    _readNumber(startPos) {
        // Hexadecimal: 0x... / 0X...
        if (this._peek() === '0' && (this._peek(1) === 'x' || this._peek(1) === 'X')) {
            return this._readHexNumber(startPos);
        }

        // Binary (Luau): 0b... / 0B...
        if (this._peek() === '0' && (this._peek(1) === 'b' || this._peek(1) === 'B')) {
            return this._readBinaryNumber(startPos);
        }

        return this._readDecimalNumber(startPos);
    }

    _readHexNumber(startPos) {
        this._advance(); // '0'
        this._advance(); // 'x' | 'X'

        let intDigits = '';
        let fracDigits = '';
        let hasDot = false;
        let hasExp = false;
        let expSign = 1;
        let expDigits = '';

        while (!this._eof() && (isHexDigit(this._peek()) || this._peek() === '_')) {
            const c = this._advance();
            if (c !== '_') intDigits += c;
        }

        // Hex float fraction: 0x1.8p2
        if (this._peek() === '.' && this._peek(1) !== '.') {
            hasDot = true;
            this._advance();
            while (!this._eof() && (isHexDigit(this._peek()) || this._peek() === '_')) {
                const c = this._advance();
                if (c !== '_') fracDigits += c;
            }
        }

        if (intDigits.length === 0 && fracDigits.length === 0) {
            throw this._error('malformed hexadecimal number: expected hex digits', startPos);
        }

        // Binary exponent untuk hex float: p[+-]?digits
        if (this._peek() === 'p' || this._peek() === 'P') {
            hasExp = true;
            this._advance();
            if (this._peek() === '+' || this._peek() === '-') {
                if (this._advance() === '-') expSign = -1;
            }
            while (!this._eof() && (isDigit(this._peek()) || this._peek() === '_')) {
                const c = this._advance();
                if (c !== '_') expDigits += c;
            }
            if (expDigits.length === 0) {
                throw this._error('malformed hexadecimal float: expected exponent digits', startPos);
            }
        }

        if (isIdentPart(this._peek())) {
            throw this._error(`malformed hexadecimal number: unexpected character '${this._peek()}'`, startPos);
        }

        const raw = this.source.slice(startPos.offset, this.offset);
        let value;
        if (!hasDot && !hasExp) {
            value = parseInt(intDigits, 16);
        } else {
            // Hitung hex float: (int + frac / 16^len) * 2^(expSign * exp)
            const intVal = intDigits.length > 0 ? parseInt(intDigits, 16) : 0;
            const fracVal = fracDigits.length > 0
                ? parseInt(fracDigits, 16) / Math.pow(16, fracDigits.length)
                : 0;
            const expVal = hasExp ? expSign * parseInt(expDigits, 10) : 0;
            value = (intVal + fracVal) * Math.pow(2, expVal);
        }

        return this._makeToken(TokenType.Number, value, startPos, raw);
    }

    _readBinaryNumber(startPos) {
        this._advance(); // '0'
        this._advance(); // 'b' | 'B'

        let digits = '';
        while (!this._eof() && (isBinDigit(this._peek()) || this._peek() === '_')) {
            const c = this._advance();
            if (c !== '_') digits += c;
        }

        if (digits.length === 0) {
            throw this._error('malformed binary number: expected binary digits (0 or 1)', startPos);
        }

        // Pastikan tidak ada digit lain (seperti '2') atau huruf menempel langsung
        if (isIdentPart(this._peek())) {
            throw this._error(`malformed binary number: unexpected character '${this._peek()}'`, startPos);
        }

        const raw = this.source.slice(startPos.offset, this.offset);
        const value = parseInt(digits, 2);
        return this._makeToken(TokenType.Number, value, startPos, raw);
    }

    _readDecimalNumber(startPos) {
        let clean = '';
        let hasDigits = false;

        // Bagian integer
        while (!this._eof() && (isDigit(this._peek()) || this._peek() === '_')) {
            const c = this._advance();
            if (c !== '_') {
                clean += c;
                hasDigits = true;
            }
        }

        // Bagian desimal (hati-hati: '1..2' adalah Number(1) + Concat(..) + Number(2))
        if (this._peek() === '.' && this._peek(1) !== '.') {
            this._advance();
            clean += '.';
            while (!this._eof() && (isDigit(this._peek()) || this._peek() === '_')) {
                const c = this._advance();
                if (c !== '_') {
                    clean += c;
                    hasDigits = true;
                }
            }
        }

        if (!hasDigits) {
            throw this._error('malformed number', startPos);
        }

        // Eksponen ilmiah: e[+-]?digits
        if (this._peek() === 'e' || this._peek() === 'E') {
            this._advance();
            clean += 'e';
            if (this._peek() === '+' || this._peek() === '-') {
                clean += this._advance();
            }
            let expDigits = 0;
            while (!this._eof() && (isDigit(this._peek()) || this._peek() === '_')) {
                const c = this._advance();
                if (c !== '_') {
                    clean += c;
                    expDigits++;
                }
            }
            if (expDigits === 0) {
                throw this._error('malformed number: expected exponent digits', startPos);
            }
        }

        // Pastikan tidak langsung diikuti huruf/underscore (mis. 123abc)
        if (isIdentPart(this._peek())) {
            throw this._error(`malformed number: unexpected character '${this._peek()}'`, startPos);
        }

        const raw = this.source.slice(startPos.offset, this.offset);
        const value = Number(clean);
        return this._makeToken(TokenType.Number, value, startPos, raw);
    }

    // -------------------------------------------------------------------------
    // Strings (Short, Long Bracket, Interpolated)
    // -------------------------------------------------------------------------

    _readEscapeSequence(isInterp = false) {
        const escPos = this._pos();
        this._advance(); // konsumsi '\'

        if (this._eof()) {
            throw this._error('unfinished string escape sequence', escPos);
        }

        const ch = this._peek();
        if (ch === '\n' || ch === '\r') {
            this._consumeNewline();
            return '\n';
        }

        this._advance();
        switch (ch) {
            case 'a': return '\x07';
            case 'b': return '\b';
            case 'f': return '\f';
            case 'n': return '\n';
            case 'r': return '\r';
            case 't': return '\t';
            case 'v': return '\x0B';
            case '\\': return '\\';
            case '"': return '"';
            case "'": return "'";
            case '`':
                if (isInterp) return '`';
                throw this._error("invalid escape sequence '\\`'", escPos);
            case '{':
                if (isInterp) return '{';
                throw this._error("invalid escape sequence '\\{'", escPos);

            case 'z': {
                // \z melewati semua whitespace berikut termasuk newline
                this._skipWhitespace();
                return '';
            }

            case 'x': {
                const h1 = this._peek();
                const h2 = this._peek(1);
                if (!isHexDigit(h1) || !isHexDigit(h2)) {
                    throw this._error('hexadecimal escape sequence expects exactly 2 hex digits', escPos);
                }
                this._advance();
                this._advance();
                return String.fromCharCode(parseInt(h1 + h2, 16));
            }

            case 'u': {
                if (this._peek() !== '{') {
                    throw this._error("unicode escape sequence expects '{'", escPos);
                }
                this._advance(); // '{'
                let hex = '';
                while (!this._eof() && isHexDigit(this._peek())) {
                    hex += this._advance();
                }
                if (this._peek() !== '}') {
                    throw this._error("missing '}' in unicode escape sequence", escPos);
                }
                this._advance(); // '}'
                if (hex.length === 0) {
                    throw this._error('empty unicode escape sequence', escPos);
                }
                const codePoint = parseInt(hex, 16);
                if (codePoint > 0x10FFFF) {
                    throw this._error(`unicode escape value 0x${hex} is too large (max 0x10FFFF)`, escPos);
                }
                return String.fromCodePoint(codePoint);
            }

            default: {
                // Decimal byte escape: \d, \dd, \ddd (maks 255)
                if (isDigit(ch)) {
                    let dec = ch;
                    if (isDigit(this._peek())) dec += this._advance();
                    if (isDigit(this._peek())) dec += this._advance();
                    const byteVal = parseInt(dec, 10);
                    if (byteVal > 255) {
                        throw this._error(`decimal escape sequence \\${dec} is too large (max 255)`, escPos);
                    }
                    return String.fromCharCode(byteVal);
                }
                throw this._error(`invalid escape sequence '\\${ch}'`, escPos);
            }
        }
    }

    _readShortString(startPos, quote) {
        this._advance(); // opening quote
        let value = '';

        while (true) {
            if (this._eof()) {
                throw this._error('unfinished string', startPos);
            }
            const ch = this._peek();
            if (ch === quote) {
                this._advance();
                break;
            }
            if (ch === '\n' || ch === '\r') {
                throw this._error('unfinished string (unescaped newline)', startPos);
            }
            if (ch === '\\') {
                value += this._readEscapeSequence();
            } else {
                value += this._advance();
            }
        }

        return this._makeToken(TokenType.String, value, startPos);
    }

    /**
     * Mengecek apakah posisi saat ini adalah pembuka long bracket `[=*[`.
     * Mengembalikan jumlah `=` (>= 0) jika valid, atau -1 jika bukan long bracket.
     * Tidak mengubah posisi kursor.
     */
    _probeLongBracket() {
        if (this._peek() !== '[') return -1;
        let delta = 1;
        while (this._peek(delta) === '=') {
            delta++;
        }
        if (this._peek(delta) === '[') {
            return delta - 1;
        }
        return -1;
    }

    _readLongBracketBody(sep, startPos, kind) {
        // Konsumsi pembuka `[` + `=`.repeat(sep) + `[`
        this._advance(); // '['
        for (let i = 0; i < sep; i++) this._advance();
        this._advance(); // '['

        // Abaikan tepat satu leading newline setelah pembuka
        this._consumeNewline();

        let content = '';
        while (!this._eof()) {
            const ch = this._peek();
            if (ch === ']') {
                // Cek apakah penutup cocok: `]` + `=`.repeat(sep) + `]`
                let matched = true;
                for (let i = 1; i <= sep; i++) {
                    if (this._peek(i) !== '=') {
                        matched = false;
                        break;
                    }
                }
                if (matched && this._peek(sep + 1) === ']') {
                    this._advance(); // ']'
                    for (let i = 0; i < sep; i++) this._advance();
                    this._advance(); // ']'
                    return content;
                }
                content += this._advance();
            } else if (ch === '\n' || ch === '\r') {
                this._consumeNewline();
                content += '\n';
            } else {
                content += this._advance();
            }
        }

        throw this._error(`unfinished long ${kind}`, startPos);
    }

    _readLongString(startPos) {
        const sep = this._probeLongBracket();
        if (sep < 0) {
            throw this._error('invalid long string delimiter', startPos);
        }
        const value = this._readLongBracketBody(sep, startPos, 'string');
        return this._makeToken(TokenType.String, value, startPos);
    }

    /**
     * Membaca Luau interpolated string:
     * - Jika isStart = true: kursor berada di pembuka `` ` ``
     *   -> Menghasilkan InterpStringSimple (jika langsung ketemu `` ` ``)
     *      atau InterpStringBegin (jika ketemu `{`)
     * - Jika isStart = false: kursor berada di penutup ekspresi `}`
     *   -> Menghasilkan InterpStringEnd (jika ketemu `` ` ``)
     *      atau InterpStringMid (jika ketemu `{`)
     */
    _readInterpString(startPos, isStart) {
        this._advance(); // konsumsi '`' (jika isStart) atau '}' (jika lanjutan)
        let value = '';

        while (true) {
            if (this._eof()) {
                throw this._error('unfinished interpolated string', startPos);
            }

            const ch = this._peek();
            if (ch === '`') {
                this._advance();
                const type = isStart ? TokenType.InterpStringSimple : TokenType.InterpStringEnd;
                return this._makeToken(type, value, startPos);
            }

            if (ch === '{') {
                if (this._peek(1) === '{') {
                    throw this._error(
                        "double braces are not permitted within interpolated strings; did you mean '\\{'?",
                        this._pos()
                    );
                }
                this._advance(); // konsumsi '{'
                this.interpStack.push({ braceDepth: 0 });
                const type = isStart ? TokenType.InterpStringBegin : TokenType.InterpStringMid;
                return this._makeToken(type, value, startPos);
            }

            if (ch === '\n' || ch === '\r') {
                throw this._error('unfinished interpolated string (unescaped newline)', startPos);
            }

            if (ch === '\\') {
                value += this._readEscapeSequence(true);
            } else {
                value += this._advance();
            }
        }
    }

    // -------------------------------------------------------------------------
    // Operators & Punctuators
    // -------------------------------------------------------------------------

    _readOperatorOrPunctuator(startPos) {
        const ch = this._advance();

        switch (ch) {
            case '+':
                if (this._peek() === '=') {
                    this._advance();
                    return this._makeToken(TokenType.PlusEqual, '+=', startPos);
                }
                return this._makeToken(TokenType.Plus, '+', startPos);

            case '-':
                if (this._peek() === '=') {
                    this._advance();
                    return this._makeToken(TokenType.MinusEqual, '-=', startPos);
                }
                if (this._peek() === '>') {
                    this._advance();
                    return this._makeToken(TokenType.Arrow, '->', startPos);
                }
                return this._makeToken(TokenType.Minus, '-', startPos);

            case '*':
                if (this._peek() === '=') {
                    this._advance();
                    return this._makeToken(TokenType.StarEqual, '*=', startPos);
                }
                return this._makeToken(TokenType.Star, '*', startPos);

            case '/':
                if (this._peek() === '/') {
                    this._advance();
                    if (this._peek() === '=') {
                        this._advance();
                        return this._makeToken(TokenType.FloorDivEqual, '//=', startPos);
                    }
                    return this._makeToken(TokenType.FloorDiv, '//', startPos);
                }
                if (this._peek() === '=') {
                    this._advance();
                    return this._makeToken(TokenType.SlashEqual, '/=', startPos);
                }
                return this._makeToken(TokenType.Slash, '/', startPos);

            case '%':
                if (this._peek() === '=') {
                    this._advance();
                    return this._makeToken(TokenType.PercentEqual, '%=', startPos);
                }
                return this._makeToken(TokenType.Percent, '%', startPos);

            case '^':
                if (this._peek() === '=') {
                    this._advance();
                    return this._makeToken(TokenType.CaretEqual, '^=', startPos);
                }
                return this._makeToken(TokenType.Caret, '^', startPos);

            case '#':
                return this._makeToken(TokenType.Hash, '#', startPos);

            case '=':
                if (this._peek() === '=') {
                    this._advance();
                    return this._makeToken(TokenType.EqualEqual, '==', startPos);
                }
                return this._makeToken(TokenType.Equal, '=', startPos);

            case '~':
                if (this._peek() === '=') {
                    this._advance();
                    return this._makeToken(TokenType.NotEqual, '~=', startPos);
                }
                throw this._error("unexpected character '~' (did you mean '~='?)", startPos);

            case '<':
                if (this._peek() === '=') {
                    this._advance();
                    return this._makeToken(TokenType.LessEqual, '<=', startPos);
                }
                return this._makeToken(TokenType.Less, '<', startPos);

            case '>':
                if (this._peek() === '=') {
                    this._advance();
                    return this._makeToken(TokenType.GreaterEqual, '>=', startPos);
                }
                return this._makeToken(TokenType.Greater, '>', startPos);

            case '.':
                if (this._peek() === '.') {
                    this._advance();
                    if (this._peek() === '.') {
                        this._advance();
                        return this._makeToken(TokenType.Vararg, '...', startPos);
                    }
                    if (this._peek() === '=') {
                        this._advance();
                        return this._makeToken(TokenType.ConcatEqual, '..=', startPos);
                    }
                    return this._makeToken(TokenType.Concat, '..', startPos);
                }
                return this._makeToken(TokenType.Dot, '.', startPos);

            case ':':
                if (this._peek() === ':') {
                    this._advance();
                    return this._makeToken(TokenType.DoubleColon, '::', startPos);
                }
                return this._makeToken(TokenType.Colon, ':', startPos);

            case '|':
                return this._makeToken(TokenType.Pipe, '|', startPos);
            case '&':
                return this._makeToken(TokenType.Ampersand, '&', startPos);
            case '?':
                return this._makeToken(TokenType.Question, '?', startPos);
            case '@':
                return this._makeToken(TokenType.At, '@', startPos);

            case '(':
                return this._makeToken(TokenType.LParen, '(', startPos);
            case ')':
                return this._makeToken(TokenType.RParen, ')', startPos);
            case ']':
                return this._makeToken(TokenType.RBracket, ']', startPos);
            case ';':
                return this._makeToken(TokenType.Semicolon, ';', startPos);
            case ',':
                return this._makeToken(TokenType.Comma, ',', startPos);

            default:
                throw this._error(`unexpected character '${ch}' (U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')})`, startPos);
        }
    }
}

/**
 * Helper singkat untuk langsung men-tokenize source code Luau.
 * @param {string} source
 * @param {{ includeComments?: boolean }} [options]
 */
export function tokenize(source, options = {}) {
    return new LuauLexer(source, options).tokenize();
}
