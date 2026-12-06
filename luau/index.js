// src/luau/index.js
// Tahap 6: Public API terpadu untuk Luau VM Obfuscator (Tahap 1 -> Tahap 5).

import { tokenize, LuauLexer, TokenType, LuauLexerError } from './lexer/index.js';
import { parse, LuauParser, NodeType, LuauParseError } from './parser/index.js';
import { compile, LuauCompiler, disassemble, OpCode, LuauCompileError } from './compiler/index.js';
import { protect, DEFAULT_PROTECTION_OPTIONS } from './obfuscator/index.js';
import { emitLuauVM, serializeBundle, wrapAzFrame, unwrapAzFrame } from './vm/index.js';
import { minifyLuau } from './minifier/index.js';

export const PRESETS = Object.freeze({
    light: Object.freeze({
        splitStrings: false,
        splitPayload: false,
        controlFlow: false,
        deadBlocks: false,
        opaquePredicates: false,
        fakeConstants: 2,
        shuffleConstants: true,
        encryptStrings: true,
        lazyStrings: false,
        superOperators: false,
        randomizeOpcodes: true,
        dynamicOpcodes: false,
        decoyHandlers: false,
        mutateHandlers: false,
        encodeOperands: true,
        stripUnusedOpcodes: true,
        antiTamper: true,
        antiHook: false,
        antiBeautify: false,
        flattenDispatch: false,
        bindIntegrityKey: false,
        mbaExpressions: false,
        antiEnvTamper: false,
        wipePayload: true,
        encryptRegisters: false,
        multiLayerStub: false,
        runtimeIntegrity: false,
        hardenedFsm: false,
        encryptUpvalues: true,
        decoyProtos: false,
        bindProtoChecksum: false,
        stackCanaries: false,
        antiTiming: false,
        aztEnvelope: false,
        stringCipher3Pass: false,
        stringCipherMode: 'rolling',
        doubleStringEncryption: false,
        stringAuthTag: false,
    }),
    medium: Object.freeze({
        splitStrings: true,
        stringSplitMinLength: 5,
        stringSplitMinParts: 2,
        stringSplitMaxParts: 4,
        splitPayload: true,
        controlFlow: true,
        deadBlocks: true,
        maxDeadBlocks: 2,
        opaquePredicates: true,
        fakeConstants: 6,
        shuffleConstants: true,
        encryptStrings: true,
        lazyStrings: true,
        superOperators: true,
        maxSuperOperators: 8,
        minSuperOpFrequency: 2,
        randomizeOpcodes: true,
        dynamicOpcodes: true,
        decoyHandlers: true,
        maxDecoyHandlers: 6,
        mutateHandlers: true,
        encodeOperands: true,
        stripUnusedOpcodes: true,
        antiTamper: true,
        antiHook: true,
        antiBeautify: true,
        flattenDispatch: true,
        bindIntegrityKey: true,
        mbaExpressions: true,
        antiEnvTamper: true,
        wipePayload: true,
        encryptRegisters: true,
        multiLayerStub: true,
        runtimeIntegrity: true,
        hardenedFsm: true,
        encryptUpvalues: true,
        decoyProtos: true,
        maxDecoyProtos: 3,
        bindProtoChecksum: true,
        stackCanaries: true,
        antiTiming: true,
        aztEnvelope: false,
        stringCipher3Pass: false,
        stringCipherMode: 'rolling',
        doubleStringEncryption: false,
        stringAuthTag: false,
    }),
    maximum: Object.freeze({
        splitStrings: true,
        stringSplitMinLength: 4,
        stringSplitMinParts: 3,
        stringSplitMaxParts: 6,
        splitPayload: true,
        controlFlow: true,
        deadBlocks: true,
        maxDeadBlocks: 6,
        opaquePredicates: true,
        fakeConstants: 16,
        shuffleConstants: true,
        encryptStrings: true,
        lazyStrings: true,
        superOperators: true,
        maxSuperOperators: 16,
        minSuperOpFrequency: 1,
        randomizeOpcodes: true,
        dynamicOpcodes: true,
        decoyHandlers: true,
        maxDecoyHandlers: 12,
        mutateHandlers: true,
        encodeOperands: true,
        stripUnusedOpcodes: true,
        antiTamper: true,
        antiHook: true,
        antiBeautify: true,
        flattenDispatch: true,
        bindIntegrityKey: true,
        mbaExpressions: true,
        antiEnvTamper: true,
        wipePayload: true,
        encryptRegisters: true,
        multiLayerStub: true,
        runtimeIntegrity: true,
        hardenedFsm: true,
        encryptUpvalues: true,
        decoyProtos: true,
        maxDecoyProtos: 6,
        bindProtoChecksum: true,
        stackCanaries: true,
        antiTiming: true,
        aztEnvelope: true,
        stringCipher3Pass: true,
        stringCipherMode: 'azt3',
        doubleStringEncryption: true,
        stringAuthTag: true,
    }),
});

/**
 * Pipeline penuh Luau VM Obfuscator:
 *   Luau Source -> Lexer -> Parser (AST) -> Compiler (Custom VM Bytecode)
 *               -> VM Protection Passes -> Encrypted Binary Serializer
 *               -> Standalone Polymorphic Luau VM Script.
 *
 * @param {string} source - Kode sumber Luau
 * @param {object} [options]
 * @param {'light'|'medium'|'maximum'} [options.preset='medium']
 * @param {number} [options.seed]
 * @param {boolean} [options.minify=true]
 * @param {string} [options.watermark]
 * @param {string} [options.chunkName='<main>']
 */
export function obfuscateLuau(source, options = {}) {
    const presetName = options.preset || 'medium';
    const presetConfig = PRESETS[presetName];
    if (!presetConfig) {
        throw new Error(`Unknown preset '${presetName}'. Valid presets: ${Object.keys(PRESETS).join(', ')}`);
    }

    const {
        preset: _p,
        minify = true,
        compactNames,
        watermark,
        chunkName = '<main>',
        ...overrides
    } = options;

    const proto = compile(source, { chunkName });
    const protectionOptions = {
        ...DEFAULT_PROTECTION_OPTIONS,
        ...presetConfig,
        ...overrides,
    };

    const bundle = protect(proto, protectionOptions);
    const emitted = emitLuauVM(bundle, {
        minify,
        compactNames,
        watermark,
    });

    return {
        code: emitted.code,
        seed: bundle.seed,
        preset: presetName,
        stats: {
            ...bundle.stats,
            rawBytecodeBytes: emitted.serialized.rawByteLength,
            outputSizeChars: emitted.code.length,
            minifyStats: emitted.minifyStats,
            decoyProtoCount: emitted.serialized.decoyProtoCount,
            upvaluesEncrypted: emitted.serialized.upvaluesEncrypted,
            stringCipher3Pass: Boolean(bundle.profile.constantCipher && bundle.profile.constantCipher.mode === 'azt3'),
            stringCipherMode: (bundle.profile.constantCipher && bundle.profile.constantCipher.mode) || 'rolling',
            doubleStringEncryption: Boolean(bundle.profile.constantCipher && bundle.profile.constantCipher.doubleLayer),
            stringAuthTag: Boolean(bundle.profile.constantCipher && bundle.profile.constantCipher.authTag),
            aztEnvelopeEnabled: Boolean(emitted.serialized.aztEnvelope),
            payloadEncoding: emitted.serialized.payloadEncoding,
            aztCompLen: emitted.serialized.aztEnvelope ? emitted.serialized.aztEnvelope.compLen : null,
            aztRawLen: emitted.serialized.aztEnvelope ? emitted.serialized.aztEnvelope.rawLen : null,
        },
        serialized: emitted.serialized,
        bundle,
    };
}

/**
 * Helper singkat yang langsung mengembalikan string kode Luau terobfuskasi.
 * @param {string} source
 * @param {object} [options]
 */
export function obfuscateLuauCode(source, options = {}) {
    return obfuscateLuau(source, options).code;
}

export {
    // Stage 1: Lexer
    tokenize,
    LuauLexer,
    TokenType,
    LuauLexerError,
    // Stage 2: Parser
    parse,
    LuauParser,
    NodeType,
    LuauParseError,
    // Stage 3: Compiler
    compile,
    LuauCompiler,
    disassemble,
    OpCode,
    LuauCompileError,
    // Stage 4: Obfuscator Passes
    protect,
    DEFAULT_PROTECTION_OPTIONS,
    // Stage 5: Serializer & VM Emitter
    serializeBundle,
    emitLuauVM,
    // Tier 5: AZT-style envelope codec
    wrapAzFrame,
    unwrapAzFrame,
    // Minifier
    minifyLuau,
};
