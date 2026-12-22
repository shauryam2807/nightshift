export function evalScore(score: number): boolean {
  if (score >= 50) {
    return true;
  }
  return score === 0;
}

export function add(a: number, b: number): number {
  return a + b;
}

export function logicAnd(a: boolean, b: boolean): boolean {
  return a && b;
}

export function isZero(x: number): boolean {
  return x === 0;
}

// Intentionally weak coverage so some mutants survive.
export const DEFAULT_FLAG = true;

export function combineFlags(x: boolean): boolean {
  return x && DEFAULT_FLAG;
}
