import { describe, expect, it } from "vitest";
import { mirrorTitle } from "../src/mirror.js";

describe("mirrorTitle", () => {
  it("puts the Paperclip identifier in brackets at the end", () => {
    expect(mirrorTitle({ title: "Approve the Q1 budget", identifier: "PCL-102" })).toBe("Approve the Q1 budget [PCL-102]");
  });

  it("keeps the bare title when the issue has no identifier", () => {
    expect(mirrorTitle({ title: "Approve the Q1 budget", identifier: null })).toBe("Approve the Q1 budget");
  });
});
