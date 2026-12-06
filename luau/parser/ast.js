// src/luau/parser/ast.js
// Tahap 2: Definisi AST Node Types dan Error untuk Luau Parser.

export const NodeType = Object.freeze({
    // Root
    Chunk: 'Chunk',

    // Statements
    LocalStatement: 'LocalStatement',
    AssignmentStatement: 'AssignmentStatement',
    CompoundAssignmentStatement: 'CompoundAssignmentStatement',
    CallStatement: 'CallStatement',
    FunctionDeclaration: 'FunctionDeclaration',
    IfStatement: 'IfStatement',
    WhileStatement: 'WhileStatement',
    RepeatStatement: 'RepeatStatement',
    DoStatement: 'DoStatement',
    ForNumericStatement: 'ForNumericStatement',
    ForGenericStatement: 'ForGenericStatement',
    ReturnStatement: 'ReturnStatement',
    BreakStatement: 'BreakStatement',
    ContinueStatement: 'ContinueStatement',
    TypeAliasStatement: 'TypeAliasStatement',

    // Expressions
    Identifier: 'Identifier',
    NumericLiteral: 'NumericLiteral',
    StringLiteral: 'StringLiteral',
    BooleanLiteral: 'BooleanLiteral',
    NilLiteral: 'NilLiteral',
    VarargLiteral: 'VarargLiteral',
    InterpolatedStringExpression: 'InterpolatedStringExpression',
    FunctionExpression: 'FunctionExpression',
    TableConstructorExpression: 'TableConstructorExpression',
    TableKey: 'TableKey',
    TableKeyString: 'TableKeyString',
    TableValue: 'TableValue',
    UnaryExpression: 'UnaryExpression',
    BinaryExpression: 'BinaryExpression',
    LogicalExpression: 'LogicalExpression',
    MemberExpression: 'MemberExpression',
    IndexExpression: 'IndexExpression',
    CallExpression: 'CallExpression',
    MethodCallExpression: 'MethodCallExpression',
    IfExpression: 'IfExpression',
    TypeCastExpression: 'TypeCastExpression',
    GroupExpression: 'GroupExpression',

    // Auxiliary
    Binding: 'Binding',         // name + optional typeAnnotation
    Attribute: 'Attribute',     // @native, @checked, @[...]

    // Type Annotations (Luau)
    TypeReference: 'TypeReference',
    TypeSingleton: 'TypeSingleton',
    TypeOptional: 'TypeOptional',
    TypeUnion: 'TypeUnion',
    TypeIntersection: 'TypeIntersection',
    TypeTable: 'TypeTable',
    TypeTableProperty: 'TypeTableProperty',
    TypeTableIndexer: 'TypeTableIndexer',
    TypeFunction: 'TypeFunction',
    TypeTypeof: 'TypeTypeof',
    TypeVariadic: 'TypeVariadic',
    TypeGenericPack: 'TypeGenericPack',
    TypePack: 'TypePack',
    TypeGenericParam: 'TypeGenericParam',
});

export class LuauParseError extends Error {
    /**
     * @param {string} message
     * @param {{ line: number, column: number, offset: number }} pos
     * @param {string} [source]
     */
    constructor(message, pos, source = '') {
        super(`LuauParseError [${pos.line}:${pos.column}]: ${message}`);
        this.name = 'LuauParseError';
        this.rawMessage = message;
        this.line = pos.line;
        this.column = pos.column;
        this.offset = pos.offset;
        this.source = source;
    }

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

export function makeLoc(startLoc, endLoc) {
    return {
        start: startLoc.start ?? startLoc,
        end: endLoc.end ?? endLoc,
    };
}
