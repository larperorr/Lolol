// src/luau/obfuscator/prng.js
// Tahap 4: Seeded PRNG deterministik (Mulberry32) untuk proteksi VM yang reproducible.

export class SeededRng {
    /**
     * @param {number} [seed]
     */
    constructor(seed = Date.now()) {
        this.initialSeed = (seed >>> 0) || 0x9e3779b9;
        this.state = this.initialSeed;
    }

    /**
     * Menghasilkan float acak di rentang [0, 1).
     */
    next() {
        let t = (this.state += 0x6d2b79f5);
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }

    /**
     * Menghasilkan integer acak inklusif di rentang [min, max].
     */
    int(min, max) {
        if (max <= min) return min;
        return min + Math.floor(this.next() * (max - min + 1));
    }

    /**
     * Menghasilkan array byte acak (0..255) sepanjang `count`.
     */
    bytes(count) {
        const out = new Array(count);
        for (let i = 0; i < count; i++) {
            out[i] = this.int(0, 255);
        }
        return out;
    }

    /**
     * True dengan probabilitas `probability` (0..1).
     */
    chance(probability) {
        return this.next() < probability;
    }

    /**
     * Memilih satu elemen acak dari array.
     */
    pick(array) {
        return array[this.int(0, array.length - 1)];
    }

    /**
     * Fisher-Yates shuffle in-place dan mengembalikan array yang sama.
     */
    shuffle(array) {
        for (let i = array.length - 1; i > 0; i--) {
            const j = this.int(0, i);
            const tmp = array[i];
            array[i] = array[j];
            array[j] = tmp;
        }
        return array;
    }
}
