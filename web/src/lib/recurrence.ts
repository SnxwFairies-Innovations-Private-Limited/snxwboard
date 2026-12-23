export const REPEAT_RULES = ["none", "weekly", "monthly", "quarterly", "yearly", "tds", "tds_return"] as const;
export type RepeatRule = (typeof REPEAT_RULES)[number];

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TDS_RETURN_MONTHS = [0, 4, 6, 9];

export function isIsoDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function clampedDate(year: number, month: number, day: number): string {
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(day, lastDay))).toISOString().slice(0, 10);
}

function parts(date: string): [number, number, number] {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return [year, month - 1, day];
}

export function addDays(date: string, days: number): string {
  const [year, month, day] = parts(date);
  return new Date(Date.UTC(year, month, day + days)).toISOString().slice(0, 10);
}

export function dayDiff(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

function firstMatch(from: string, dateInMonth: (year: number, month: number) => string | null): string {
  const [year, month] = parts(from);
  for (let offset = 0; offset <= 12; offset += 1) {
    const base = new Date(Date.UTC(year, month + offset, 1));
    const candidate = dateInMonth(base.getUTCFullYear(), base.getUTCMonth());
    if (candidate && candidate >= from) return candidate;
  }
  throw new Error("no due date within a year");
}

function tdsPaymentOnOrAfter(from: string): string {
  return firstMatch(from, (year, month) => clampedDate(year, month, month === 3 ? 30 : 7));
}

function tdsReturnOnOrAfter(from: string): string {
  return firstMatch(from, (year, month) =>
    TDS_RETURN_MONTHS.includes(month) ? clampedDate(year, month, 31) : null,
  );
}

export function nextDueDate(due: string, rule: RepeatRule, anchorDay?: number | null): string | null {
  const [year, month, day] = parts(due);
  const anchor = anchorDay ?? day;
  switch (rule) {
    case "weekly":
      return addDays(due, 7);
    case "monthly":
      return clampedDate(year, month + 1, anchor);
    case "quarterly":
      return clampedDate(year, month + 3, anchor);
    case "yearly":
      return clampedDate(year, month + 12, anchor);
    case "tds":
      return tdsPaymentOnOrAfter(addDays(due, 1));
    case "tds_return":
      return tdsReturnOnOrAfter(addDays(due, 1));
    default:
      return null;
  }
}

export interface CompliancePreset {
  key: string;
  label: string;
  rule: RepeatRule;
  first: (today: string) => string;
}

const monthlyOn = (day: number) => (today: string) =>
  firstMatch(today, (year, month) => clampedDate(year, month, day));
const yearlyOn = (dueMonth: number, day: number) => (today: string) =>
  firstMatch(today, (year, month) => (month === dueMonth ? clampedDate(year, month, day) : null));

export const COMPLIANCE_PRESETS: readonly CompliancePreset[] = [
  { key: "tds_payment", label: "TDS payment", rule: "tds", first: tdsPaymentOnOrAfter },
  { key: "tds_return", label: "TDS return", rule: "tds_return", first: tdsReturnOnOrAfter },
  { key: "gstr1", label: "GSTR-1 (monthly)", rule: "monthly", first: monthlyOn(11) },
  { key: "gstr3b", label: "GSTR-3B (monthly)", rule: "monthly", first: monthlyOn(20) },
  { key: "pf", label: "PF ECR and payment", rule: "monthly", first: monthlyOn(15) },
  { key: "esic", label: "ESIC contribution", rule: "monthly", first: monthlyOn(15) },
  {
    key: "advance_tax",
    label: "Advance tax",
    rule: "quarterly",
    first: (today) =>
      firstMatch(today, (year, month) => (month % 3 === 2 ? clampedDate(year, month, 15) : null)),
  },
  { key: "gstr9", label: "GSTR-9 (annual)", rule: "yearly", first: yearlyOn(11, 31) },
  { key: "agm", label: "AGM", rule: "yearly", first: yearlyOn(8, 30) },
  { key: "aoc4", label: "AOC-4", rule: "yearly", first: yearlyOn(9, 30) },
  { key: "mgt7", label: "MGT-7 / MGT-7A", rule: "yearly", first: yearlyOn(10, 29) },
  { key: "itr", label: "Income Tax Return (company)", rule: "yearly", first: yearlyOn(9, 31) },
];

export const COMPLIANCE_NOTE = "Confirm the date and whether it applies with your CA.";

export function todayInIndia(now = new Date()): string {
  return new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}
