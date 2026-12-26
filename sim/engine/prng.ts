// sim/engine/prng.ts — Deterministic seeded PRNG (mulberry32) and object ID generator.

export function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class IdGenerator {
  private prefix: string;
  private counter: number;

  constructor(seed: number) {
    const s = (seed >>> 0).toString(16).padStart(8, "0");
    this.prefix = s.slice(0, 8);
    this.counter = 1;
  }

  nextId(): string {
    const c = (this.counter++).toString(16).padStart(16, "0");
    return `${this.prefix}${c}`;
  }
}
