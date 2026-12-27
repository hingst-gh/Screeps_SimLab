// sim/engine/prng.ts — Deterministic seeded PRNG (mulberry32) and object ID generator.

export type PrngFn = (() => number) & {
  getState(): number;
  setState(s: number): void;
};

export function createPrng(seed: number, initialState?: number): PrngFn {
  let state = (initialState !== undefined ? initialState : seed) >>> 0;
  const fn = (() => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }) as PrngFn;
  fn.getState = () => state;
  fn.setState = (s: number) => {
    state = s >>> 0;
  };
  return fn;
}

export class IdGenerator {
  private prefix: string;
  private counter: number;

  constructor(seed: number, counter = 1, prefix?: string) {
    const s = (seed >>> 0).toString(16).padStart(8, "0");
    this.prefix = prefix ?? s.slice(0, 8);
    this.counter = counter;
  }

  getPrefix(): string {
    return this.prefix;
  }

  setPrefix(prefix: string): void {
    this.prefix = prefix;
  }

  getCounter(): number {
    return this.counter;
  }

  setCounter(counter: number): void {
    this.counter = counter;
  }

  nextId(): string {
    const c = (this.counter++).toString(16).padStart(16, "0");
    return `${this.prefix}${c}`;
  }
}
