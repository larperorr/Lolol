// src/luau/lexer/tokens.js
// Tahap 1: Definisi Token, Keyword, dan Error untuk Luau Lexer.

export const TokenType = Object.freeze({
    // End of file
    EOF: 'EOF',

    // Literals & Identifiers
    Identifier: 'Identifier',
    Number: 'Number',
    String: 'String',
    Boolean: 'Boolean',
    Nil: 'Nil',

    // Luau Interpolated Strings (`hello {name}!`)
    InterpStringSimple: 'InterpStringSimple', // `plain text` (tanpa ekspresi)
    InterpStringBegin: 'InterpStringBegin',   // `awal {
    InterpStringMid: 'InterpStringMid',       // } tengah {
    InterpStringEnd: 'InterpStringEnd',       // } akhir`

    // Reserved Keywords
    Keyword: 'Keyword',

    // Operators & Punctuators
    // Arithmetic
    Plus: 'Plus',                 // +
    Minus: 'Minus',               // -
    Star: 'Star',                 // *
    Slash: 'Slash',               // /
    FloorDiv: 'FloorDiv',         // //
    Percent: 'Percent',           // %
    Caret: 'Caret',               // ^
    Hash: 'Hash',                 // #

    // Compound Assignments (Luau)
    PlusEqual: 'PlusEqual',             // +=
    MinusEqual: 'MinusEqual',           // -=
    StarEqual: 'StarEqual',             // *=
    SlashEqual: 'SlashEqual',           // /=
    FloorDivEqual: 'FloorDivEqual',     // //=
    PercentEqual: 'PercentEqual',       // %=
    CaretEqual: 'CaretEqual',           // ^=
    ConcatEqual: 'ConcatEqual',         // ..=

    // Relational & Equality
    Equal: 'Equal',               // =
    EqualEqual: 'EqualEqual',     // ==
    NotEqual: 'NotEqual',         // ~=
    Less: 'Less',                 // <
    LessEqual: 'LessEqual',       // <=
    Greater: 'Greater',           // >
    GreaterEqual: 'GreaterEqual', // >=

    // String / Vararg / Dots
    Dot: 'Dot',                   // .
    Concat: 'Concat',             // ..
    Vararg: 'Vararg',             // ...

    // Type Annotations & Attributes (Luau)
    Colon: 'Colon',               // :
    DoubleColon: 'DoubleColon',   // ::  (type cast)
    Arrow: 'Arrow',               // ->  (function return type)
    Pipe: 'Pipe',                 // |   (union type)
    Ampersand: 'Ampersand',       // &   (intersection type)
    Question: 'Question',         // ?   (optional type)
    At: 'At',                     // @   (attributes: @native, @checked, etc.)

    // Delimiters
    LParen: 'LParen',             // (
    RParen: 'RParen',             // )
    LBrace: 'LBrace',             // {
    RBrace: 'RBrace',             // }
    LBracket: 'LBracket',         // [
    RBracket: 'RBracket',         // ]
    Semicolon: 'Semicolon',       // ;
    Comma: 'Comma',               // ,

    // Optional trivia (hanya dihasilkan jika includeComments: true)
    Comment: 'Comment',
});

// Reserved keywords di Luau (tidak boleh dipakai sebagai nama variabel).
// Catatan: `goto` bukan reserved keyword di Luau; `continue`, `type`, `export`,
// `typeof` adalah contextual keywords sehingga tetap di-lex sebagai Identifier.
export const KEYWORDS = Object.freeze(new Set([
    'and',
    'break',
    'do',
    'else',
    'elseif',
    'end',
    'false',
    'for',
    'function',
    'if',
    'in',
    'local',
    'nil',
    'not',
    'or',
    'repeat',
    'return',
    'then',
    'true',
    'until',
    'while',
]));

// Contextual keywords di Luau (diperlakukan khusus oleh Parser tergantung konteks).
export const CONTEXTUAL_KEYWORDS = Object.freeze(new Set([
    'continue',
    'type',
    'export',
    'typeof',
]));

// Daftar operator compound assignment milik Luau.
export const COMPOUND_ASSIGN_TOKENS = Object.freeze(new Set([
    TokenType.PlusEqual,
    TokenType.MinusEqual,
    TokenType.StarEqual,
    TokenType.SlashEqual,
    TokenType.FloorDivEqual,
    TokenType.PercentEqual,
    TokenType.CaretEqual,
    TokenType.ConcatEqual,
]));

export class LuauLexerError extends Error {
    /**
     * @param {string} message
     * @param {{ line: number, column: number, offset: number }} pos
     * @param {string} [source]
     */
    constructor(message, pos, source = '') {
        super(`LuauLexerError [${pos.line}:${pos.column}]: ${message}`);
        this.name = 'LuauLexerError';
        this.rawMessage = message;
        this.line = pos.line;
        this.column = pos.column;
        this.offset = pos.offset;
        this.source = source;
    }

    /**
     * Format error beserta cuplikan baris kode sumber untuk debugging.
     */
    format() {
        if (!this.source) return this.message;
        const lines = this.source.split(/\r\n|\n|\r/);
        const targetLine = lines[this.line - 1] ?? '';
        const lineNumStr = String(this.line);
        const pad = ' '.repeat(lineNumStr.length);
        const caretOffset = Math.max(0, this.column - 1);
        return [
            this.message,
            `${pad} |`,
            `${lineNumStr} | ${targetLine}`,
            `${pad} | ${' '.repeat(caretOffset)}^`,
        ].join('\n');
    }
}
