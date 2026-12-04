import { describe, expect, it } from "vitest";
import { threeWayMerge } from "@monocle/core";

describe("three-way merge", () => {
  it("takes non-overlapping changes from both sides and an identical change once", () => {
    const base = "a\nb\nc\nd\ne\n";
    expect(threeWayMerge(base, "A\nb\nc\nd\ne\nf\n", "A\nb\nc\nD\ne\n")).toEqual({ content: "A\nb\nc\nD\ne\nf\n", conflicts: 0 });
  });

  it("marks insertions at the same place and edits to adjacent lines as conflicts, terminating unterminated lines", () => {
    expect(threeWayMerge("a\n", "a\nmine", "a\ntheirs")).toEqual({
      content: "a\n<<<<<<< current note\nmine\n=======\ntheirs\n>>>>>>> proposed change\n",
      conflicts: 1,
    });
    expect(threeWayMerge("a\nb\nc\nd\n", "a\nB\nc\nd\n", "a\nb\nc\nD\n").conflicts).toBe(0);
    expect(threeWayMerge("a\nb\nc\nd\n", "a\nB\nc\nd\n", "a\nb\nC\nd\n").conflicts).toBe(1);
  });
});
