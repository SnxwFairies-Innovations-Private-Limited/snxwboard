import { describe, expect, it } from "vitest";
import { COMPLIANCE_PRESETS, isIsoDate, nextDueDate, todayInIndia } from "../src/recurrence";

describe("recurrence", () => {
  it("keeps the original day of the month after a short month", () => {
    expect(nextDueDate("2027-01-31", "monthly", 31)).toBe("2027-02-28");
    expect(nextDueDate("2027-02-28", "monthly", 31)).toBe("2027-03-31");
    expect(nextDueDate("2026-11-30", "quarterly", 30)).toBe("2027-02-28");
    expect(nextDueDate("2028-02-29", "yearly", 29)).toBe("2029-02-28");
    expect(nextDueDate("2026-12-28", "weekly")).toBe("2027-01-04");
    expect(nextDueDate("2026-12-28", "none")).toBeNull();
  });

  it("follows the TDS payment and return calendars", () => {
    expect(nextDueDate("2027-02-07", "tds")).toBe("2027-03-07");
    expect(nextDueDate("2027-03-07", "tds")).toBe("2027-04-30");
    expect(nextDueDate("2027-04-30", "tds")).toBe("2027-05-07");
    const returns = ["2027-01-31"];
    while (returns.length < 5) returns.push(nextDueDate(returns[returns.length - 1], "tds_return")!);
    expect(returns).toEqual(["2027-01-31", "2027-05-31", "2027-07-31", "2027-10-31", "2028-01-31"]);
  });

  it("picks the first preset date on or after today", () => {
    const first = (key: string, today: string) => COMPLIANCE_PRESETS.find((p) => p.key === key)!.first(today);
    expect(first("tds_payment", "2027-01-05")).toBe("2027-01-07");
    expect(first("tds_payment", "2027-03-08")).toBe("2027-04-30");
    expect(first("tds_return", "2026-12-23")).toBe("2027-01-31");
    expect(first("gstr3b", "2026-12-20")).toBe("2026-12-20");
    expect(first("gstr3b", "2026-12-21")).toBe("2027-01-20");
    expect(first("advance_tax", "2026-12-23")).toBe("2027-03-15");
    expect(first("gstr9", "2026-12-23")).toBe("2026-12-31");
    expect(first("agm", "2026-12-23")).toBe("2027-09-30");
  });

  it("validates dates and uses the Indian calendar day", () => {
    expect(isIsoDate("2027-02-29")).toBe(false);
    expect(isIsoDate("2028-02-29")).toBe(true);
    expect(todayInIndia(new Date("2026-12-23T19:00:00Z"))).toBe("2026-12-24");
  });
});
