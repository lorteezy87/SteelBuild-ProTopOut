import { describe, expect, it } from "vitest";
import { BALL_IN_COURT } from "@shared/ballInCourt";
import { addWorkDays, needsAction } from "@shared/today";

const today = "2026-11-20"; // Friday
const wd = (from: string, n: number) => addWorkDays(from, n);
const item = (o: Partial<Parameters<typeof needsAction>[0]>) => ({ open: true, ballInCourt: "gc" as const, dueDate: null, slaDueAt: null, ...o });

describe("ball in court", () => {
  it("vocabulary", () => {
    expect(BALL_IN_COURT).toEqual(["us", "gc", "eor", "architect", "fabricator", "other"]);
  });
});

describe("needsAction", () => {
  it("ball in our court needs action", () => {
    expect(needsAction(item({ ballInCourt: "us" }), today, wd)).toBe(true);
  });
  it("due within 3 work days needs action", () => {
    expect(needsAction(item({ dueDate: wd(today, 3) }), today, wd)).toBe(true);
    expect(needsAction(item({ dueDate: wd(today, 4) }), today, wd)).toBe(false);
  });
  it("past due needs action", () => {
    expect(needsAction(item({ dueDate: "2026-11-19" }), today, wd)).toBe(true);
  });
  it("an SLA deadline counts like a due date", () => {
    expect(needsAction(item({ slaDueAt: new Date("2026-11-23T17:00:00Z") }), today, wd)).toBe(true);
  });
  it("null due date is never overdue", () => {
    expect(needsAction(item({}), today, wd)).toBe(false);
  });
  it("closed items never need action", () => {
    expect(needsAction(item({ open: false, ballInCourt: "us", dueDate: "2026-11-01" }), today, wd)).toBe(false);
  });
});

describe("work days", () => {
  it("work days skip weekends", () => {
    expect(addWorkDays("2026-11-20", 3)).toBe("2026-11-25");
    expect(addWorkDays("2026-11-20", 0)).toBe("2026-11-20");
  });
});

import { todaySummary } from "@shared/today";
describe("todaySummary", () => {
  const base = { today, sequences: [], deliveries: [], logs: [] };
  it("lists slipping sequences only", () => {
    const r = todaySummary({ ...base, sequences: [
      { id: 1, projectId: 9, name: "Seq 1", scheduleHealth: "delayed", projectedFinish: "2026-12-01" },
      { id: 2, projectId: 9, name: "Seq 2", scheduleHealth: "on_track", projectedFinish: "2026-12-05" },
      { id: 3, projectId: 9, name: "Seq 3", scheduleHealth: "blocked", projectedFinish: null },
    ] });
    expect(r.sequencesAtRisk.map(x => x.id)).toEqual([1, 3]);
  });
  it("loads due in 7 days use the promised date, else the need date; received and undated loads drop out", () => {
    const r = todaySummary({ ...base, deliveries: [
      { id: 1, projectId: 9, loadNumber: "L1", status: "scheduled", promisedDate: "2026-11-27", needDate: "2026-11-30" },
      { id: 2, projectId: 9, loadNumber: "L2", status: "scheduled", promisedDate: null, needDate: "2026-11-25" },
      { id: 3, projectId: 9, loadNumber: "L3", status: "received", promisedDate: "2026-11-21", needDate: null },
      { id: 4, projectId: 9, loadNumber: "L4", status: "scheduled", promisedDate: "2026-11-28", needDate: null },
      { id: 5, projectId: 9, loadNumber: "L5", status: "shipped", promisedDate: null, needDate: null },
    ] });
    expect(r.loadsDue7.map(x => [x.id, x.date])).toEqual([[2, "2026-11-25"], [1, "2026-11-27"]]);
  });
  it("delay-notice deadlines inside 7 days are listed; logs needing action follow needsAction", () => {
    const r = todaySummary({ ...base, logs: [
      { id: 1, projectId: 9, appKey: "delay", label: "DN-001", open: true, ballInCourt: "gc", dueDate: null, slaDueAt: new Date("2026-11-24T00:00:00Z") },
      { id: 2, projectId: 9, appKey: "rfi", label: "RFI-004", open: true, ballInCourt: "us", dueDate: null, slaDueAt: null },
      { id: 3, projectId: 9, appKey: "rfi", label: "RFI-005", open: true, ballInCourt: "eor", dueDate: null, slaDueAt: null },
    ] });
    expect(r.noticeDeadlines.map(x => x.id)).toEqual([1]);
    expect(r.logsNeedingAction.map(x => x.id)).toEqual([1, 2]);
  });
});

describe("Today: not ready to erect", () => {
  const base = { today, sequences: [], deliveries: [], logs: [] };
  it("not-ready sequences starting within 14 days show on Today; no start date is excluded", () => {
    const g = (o: object) => ({ id: 1, projectId: 9, name: "Seq", status: "not_started", startDate: "2026-11-25", gate: "not_ready" as const, ...o });
    const r = todaySummary({ ...base, gates: [
      g({ id: 1 }),
      g({ id: 2, startDate: "2026-12-04" }),
      g({ id: 3, startDate: "2026-12-05" }),
      g({ id: 4, startDate: null }),
      g({ id: 5, gate: "ready" }),
      g({ id: 6, status: "in_progress" }),
      g({ id: 7, gate: "unknown", startDate: "2026-11-18" }),
    ] });
    expect(r.sequencesNotReady.map(x => x.id)).toEqual([7, 1, 2]);
    expect(r.sequencesNotReady[0].date).toBe("2026-11-18");
  });
});

describe("todaySummary — billing", () => {
  const base = { today: "2026-12-21", sequences: [], deliveries: [], logs: [] };
  const job = (o: Partial<{ projectId: number; billingDay: number | null; hasSov: boolean; termsDays: number; apps: { id: number; number: number; status: string; periodTo: string; submittedOn: string | null; currentPaymentDue: number; paidAmount: number }[] }>) => ({
    projectId: 9,
    billingDay: 25,
    hasSov: true,
    termsDays: 30,
    apps: [],
    ...o,
  });
  it("lists a pay app due inside the window, and clears it once that month's app is submitted", () => {
    expect(todaySummary({ ...base, billing: [job({})] }).payAppsDue).toEqual([{ id: 9, projectId: 9, label: "Pay app due", date: "2026-12-25" }]);
    const done = job({ apps: [{ id: 4, number: 3, status: "submitted", periodTo: "2026-12-25", submittedOn: "2026-12-20", currentPaymentDue: 100, paidAmount: 0 }] });
    expect(todaySummary({ ...base, billing: [done] }).payAppsDue).toEqual([]);
  });
  it("a draft for the month doesn't clear the reminder", () => {
    const draft = job({ apps: [{ id: 4, number: 3, status: "draft", periodTo: "2026-12-25", submittedOn: null, currentPaymentDue: 100, paidAmount: 0 }] });
    expect(todaySummary({ ...base, billing: [draft] }).payAppsDue).toHaveLength(1);
  });
  it("lists unpaid pay apps past the job's payment terms", () => {
    const owed = job({ billingDay: null, apps: [{ id: 4, number: 2, status: "approved", periodTo: "2026-10-25", submittedOn: "2026-10-26", currentPaymentDue: 25200, paidAmount: 10000 }] });
    expect(todaySummary({ ...base, billing: [owed] }).paymentsOverdue).toEqual([{ id: 4, projectId: 9, label: "Pay App #2 · 15,200.00 unpaid", date: "2026-11-25" }]);
  });
});
