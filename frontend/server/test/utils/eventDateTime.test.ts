import { describe, it, expect } from "vitest";
import { certificateReleaseCutoff, startOfBrazilDay } from "../../utils/eventDateTime";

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

describe("certificateReleaseCutoff (21:30 America/Sao_Paulo on the event day)", () => {
  const cutoff = (iso: string) => certificateReleaseCutoff(new Date(iso)).toISOString();

  it("21:29:59.999 BRT: the day's events are not released yet (cutoff = that day's 00:00)", () => {
    expect(cutoff("2026-12-03T00:29:59.999Z")).toBe("2026-12-02T03:00:00.000Z");
  });

  it("exactly 21:30 BRT: the day's events are released (cutoff = next day's 00:00)", () => {
    expect(cutoff("2026-12-03T00:30:00.000Z")).toBe("2026-12-03T03:00:00.000Z");
  });

  it("23:59 BRT stays released", () => {
    expect(cutoff("2026-12-03T02:59:00.000Z")).toBe("2026-12-03T03:00:00.000Z");
  });

  it("00:00 BRT next day: that new day's events are not released", () => {
    expect(cutoff("2026-12-03T03:00:00.000Z")).toBe("2026-12-03T03:00:00.000Z");
  });

  it("mid-day: only earlier days are released", () => {
    expect(cutoff("2026-12-03T15:00:00.000Z")).toBe("2026-12-03T03:00:00.000Z");
  });

  it("rolls over the year at 21:30 BRT on Dec 31", () => {
    expect(cutoff("2027-01-01T00:30:00.000Z")).toBe("2027-01-01T03:00:00.000Z");
  });

  it("an event at 20:00 BRT is released at 21:30 the same evening, not at 21:29", () => {
    const eventDate = new Date("2026-12-02T23:00:00.000Z"); // 2026-12-02 20:00 BRT
    expect(eventDate < certificateReleaseCutoff(new Date("2026-12-03T00:29:00.000Z"))).toBe(false);
    expect(eventDate < certificateReleaseCutoff(new Date("2026-12-03T00:30:00.000Z"))).toBe(true);
  });
});
