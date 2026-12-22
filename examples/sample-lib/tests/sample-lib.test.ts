import { describe, expect, it } from "vitest";
import { add, combineFlags, evalScore, isZero, logicAnd } from "../src/index";

describe("evalScore", () => {
  it("handles boundary true cases", () => {
    expect(evalScore(50)).toBe(true);
    expect(evalScore(0)).toBe(true);
  });

  it("handles non-edge false", () => {
    expect(evalScore(49)).toBe(false);
  });
});

describe("add", () => {
  it("adds numbers", () => {
    expect(add(1, 2)).toBe(3);
  });
});

describe("logicAnd", () => {
  it("and true/false", () => {
    expect(logicAnd(true, false)).toBe(false);
  });
});

describe("isZero", () => {
  it("checks zero", () => {
    expect(isZero(0)).toBe(true);
  });
});

describe("combineFlags (weak)", () => {
  it("only checks x=false (so DEFAULT_FLAG mutations may survive)", () => {
    expect(combineFlags(false)).toBe(false);
  });
});
