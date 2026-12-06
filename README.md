# Larpfuscator

Luau obfuscator with Virtualization and anti tampering.

Source code goes through Lexer → Parser → Compiler (custom register-based VM
bytecode) → protection passes → encrypted binary payload → a standalone
polymorphic Luau VM script. Nothing of the original code survives in the output
except an encrypted bytecode blob and a self-contained interpreter whose shape
changes on every build.

## Usage

```js
import { obfuscateLuau } from './luau/index.js';

const { code, stats } = obfuscateLuau(source, {
    preset: 'medium', // 'light' | 'medium' | 'maximum'
    seed: 12345,      // optional, for reproducible builds
    minify: true,
    watermark: '-- (c) you',
});
```

Individual protection flags can be overridden on top of any preset, e.g.
`{ preset: 'light', antiTiming: true, decoyProtos: true }`.

## Web (GitHub Pages)

`index.html` is a 100% client-side workspace that runs the full engine
(`luau/index.js`) in the browser via ES modules — no build step, no server.

- **Local preview:** serve the repo root over HTTP (ES modules do not work
  from `file://`), e.g. `python3 -m http.server 8000`, then open
  `http://localhost:8000`.
- **GitHub Pages:** enable **Settings → Pages → Source: GitHub Actions**,
  then merge/push to `main`. The workflow in `.github/workflows/pages.yml`
  deploys the repo root automatically. No build is required.

## Protection layers

**Tier 1 — core obfuscation**
- String constant splitting & encrypted payload splitting (shuffled Base64, custom alphabet per build)
- Control-flow obfuscation: basic-block shuffling, dead blocks, opaque predicates
- Constant pool: fake constants, shuffled pool, rolling-XOR string encryption, lazy on-demand decryption
- Super-operators (instruction pair fusion), randomized virtual opcodes, PC-dependent rolling opcode cipher
- Decoy handlers in the dispatch tree, handler code mutation, per-opcode operand bias encoding (MBA optional)
- Anti-tamper (magic + checksum), anti-hook (pcall/xpcall/debug/builtin probes), anti-beautify

**Tier 2 — VM hardening**
- Encrypted dispatch state machine (control-flow flattened VM loop)
- Silent checksum key-binding (patching any check breaks decryption)
- MBA / split-constant operand decoding
- Anti-environment tamper (library proxy/metatable detection)
- Payload & key material wiped from memory after load

**Tier 3**
- Affine register-file scrambling (sparse hash registers)
- 2-stage shuffled builtin bootstrapper + Layer 2 transposition envelope
- Runtime integrity heartbeat (mid-execution hook checks inside the VM loop)
- Hardened FSM: opaque S_BOOT prologue + decoy trap states

**Tier 4**
- `encryptUpvalues` — upvalue descriptors XOR-encrypted with per-position/per-proto bias
- `decoyProtos` — unreferenced fake child protos full of plausible junk bytecode, to flood static analyzers
- `bindProtoChecksum` — per-proto content checksum: verified at load **and** mixed into the rolling
  opcode decode mask, so patching a single bytecode byte yields a loud error or garbage decode —
  even if the explicit anti-tamper check is stripped
- `stackCanaries` — hidden canaries in negative register slots (outside compiler reach), verified by
  the heartbeat: catches register-file pokes and bulk memory wipes
- `antiTiming` — self-calibrating timing baseline vs periodic mini-workloads in the heartbeat:
  detects single-step debuggers and heavy hook instrumentation

**Tier 5**
- `aztEnvelope` — AZT-style outer payload envelope applied *outside* Layer 1/Layer 2:
  NibbleRot → Delta → 2-round byte Feistel → LZ77-RLE → Safe Base85 + dictionary
  token substitution, framed as `[#AZT^...^AZURE#]`. Per-build codec parameters
  (rotation, masks, Feistel keys) and dictionary come from the build seed.
  Off by default (`light`/`medium`), on by default in `maximum`; can be forced
  with `{ aztEnvelope: true }`. This is a compatibility port of the AZT codec
  chain (`luau/vm/aztCodec.js`) — the heavyweight AZT crypto (XTEA-16, Dual
  S-Box, RC4/SHA-512, SHA-2064, per-chunk HMAC vault/BootVM) is intentionally
  not included; Layer 1 + Layer 2 + anti-tamper already cover that role.
  Note: since the transforms run before LZ77, encrypted payloads are mostly
  incompressible (LZ is near-literal), but Base85 (5 chars / 4 bytes) still
  beats the shuffled Base64 (4 chars / 3 bytes) on size.

**Tier 6**
- `stringCipher3Pass` — AZT-style 3-pass per-string encryption replacing the
  rolling-XOR string cipher: (1) rolling XOR keyed by a per-string math-puzzle
  secret (`c = a·x + b mod 65521`, only `aInv/b/c` stored), (2) RC4-drop32 keyed
  by `HMAC-SHA256(masterKey, msg2)`, (3) XOR with a 258-byte custom stream
  (`SHA256(seed‖msg2‖counter)` blocks). Includes a pure-Luau SHA-256/HMAC/RC4
  decryptor in the emitted VM (bit32-accelerated when available, arithmetic
  fallback otherwise). Off by default (`light`/`medium`), on in `maximum`;
  force with `{ stringCipher3Pass: true }` (implies string encryption even if
  `encryptStrings: false`). Note: this is obfuscation — the master key is
  embedded in the output like the bytecode key — and lazy decrypt runs the
  hash suite per string access, so prefer it where runtime cost is acceptable.

**Tier 7**
- `stringCipherMode` — selects the primary string cipher: `'rolling'` (default,
  legacy rolling XOR), `'azt3'` (the Tier 6 3-pass chain), or `'rc4hmac'`
  (RC4-drop64 keyed by `HMAC-SHA256(masterKey, [protoId u16LE ‖ constIdx u16LE])`).
  `stringCipher3Pass: true` still maps to `'azt3'` for compatibility.
- `doubleStringEncryption` — adds an inner rolling-XOR layer under the primary
  cipher (`azt3`/`rc4hmac` only; no-op for `rolling`). Decryption unwraps it
  after the primary pass.
- `stringAuthTag` — per-string 4-byte truncated `HMAC-SHA256(masterKey, msg‖cipher)`
  stored after the ciphertext and verified before decryption; mismatch raises a
  VM error, so tampering with key or payload is detected at runtime.
- Off by default (`light`/`medium`); the `maximum` preset enables
  `azt3` + double-layer + auth tag. Enabling any Tier 6/7 mode implies string
  encryption and embeds the pure-Luau SHA-256/HMAC/RC4 helpers. With all Tier 7
  options off, output is byte-identical to the Tier 6 build.

## Notes

- The runtime targets Luau (Roblox). The generated script also runs on Lua 5.1/LuaJIT
  (used for testing), where some guards degrade gracefully.
- `bindProtoChecksum` requires `dynamicOpcodes` (it piggybacks on the rolling opcode cipher)
  and is auto-disabled otherwise.
- Anti-timing assumes an interpreted VM (Roblox Luau); the 40–60× slack + two-consecutive-trip
  rule avoids false positives from GC pauses and normal JIT variance.
