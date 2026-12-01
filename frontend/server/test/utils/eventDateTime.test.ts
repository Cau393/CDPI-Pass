import { describe, it, expect } from "vitest";
import { startOfBrazilDay } from "../../utils/eventDateTime";

describe("startOfBrazilDay", () => {
  it("still the previous Brazil day just before 00:00 UTC-3", () => {
    expect(startOfBrazilDay(new Date("2026-12-01T02:59:00Z")).toISOString()).toBe(
      "2026-11-30T03:00:00.000Z",
    );
  });

  it("is itself at exactly 00:00 UTC-3", () => {
    expect(startOfBrazilDay(new Date("2026-12-01T03:00:00Z")).toISOString()).toBe(
      "2026-12-01T03:00:00.000Z",
    );
  });

  it("mid-day maps to that day's midnight", () => {
    expect(startOfBrazilDay(new Date("2026-12-01T15:30:00Z")).toISOString()).toBe(
      "2026-12-01T03:00:00.000Z",
    );
  });

  it("rolls over month and year", () => {
    expect(startOfBrazilDay(new Date("2027-01-01T02:00:00Z")).toISOString()).toBe(
      "2026-12-31T03:00:00.000Z",
    );
  });

  it("one millisecond after the boundary stays on the same Brazil day", () => {
    expect(startOfBrazilDay(new Date("2026-12-01T03:00:00.001Z")).toISOString()).toBe(
      "2026-12-01T03:00:00.000Z",
    );
  });
});
