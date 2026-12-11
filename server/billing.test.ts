import { describe, expect, it } from "vitest";
import {
  carriedStoredMaterials,
  continuationSheet,
  fillFromProgress,
  payAppDue,
  payAppProblems,
  payAppSummary,
  previousCertificatesFor,
  productivityForecast,
  receivables,
  type PriorApp,
  type SovLine,
} from "@shared/billing";

const sov: SovLine[] = [
  { id: 1, itemNo: "1", description: "Mobilization", scheduledValue: 10000, sequenceTaskId: null, coItemId: null },
  { id: 2, itemNo: "2", description: "Sequence A erection", scheduledValue: 90000, sequenceTaskId: 50, coItemId: null },
  { id: 3, itemNo: "CO-1", description: "Added canopy", scheduledValue: 5000, sequenceTaskId: null, coItemId: 900 },
];
const app = (number: number, status: string, lines: [number, number, number?][], retainagePct = 10): PriorApp => ({
  id: number,
  number,
  status,
  retainagePct,
  lines: lines.map(([sovLineId, workThisPeriod, storedMaterials]) => ({ sovLineId, workThisPeriod, storedMaterials: storedMaterials ?? 0 })),
});

describe("continuation sheet", () => {
  it("carries earlier submitted work into 'from previous' and totals each column", () => {
    const prior = [app(1, "paid", [[1, 10000], [2, 20000]])];
    const sheet = continuationSheet(sov, app(2, "draft", [[2, 25000, 3000]]), prior);
    const a = sheet.rows.find(r => r.sovLineId === 2)!;
    expect(a).toMatchObject({ fromPrevious: 20000, thisPeriod: 25000, storedMaterials: 3000, completedAndStored: 48000, balance: 42000, retainage: 4800 });
    expect(a.pct).toBeCloseTo(53.33, 2);
    expect(sheet.rows.find(r => r.sovLineId === 1)).toMatchObject({ fromPrevious: 10000, thisPeriod: 0, completedAndStored: 10000, pct: 100 });
    expect(sheet.totals).toMatchObject({ scheduledValue: 105000, fromPrevious: 30000, thisPeriod: 25000, storedMaterials: 3000, completedAndStored: 58000, balance: 47000, retainage: 5800 });
  });
  it("ignores drafts and later apps when counting previous work", () => {
    const prior = [app(1, "submitted", [[2, 1000]]), app(2, "draft", [[2, 7777]]), app(4, "submitted", [[2, 5555]])];
    const sheet = continuationSheet(sov, app(3, "draft", []), prior);
    expect(sheet.rows.find(r => r.sovLineId === 2)!.fromPrevious).toBe(1000);
  });
  it("a zero-value line has no percent (unknown), not 0 %", () => {
    const sheet = continuationSheet([{ ...sov[0], scheduledValue: 0 }], app(1, "draft", []), []);
    expect(sheet.rows[0].pct).toBeNull();
  });
});

describe("pay application summary (G702)", () => {
  it("works down the nine lines", () => {
    const sheet = continuationSheet(sov, app(2, "draft", [[2, 25000, 3000]]), [app(1, "paid", [[1, 10000], [2, 20000]])]);
    const s = payAppSummary({ contractValue: 100000, sov, sheet, retainagePct: 10, previousCertificates: 27000 });
    expect(s).toEqual({
      originalContract: 100000,
      netChangeByCo: 5000,
      contractSumToDate: 105000,
      completedAndStored: 58000,
      retainage: 5800,
      earnedLessRetainage: 52200,
      previousCertificates: 27000,
      currentPaymentDue: 25200,
      balanceToFinish: 52800,
    });
  });
  it("previous certificates come from the latest submitted app before this one, at that app's own retainage rate", () => {
    const apps = [app(1, "paid", [[1, 10000]]), app(2, "approved", [[2, 20000]], 5), app(3, "draft", [[2, 1]]), app(5, "submitted", [[2, 99]])];
    // App 2 to date: 30,000 completed, 5 % retainage → 28,500 earned less retainage.
    expect(previousCertificatesFor(sov, apps, 4)).toBe(28500);
    expect(previousCertificatesFor(sov, apps, 1)).toBe(0);
  });
});

describe("pay app problems (blocks submit)", () => {
  it("flags overbilling, negative lines and a schedule of values that doesn't match the contract", () => {
    const sheet = continuationSheet(sov, app(2, "draft", [[1, 500], [2, -30000]]), [app(1, "paid", [[1, 10000], [2, 20000]])]);
    const p = payAppProblems(sov, sheet, 120000);
    expect(p).toEqual([
      "Item 1 Mobilization is billed past 100 % (10,500.00 of 10,000.00)",
      "Item 2 Sequence A erection is below zero (-10,000.00)",
      "Base schedule of values totals 100,000.00 but the original contract is 120,000.00",
    ]);
  });
  it("a clean app has no problems", () => {
    const sheet = continuationSheet(sov, app(1, "draft", [[1, 10000]]), []);
    expect(payAppProblems(sov, sheet, 100000)).toEqual([]);
  });
});

describe("fill from progress", () => {
  const rows = continuationSheet(sov, app(2, "draft", [[1, 2500]]), [app(1, "paid", [[2, 20000]])]).rows;
  it("bills a sequence-linked line up to its percent, minus what's already billed", () => {
    const r = fillFromProgress(rows, new Map([[50, { name: "Seq A", percent: 50 }]]));
    expect(r.lines.find(l => l.sovLineId === 2)!.workThisPeriod).toBe(25000);
    expect(r.notes).toEqual([]);
  });
  it("never overwrites a line the PM typed, and leaves unlinked lines alone", () => {
    const r = fillFromProgress(rows, new Map([[50, { name: "Seq A", percent: 50 }]]));
    expect(r.lines.find(l => l.sovLineId === 1)!.workThisPeriod).toBe(2500);
    expect(r.lines.find(l => l.sovLineId === 3)!.workThisPeriod).toBe(0);
  });
  it("no planned tons is unknown: line left alone and reported", () => {
    const r = fillFromProgress(rows, new Map([[50, { name: "Seq A", percent: null }]]));
    expect(r.lines.find(l => l.sovLineId === 2)!.workThisPeriod).toBe(0);
    expect(r.notes).toEqual(["Item 2: Seq A has no planned tons, so its progress is unknown"]);
  });
  it("progress below what's billed is flagged and left at 0, never negative", () => {
    const r = fillFromProgress(rows, new Map([[50, { name: "Seq A", percent: 10 }]]));
    expect(r.lines.find(l => l.sovLineId === 2)!.workThisPeriod).toBe(0);
    expect(r.notes).toEqual(["Item 2: Seq A is 10 % erected (9,000.00) but 20,000.00 is already billed"]);
  });
});

describe("receivables", () => {
  const apps = [
    { number: 1, status: "paid", submittedOn: "2026-09-30", currentPaymentDue: 27000, paidAmount: 27000 },
    { number: 2, status: "approved", submittedOn: "2026-10-31", currentPaymentDue: 25200, paidAmount: 10000 },
    { number: 3, status: "draft", submittedOn: null, currentPaymentDue: 999, paidAmount: 0 },
  ];
  it("counts submitted apps only; overdue the day after terms run out", () => {
    expect(receivables(apps, "2026-11-30", 30)).toEqual({ billed: 52200, paid: 37000, outstanding: 15200, overdue: [] });
    expect(receivables(apps, "2026-12-01", 30).overdue).toEqual([{ number: 2, dueOn: "2026-11-30", outstanding: 15200 }]);
  });
});

describe("productivity forecast", () => {
  it("man-hours per ton against the estimate, and cost at completion from actual cost per ton", () => {
    expect(productivityForecast({ actualCost: 200000, laborHours: 4000, erectedTons: 400, totalTons: 1000, estimatedManHours: 9000 })).toEqual({
      estMhPerTon: 9,
      actualMhPerTon: 10,
      costPerTon: 500,
      eacByProductivity: 500000,
    });
  });
  it("nothing erected or nothing estimated is unknown, not zero", () => {
    expect(productivityForecast({ actualCost: 5000, laborHours: 100, erectedTons: 0, totalTons: 1000, estimatedManHours: null })).toEqual({
      estMhPerTon: null,
      actualMhPerTon: null,
      costPerTon: null,
      eacByProductivity: null,
    });
  });
});

describe("pay app due", () => {
  it("shows from 5 days before the billing day until that month's app is submitted", () => {
    expect(payAppDue({ today: "2026-12-19", billingDay: 25, hasSov: true, submittedPeriods: [] })).toBeNull();
    expect(payAppDue({ today: "2026-12-20", billingDay: 25, hasSov: true, submittedPeriods: [] })).toEqual({ dueOn: "2026-12-25" });
    expect(payAppDue({ today: "2026-12-28", billingDay: 25, hasSov: true, submittedPeriods: ["2026-11-25"] })).toEqual({ dueOn: "2026-12-25" });
    expect(payAppDue({ today: "2026-12-28", billingDay: 25, hasSov: true, submittedPeriods: ["2026-12-25"] })).toBeNull();
  });
  it("needs a billing day and a schedule of values", () => {
    expect(payAppDue({ today: "2026-12-28", billingDay: null, hasSov: true, submittedPeriods: [] })).toBeNull();
    expect(payAppDue({ today: "2026-12-28", billingDay: 25, hasSov: false, submittedPeriods: [] })).toBeNull();
  });
  it("early in the month the window can belong to next month's billing day", () => {
    expect(payAppDue({ today: "2026-12-29", billingDay: 2, hasSov: true, submittedPeriods: ["2026-12-02"] })).toEqual({ dueOn: "2027-01-02" });
  });
});

import { billedToDateByLine, createBlocker, editBlocker, reopenBlocker, sovChangeBlocker } from "@shared/billing";

describe("pay app workflow guards", () => {
  const apps = [app(1, "paid", [[2, 20000]]), app(2, "submitted", [[2, 5000]])];
  it("a new app needs every earlier one issued (one draft at a time)", () => {
    expect(createBlocker(apps)).toBeNull();
    expect(createBlocker([...apps, app(3, "draft", [])])).toBe("Pay App #3 is still a draft — submit or delete it first");
  });
  it("only a draft can be edited", () => {
    expect(editBlocker("draft")).toBeNull();
    expect(editBlocker("submitted")).toBe("Pay App is submitted — reopen it to make changes");
  });
  it("only the latest app can be reopened, and not once it's paid", () => {
    expect(reopenBlocker(apps[1], apps)).toBeNull();
    expect(reopenBlocker({ ...apps[0], status: "approved" }, apps)).toBe("Only the latest pay app can be reopened (Pay App #2 follows this one)");
    expect(reopenBlocker({ ...apps[1], status: "paid" }, apps)).toBe("A paid pay app can't be reopened");
    expect(reopenBlocker({ ...apps[1], status: "draft" }, apps)).toBe("Pay App #2 is already a draft");
  });
  it("billed to date per line counts issued apps only", () => {
    expect(billedToDateByLine([...apps, app(3, "draft", [[2, 99999]])]).get(2)).toBe(25000);
  });
  it("a schedule-of-values line can't drop below what's billed, and a billed line can't be removed", () => {
    const billed = new Map([[2, 25000]]);
    expect(sovChangeBlocker({ id: 2, itemNo: "2", scheduledValue: 30000 }, billed)).toBeNull();
    expect(sovChangeBlocker({ id: 2, itemNo: "2", scheduledValue: 20000 }, billed)).toBe("Item 2 is already billed 25,000.00 — its value can't go below that");
    expect(sovChangeBlocker({ id: 2, itemNo: "2", scheduledValue: null }, billed)).toBe("Item 2 is already billed 25,000.00 — it can't be removed");
    expect(sovChangeBlocker({ id: 1, itemNo: "1", scheduledValue: null }, billed)).toBeNull();
  });
});

describe("a new pay app starts with materials still stored", () => {
  const prior: PriorApp[] = [
    { id: 1, number: 1, status: "paid", retainagePct: 10, lines: [{ sovLineId: 1, workThisPeriod: 100, storedMaterials: 50 }, { sovLineId: 2, workThisPeriod: 10, storedMaterials: 0 }] },
    { id: 2, number: 2, status: "submitted", retainagePct: 10, lines: [{ sovLineId: 1, workThisPeriod: 0, storedMaterials: 20 }, { sovLineId: 3, workThisPeriod: 0, storedMaterials: 7 }] },
    { id: 3, number: 3, status: "draft", retainagePct: 10, lines: [{ sovLineId: 1, workThisPeriod: 0, storedMaterials: 999 }] },
  ];
  it("copies the stored balance of the latest issued app below it, with no work this period", () => {
    expect(carriedStoredMaterials(prior, 4)).toEqual([{ sovLineId: 1, workThisPeriod: 0, storedMaterials: 20 }, { sovLineId: 3, workThisPeriod: 0, storedMaterials: 7 }]);
  });
  it("is empty for the first app", () => {
    expect(carriedStoredMaterials(prior, 1)).toEqual([]);
  });
});
