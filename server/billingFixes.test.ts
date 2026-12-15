import { describe, expect, it } from "vitest";
import {
  continuationSheet,
  fillFromProgress,
  liveSheet,
  payAppDue,
  payAppProblems,
  paymentOutcome,
  periodBlocker,
  round2,
  sovChangeBlocker,
  sovInputProblems,
  type PriorApp,
  type SovLine,
} from "@shared/billing";
import { todaySummary } from "@shared/today";

const base: SovLine = { id: 1, itemNo: "1", description: "Erection", scheduledValue: 100000, sequenceTaskId: null, coItemId: null };
const credit: SovLine = { id: 2, itemNo: "CO-3", description: "Delete canopy", scheduledValue: -5000, sequenceTaskId: null, coItemId: 903 };
const sov = [base, credit];
const app = (number: number, status: string, lines: [number, number, number?][], retainagePct = 10): PriorApp => ({
  id: number,
  number,
  status,
  retainagePct,
  lines: lines.map(([sovLineId, workThisPeriod, storedMaterials]) => ({ sovLineId, workThisPeriod, storedMaterials: storedMaterials ?? 0 })),
});

describe("credit (deductive) change orders", () => {
  it("an unbilled credit line doesn't block submit", () => {
    const sheet = continuationSheet(sov, app(1, "draft", [[1, 10000]]), []);
    expect(payAppProblems(sov, sheet, 100000)).toEqual([]);
  });
  it("billing the credit in full is fine; past the credit or the wrong way is flagged", () => {
    expect(payAppProblems(sov, continuationSheet(sov, app(1, "draft", [[2, -5000]]), []), 100000)).toEqual([]);
    expect(payAppProblems(sov, continuationSheet(sov, app(1, "draft", [[2, -6000]]), []), 100000)).toEqual(["Item CO-3 Delete canopy is credited past 100 % (-6,000.00 of -5,000.00)"]);
    expect(payAppProblems(sov, continuationSheet(sov, app(1, "draft", [[2, 100]]), []), 100000)).toEqual(["Item CO-3 Delete canopy is a credit but billed above zero (100.00)"]);
  });
  it("a credit line shows a percent credited", () => {
    const row = continuationSheet(sov, app(1, "draft", [[2, -2500]]), []).rows[1];
    expect(row.pct).toBe(50);
  });
  it("a credit CO line may be negative on the schedule of values; a base line may not", () => {
    expect(sovInputProblems([{ itemNo: "CO-3", scheduledValue: -5000, coItemId: 903 }])).toEqual([]);
    expect(sovInputProblems([{ itemNo: "1", scheduledValue: -1, coItemId: null }])).toEqual(["Item 1 can't be negative — only a change order line can be a credit"]);
  });
  it("a billed credit can't be cut back below what's already credited, or removed", () => {
    const billed = new Map([[2, -3000]]);
    expect(sovChangeBlocker({ id: 2, itemNo: "CO-3", scheduledValue: -4000 }, billed)).toBeNull();
    expect(sovChangeBlocker({ id: 2, itemNo: "CO-3", scheduledValue: -2000 }, billed)).toBe("Item CO-3 is already credited -3,000.00 — the credit can't be less than that");
    expect(sovChangeBlocker({ id: 2, itemNo: "CO-3", scheduledValue: null }, billed)).toBe("Item CO-3 is already billed -3,000.00 — it can't be removed");
  });
});

describe("one change order goes on the schedule of values once", () => {
  it("the same CO twice is refused", () => {
    expect(sovInputProblems([{ itemNo: "CO-7", scheduledValue: 12000, coItemId: 7 }, { itemNo: "CO-7b", scheduledValue: 12000, coItemId: 7 }])).toEqual(["Change order CO-7 is on the schedule of values twice"]);
  });
});

describe("the draft editor adds up retainage like the saved app", () => {
  it("live totals equal the continuation sheet's, per-line rounding included", () => {
    const two: SovLine[] = [{ ...base, id: 1 }, { ...base, id: 2, itemNo: "2" }];
    for (const [w1, w2, rate] of [[10.05, 10.05, 10], [38306.85, 38306.8, 10], [1.25, 1.25, 10], [333.33, 666.67, 7.5], [0.15, 0.25, 5]]) {
      const a = app(1, "draft", [[1, w1], [2, w2]], rate);
      const saved = continuationSheet(two, a, [a]);
      const live = liveSheet(continuationSheet(two, app(1, "draft", [], rate), []).rows, new Map([[1, { workThisPeriod: w1, storedMaterials: 0 }], [2, { workThisPeriod: w2, storedMaterials: 0 }]]), rate);
      expect(live.totals.retainage).toBe(saved.totals.retainage);
      expect(live.totals.completedAndStored).toBe(saved.totals.completedAndStored);
    }
  });
  it("two lines at 10.05 and 10 % retainage: 2.02, not 2.01", () => {
    const two: SovLine[] = [{ ...base, id: 1 }, { ...base, id: 2, itemNo: "2" }];
    const live = liveSheet(continuationSheet(two, app(1, "draft", []), []).rows, new Map([[1, { workThisPeriod: 10.05, storedMaterials: 0 }], [2, { workThisPeriod: 10.05, storedMaterials: 0 }]]), 10);
    const a = app(1, "draft", [[1, 10.05], [2, 10.05]]);
    expect(live.totals.retainage).toBe(continuationSheet(two, a, [a]).totals.retainage);
    expect(live.totals.retainage).not.toBe(round2(20.1 * 0.1));
  });
});

describe("a draft's period must follow the previous app", () => {
  it("on or before the previous app's period end is refused", () => {
    expect(periodBlocker("2026-12-31", { number: 3, periodTo: "2026-11-30" })).toBeNull();
    expect(periodBlocker("2026-11-30", { number: 3, periodTo: "2026-11-30" })).toBe("The period must end after Pay App #3 (2026-11-30)");
    expect(periodBlocker("2026-11-15", { number: 3, periodTo: "2026-11-30" })).toBe("The period must end after Pay App #3 (2026-11-30)");
    expect(periodBlocker("2026-01-01", null)).toBeNull();
  });
});

describe("recording a payment", () => {
  it("paid in full marks paid; part payment keeps it open", () => {
    expect(paymentOutcome({ due: 1000, paidAmount: 1000, status: "submitted", approvedOn: null })).toEqual({ status: "paid" });
    expect(paymentOutcome({ due: 1000, paidAmount: 400, status: "approved", approvedOn: "2026-12-01" })).toEqual({ status: "approved" });
    expect(paymentOutcome({ due: 1000, paidAmount: 1000.01, status: "submitted", approvedOn: null })).toEqual({ error: "That's more than the 1,000.00 due" });
  });
  it("a credit app (negative due) can be settled", () => {
    expect(paymentOutcome({ due: -4500, paidAmount: -4500, status: "submitted", approvedOn: null })).toEqual({ status: "paid" });
    expect(paymentOutcome({ due: -4500, paidAmount: -1000, status: "submitted", approvedOn: null })).toEqual({ status: "submitted" });
    expect(paymentOutcome({ due: -4500, paidAmount: -5000, status: "submitted", approvedOn: null })).toEqual({ error: "That's more than the -4,500.00 credit" });
    expect(paymentOutcome({ due: -4500, paidAmount: 100, status: "submitted", approvedOn: null })).toEqual({ error: "This app is a credit of -4,500.00 — record what was credited as a negative amount" });
  });
  it("nothing due: recording 0 closes it", () => {
    expect(paymentOutcome({ due: 0, paidAmount: 0, status: "submitted", approvedOn: null })).toEqual({ status: "paid" });
  });
  it("correcting a paid app down goes back to approved only if it was approved", () => {
    expect(paymentOutcome({ due: 1000, paidAmount: 0, status: "paid", approvedOn: null })).toEqual({ status: "submitted" });
    expect(paymentOutcome({ due: 1000, paidAmount: 0, status: "paid", approvedOn: "2026-12-01" })).toEqual({ status: "approved" });
  });
});

describe("pay app due stops once there's nothing left to bill", () => {
  const due = (balanceToFinish: number | null) => payAppDue({ today: "2026-12-22", billingDay: 25, hasSov: true, submittedOn: ["2026-11-24"], balanceToFinish });
  it("billed out, retainage released: no reminder", () => {
    expect(due(0)).toBeNull();
  });
  it("retainage still held (or work left): reminded", () => {
    expect(due(9500)).toEqual({ dueOn: "2026-12-25" });
    expect(due(null)).toEqual({ dueOn: "2026-12-25" });
  });
});

describe("fill from progress with a deleted sequence", () => {
  it("says so instead of skipping the line silently", () => {
    const linked: SovLine[] = [{ ...base, sequenceTaskId: 77 }];
    const rows = continuationSheet(linked, app(1, "draft", []), []).rows;
    const r = fillFromProgress(rows, new Map());
    expect(r.lines[0].workThisPeriod).toBe(0);
    expect(r.notes).toEqual(["Item 1: its linked sequence no longer exists — link it again on the schedule of values"]);
  });
});

describe("Today keeps dollar amounts off the device", () => {
  it("an overdue payment row names the app, not the amount", () => {
    const s = todaySummary({
      today: "2027-02-01",
      billing: [{ projectId: 5, billingDay: null, hasSov: true, termsDays: 30, apps: [{ id: 9, number: 3, status: "submitted", submittedOn: "2026-12-01", currentPaymentDue: 12345, paidAmount: 0, balanceToFinish: 50000 }] }],
      sequences: [],
      deliveries: [],
      logs: [],
    } as unknown as Parameters<typeof todaySummary>[0]);
    expect(s.paymentsOverdue.map(r => r.label)).toEqual(["Pay App #3 unpaid"]);
  });
});
