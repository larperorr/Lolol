// src/luau/obfuscator/index.js
export { protect, DEFAULT_PROTECTION_OPTIONS } from './pipeline.js';
export { SeededRng } from './prng.js';
export { runStringSplitPass } from './stringsplit.js';
export { runControlFlowPass } from './controlflow.js';
export {
    runConstantsPass,
    createConstantCipher,
    encryptStringBytes,
    decryptStringBytes,
} from './constants.js';
export {
    aztSha256,
    aztHmacSha256,
    aztRc4,
    aztSha2064Stream,
    encryptString3Pass,
    decryptString3Pass,
    encryptBytes3Pass,
    decryptBytes3Pass,
    encryptStringTier7,
    decryptStringTier7,
    rollingXorBytes,
    createMathPuzzle,
    solveMathPuzzle,
} from './hashSuite.js';
export { runSuperOperatorsPass, SUPER_OP_BASE } from './superoperators.js';
export { runPolymorphismPass } from './polymorph.js';
