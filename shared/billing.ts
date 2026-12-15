/**
 * Billing: schedule of values, monthly pay applications with retainage (G702 summary + G703 continuation
 * sheet), receivables, productivity forecast and the "pay app due" reminder. Pure functions; the router
 * loads rows and hands them here so the math is tested once.
 */

export const PAY_APP_STATUSES = { draft: "Draft", submitted: "Submitted", approved: "Approved", paid: "Paid" } as const;
export type PayAppStatus = keyof typeof PAY_APP_STATUSES;
export const isPayAppStatus = (x: unknown): x is PayAppStatus => typeof x === "string" && x in PAY_APP_STATUSES;
/** Submitted, approved and paid apps count as billed; a draft is not. */
export const isIssued = (status: string) => status !== "draft";

export const payAppLabel = (n: number) => `Pay App #${n}`;
/** Billing day is limited to 1–28 so every month has it. */
export const BILLING_DAY_MAX = 28;
export const PAY_APP_DUE_LEAD_DAYS = 5;
export const DEFAULT_PAYMENT_TERMS_DAYS = 30;

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
export const money = (n: number) => round2(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export type SovLine = { id: number; itemNo: string; description: string; scheduledValue: number; sequenceTaskId: number | null; coItemId: number | null };
export type AppLineIn = { sovLineId: number; workThisPeriod: number; storedMaterials: number };
export type PriorApp = { id: number; number: number; status: string; retainagePct: number; lines: AppLineIn[] };

export type SheetRow = {
  sovLineId: number;
  /** Sequence whose erection progress this line follows (fill from progress). */
  sequenceTaskId: number | null;
  itemNo: string;
  description: string;
  scheduledValue: number;
  fromPrevious: number;
  thisPeriod: number;
  storedMaterials: number;
  completedAndStored: number;
  /** Null when the line has no value (unknown, not 0 %). */
  pct: number | null;
  balance: number;
  retainage: number;
};
export type Sheet = { rows: SheetRow[]; totals: Omit<SheetRow, "sovLineId" | "sequenceTaskId" | "itemNo" | "description" | "pct"> & { pct: number | null } };

/** Work billed on earlier issued apps (number below this one), per SOV line. Stored materials are a balance, not summed. */
function previousWork(prior: PriorApp[], number: number): Map<number, number> {
  const out = new Map<number, number>();
  for (const a of prior) {
    if (a.number >= number || !isIssued(a.status)) continue;
    for (const l of a.lines) out.set(l.sovLineId, (out.get(l.sovLineId) ?? 0) + l.workThisPeriod);
  }
  return out;
}

/** Lines a new app starts with: materials still stored on the latest issued app below `number` (a balance carries until installed). */
export function carriedStoredMaterials(prior: PriorApp[], number: number): AppLineIn[] {
  const last = prior.filter(a => a.number < number && isIssued(a.status)).sort((a, b) => b.number - a.number)[0];
  if (!last) return [];
  return last.lines.filter(l => l.storedMaterials !== 0).map(l => ({ sovLineId: l.sovLineId, workThisPeriod: 0, storedMaterials: l.storedMaterials }));
}

type RowBase = { sovLineId: number; sequenceTaskId: number | null; itemNo: string; description: string; scheduledValue: number };

/** One G703 row. Retainage is rounded per row, and the sheet's retainage is the sum of the rows. */
function sheetRow(b: RowBase, fromPrevious: number, thisPeriod: number, storedMaterials: number, rate: number): SheetRow {
  const scheduledValue = round2(b.scheduledValue);
  const completedAndStored = round2(fromPrevious + thisPeriod + storedMaterials);
  return {
    sovLineId: b.sovLineId,
    sequenceTaskId: b.sequenceTaskId,
    itemNo: b.itemNo,
    description: b.description,
    scheduledValue,
    fromPrevious,
    thisPeriod,
    storedMaterials,
    completedAndStored,
    // A credit line (negative value) reads as the share of the credit taken.
    pct: scheduledValue !== 0 ? round2((completedAndStored / scheduledValue) * 100) : null,
    balance: round2(scheduledValue - completedAndStored),
    retainage: round2(completedAndStored * rate),
  };
}

function sheetOf(rows: SheetRow[]): Sheet {
  const sum = (k: "scheduledValue" | "fromPrevious" | "thisPeriod" | "storedMaterials" | "completedAndStored" | "balance" | "retainage") => round2(rows.reduce((t, r) => t + r[k], 0));
  const scheduledValue = sum("scheduledValue");
  const completedAndStored = sum("completedAndStored");
  return {
    rows,
    totals: {
      scheduledValue,
      fromPrevious: sum("fromPrevious"),
      thisPeriod: sum("thisPeriod"),
      storedMaterials: sum("storedMaterials"),
      completedAndStored,
      pct: scheduledValue > 0 ? round2((completedAndStored / scheduledValue) * 100) : null,
      balance: sum("balance"),
      retainage: sum("retainage"),
    },
  };
}

/** G703 continuation sheet for one app. */
export function continuationSheet(sov: SovLine[], app: { number: number; retainagePct: number; lines: AppLineIn[] }, prior: PriorApp[]): Sheet {
  const prev = previousWork(prior, app.number);
  const mine = new Map(app.lines.map(l => [l.sovLineId, l]));
  const rate = app.retainagePct / 100;
  return sheetOf(
    sov.map(s =>
      sheetRow(
        { sovLineId: s.id, sequenceTaskId: s.sequenceTaskId, itemNo: s.itemNo, description: s.description, scheduledValue: s.scheduledValue },
        round2(prev.get(s.id) ?? 0),
        round2(mine.get(s.id)?.workThisPeriod ?? 0),
        round2(mine.get(s.id)?.storedMaterials ?? 0),
        rate
      )
    )
  );
}

/** The sheet a draft shows while it's being typed: the saved rows with unsaved entries applied, added up exactly as the server does. */
export function liveSheet(rows: SheetRow[], edits: Map<number, { workThisPeriod: number; storedMaterials: number }>, retainagePct: number): Sheet {
  const rate = retainagePct / 100;
  return sheetOf(
    rows.map(r => {
      const e = edits.get(r.sovLineId);
      return sheetRow(r, r.fromPrevious, round2(e?.workThisPeriod ?? r.thisPeriod), round2(e?.storedMaterials ?? r.storedMaterials), rate);
    })
  );
}

export type PayAppSummary = {
  originalContract: number;
  netChangeByCo: number;
  contractSumToDate: number;
  completedAndStored: number;
  retainage: number;
  earnedLessRetainage: number;
  previousCertificates: number;
  currentPaymentDue: number;
  balanceToFinish: number;
};

/** G702 lines 1–9. Retainage is the app's rate on everything completed and stored to date. */
export function payAppSummary(x: { contractValue: number; sov: SovLine[]; sheet: Sheet; retainagePct: number; previousCertificates: number }): PayAppSummary {
  const netChangeByCo = round2(x.sov.filter(s => s.coItemId != null).reduce((t, s) => t + s.scheduledValue, 0));
  const contractSumToDate = round2(x.contractValue + netChangeByCo);
  const completedAndStored = x.sheet.totals.completedAndStored;
  // Line 5 is the continuation sheet's retainage column total, so both pages print one figure.
  const retainage = x.sheet.totals.retainage;
  const earnedLessRetainage = round2(completedAndStored - retainage);
  const previousCertificates = round2(x.previousCertificates);
  return {
    originalContract: round2(x.contractValue),
    netChangeByCo,
    contractSumToDate,
    completedAndStored,
    retainage,
    earnedLessRetainage,
    previousCertificates,
    currentPaymentDue: round2(earnedLessRetainage - previousCertificates),
    balanceToFinish: round2(contractSumToDate - earnedLessRetainage),
  };
}

/** Line 6 (earned less retainage) of the latest issued app numbered below `number`; 0 when it's the first. */
export function previousCertificatesFor(sov: SovLine[], apps: PriorApp[], number: number): number {
  const prior = apps.filter(a => a.number < number && isIssued(a.status)).sort((a, b) => b.number - a.number)[0];
  if (!prior) return 0;
  const sheet = continuationSheet(sov, prior, apps);
  return round2(sheet.totals.completedAndStored - sheet.totals.retainage);
}

/** A row billed outside 0…scheduled value (for a credit line: outside scheduled value…0). */
export function rowProblem(r: { itemNo: string; description: string; scheduledValue: number; completedAndStored: number }): string | null {
  const name = `Item ${r.itemNo} ${r.description}`;
  if (r.scheduledValue < 0) {
    if (r.completedAndStored < r.scheduledValue - 0.005) return `${name} is credited past 100 % (${money(r.completedAndStored)} of ${money(r.scheduledValue)})`;
    if (r.completedAndStored > 0.005) return `${name} is a credit but billed above zero (${money(r.completedAndStored)})`;
    return null;
  }
  if (r.completedAndStored > r.scheduledValue + 0.005) return `${name} is billed past 100 % (${money(r.completedAndStored)} of ${money(r.scheduledValue)})`;
  if (r.completedAndStored < -0.005) return `${name} is below zero (${money(r.completedAndStored)})`;
  return null;
}

/** What would make the app go out wrong. Any entry blocks submit. */
export function payAppProblems(sov: SovLine[], sheet: Sheet, contractValue: number): string[] {
  const out: string[] = [];
  for (const r of sheet.rows) {
    const p = rowProblem(r);
    if (p) out.push(p);
  }
  const base = round2(sov.filter(s => s.coItemId == null).reduce((t, s) => t + s.scheduledValue, 0));
  if (Math.abs(base - contractValue) > 0.005) out.push(`Base schedule of values totals ${money(base)} but the original contract is ${money(contractValue)}`);
  return out;
}

/**
 * Suggest this period for sequence-linked lines from erection progress. A line the PM already filled in is
 * left alone; unknown progress and progress below what's billed are reported, never turned into 0 or a credit.
 */
export function fillFromProgress(rows: SheetRow[], sequences: Map<number, { name: string; percent: number | null }>): { lines: AppLineIn[]; notes: string[] } {
  const notes: string[] = [];
  const lines = rows.map(r => {
    const keep = { sovLineId: r.sovLineId, workThisPeriod: r.thisPeriod, storedMaterials: r.storedMaterials };
    if (r.sequenceTaskId == null || r.thisPeriod !== 0) return keep;
    const seq = sequences.get(r.sequenceTaskId);
    if (!seq) {
      notes.push(`Item ${r.itemNo}: its linked sequence no longer exists — link it again on the schedule of values`);
      return keep;
    }
    if (seq.percent == null) {
      notes.push(`Item ${r.itemNo}: ${seq.name} has no planned tons, so its progress is unknown`);
      return keep;
    }
    const earned = round2((r.scheduledValue * seq.percent) / 100);
    const add = round2(earned - r.fromPrevious);
    if (add < 0) {
      notes.push(`Item ${r.itemNo}: ${seq.name} is ${round2(seq.percent)} % erected (${money(earned)}) but ${money(r.fromPrevious)} is already billed`);
      return keep;
    }
    // Stored material that is now erected leaves the stored balance, so it isn't billed twice.
    const moved = Math.min(Math.max(r.storedMaterials, 0), add);
    if (moved > 0) notes.push(`Item ${r.itemNo}: ${money(moved)} moved from stored materials to work this period (now erected)`);
    return { ...keep, workThisPeriod: add, storedMaterials: round2(r.storedMaterials - moved) };
  });
  return { lines, notes };
}

export type IssuedApp = { number: number; status: string; submittedOn: string | null; currentPaymentDue: number; paidAmount: number };

const plusDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** What the GC owes on issued apps. An app is overdue the day after submission + terms with money still owed. */
export function receivables(apps: IssuedApp[], today: string, termsDays: number) {
  let billed = 0;
  let paid = 0;
  const overdue: { number: number; dueOn: string; outstanding: number }[] = [];
  for (const a of apps) {
    if (!isIssued(a.status)) continue;
    billed += a.currentPaymentDue;
    paid += a.paidAmount;
    const outstanding = round2(a.currentPaymentDue - a.paidAmount);
    if (outstanding > 0.005 && a.submittedOn) {
      const dueOn = plusDays(a.submittedOn, termsDays);
      if (today > dueOn) overdue.push({ number: a.number, dueOn, outstanding });
    }
  }
  return { billed: round2(billed), paid: round2(paid), outstanding: round2(billed - paid), overdue };
}

/** Productivity against the estimate and cost at completion from actual cost per erected ton. Unknown inputs give null. */
export function productivityForecast(x: { actualCost: number; laborHours: number; erectedTons: number; totalTons: number; estimatedManHours: number | null }) {
  const estMhPerTon = x.estimatedManHours != null && x.estimatedManHours > 0 && x.totalTons > 0 ? round2(x.estimatedManHours / x.totalTons) : null;
  if (!(x.erectedTons > 0)) return { estMhPerTon, actualMhPerTon: null, costPerTon: null, eacByProductivity: null };
  const costPerTon = round2(x.actualCost / x.erectedTons);
  const remaining = Math.max(0, x.totalTons - x.erectedTons);
  return {
    estMhPerTon,
    actualMhPerTon: round2(x.laborHours / x.erectedTons),
    costPerTon,
    eacByProductivity: round2(x.actualCost + (remaining * x.actualCost) / x.erectedTons),
  };
}

function billingDate(year: number, monthIndex: number, day: number): string {
  return new Date(Date.UTC(year, monthIndex, day)).toISOString().slice(0, 10);
}

/** An app submitted this many days before a billing day (or any time after it) answers that billing day. */
const ANSWERS_FROM_DAYS = 14;

/**
 * The pay app the PM should be preparing: the earliest billing day not yet answered by a submitted app, from
 * PAY_APP_DUE_LEAD_DAYS before it. Last month's stays listed if missed, once the job has started billing.
 * `balanceToFinish` is what's left to bill on the current contract after the latest issued app (null: none issued).
 */
export function payAppDue(x: { today: string; billingDay: number | null; hasSov: boolean; submittedOn: string[]; balanceToFinish?: number | null }): { dueOn: string } | null {
  if (x.billingDay == null || !x.hasSov) return null;
  // Contract billed out and retainage released: nothing left to bill.
  if (x.balanceToFinish != null && x.balanceToFinish <= 0.005) return null;
  const day = Math.min(BILLING_DAY_MAX, Math.max(1, Math.round(x.billingDay)));
  const t = new Date(`${x.today}T00:00:00Z`);
  const answered = (dueOn: string) => x.submittedOn.some(s => s >= plusDays(dueOn, -ANSWERS_FROM_DAYS));
  for (const offset of x.submittedOn.length ? [-1, 0, 1] : [0, 1]) {
    const dueOn = billingDate(t.getUTCFullYear(), t.getUTCMonth() + offset, day);
    if (answered(dueOn)) continue;
    if (x.today >= plusDays(dueOn, -PAY_APP_DUE_LEAD_DAYS)) return { dueOn };
  }
  return null;
}

/* Workflow guards: each returns the reason an action is refused, or null when it's allowed. */

/** One draft at a time, numbered in order. */
export function createBlocker(apps: { number: number; status: string }[]): string | null {
  const draft = apps.find(a => a.status === "draft");
  return draft ? `${payAppLabel(draft.number)} is still a draft — submit or delete it first` : null;
}

export function editBlocker(status: string): string | null {
  return status === "draft" ? null : `Pay App is ${status} — reopen it to make changes`;
}

/** Only the latest app, only while nothing has been paid on it. */
export function reopenBlocker(app: { number: number; status: string; paidAmount?: number | null }, apps: { number: number }[]): string | null {
  if (app.status === "draft") return `${payAppLabel(app.number)} is already a draft`;
  if (app.status === "paid") return "A paid pay app can't be reopened";
  if ((app.paidAmount ?? 0) > 0) return `${payAppLabel(app.number)} has a payment recorded (${money(app.paidAmount ?? 0)}) — clear the payment before reopening`;
  const later = apps.filter(a => a.number > app.number).sort((a, b) => a.number - b.number)[0];
  return later ? `Only the latest pay app can be reopened (${payAppLabel(later.number)} follows this one)` : null;
}

/** Completed and stored on the latest issued app, per SOV line (work on every issued app + that app's stored materials). */
export function billedToDateByLine(apps: PriorApp[]): Map<number, number> {
  const out = new Map<number, number>();
  const issued = apps.filter(a => isIssued(a.status));
  for (const a of issued) for (const l of a.lines) out.set(l.sovLineId, round2((out.get(l.sovLineId) ?? 0) + l.workThisPeriod));
  const latest = issued.sort((a, b) => b.number - a.number)[0];
  if (latest) for (const l of latest.lines) if (l.storedMaterials) out.set(l.sovLineId, round2((out.get(l.sovLineId) ?? 0) + l.storedMaterials));
  return out;
}

/** SOV lines that appear on any issued app (they are part of what the GC holds). */
export function linesOnIssuedApps(apps: PriorApp[]): Set<number> {
  return new Set(apps.filter(a => isIssued(a.status)).flatMap(a => a.lines.map(l => l.sovLineId)));
}

/** A line's value can't go below what's billed on it; a line on an issued app can't be removed (scheduledValue null = remove). */
export function sovChangeBlocker(line: { id: number; itemNo: string; scheduledValue: number | null }, billed: Map<number, number>, onIssued: Set<number> = new Set()): string | null {
  if (line.scheduledValue == null && onIssued.has(line.id)) return `Item ${line.itemNo} is on an issued pay app — it can't be removed`;
  const b = billed.get(line.id) ?? 0;
  if (Math.abs(b) <= 0.005) return null;
  if (line.scheduledValue == null) return `Item ${line.itemNo} is already billed ${money(b)} — it can't be removed`;
  if (b < 0) return line.scheduledValue - 0.005 > b ? `Item ${line.itemNo} is already credited ${money(b)} — the credit can't be less than that` : null;
  return line.scheduledValue + 0.005 < b ? `Item ${line.itemNo} is already billed ${money(b)} — its value can't go below that` : null;
}

/** Schedule-of-values lines as typed: only a change order can be a credit, and each change order goes on once. */
export function sovInputProblems(lines: { itemNo: string; scheduledValue: number; coItemId?: number | null }[]): string[] {
  const out: string[] = [];
  const seen = new Map<number, string>();
  for (const l of lines) {
    if (l.coItemId == null && l.scheduledValue < 0) out.push(`Item ${l.itemNo} can't be negative — only a change order line can be a credit`);
    if (l.coItemId != null) {
      const first = seen.get(l.coItemId);
      if (first != null) out.push(`Change order ${first} is on the schedule of values twice`);
      else seen.set(l.coItemId, l.itemNo);
    }
  }
  return out;
}

/** A draft's period has to end after the app before it. */
export function periodBlocker(periodTo: string, previous: { number: number; periodTo: string } | null): string | null {
  return previous && periodTo <= previous.periodTo ? `The period must end after ${payAppLabel(previous.number)} (${previous.periodTo})` : null;
}

/**
 * Status after recording the total received on an issued app. A credit app (negative due) is settled with a
 * negative amount. A correction below paid in full goes back to approved only if it was approved.
 */
export function paymentOutcome(x: { due: number; paidAmount: number; status: string; approvedOn: string | null }): { status: PayAppStatus } | { error: string } {
  const open: PayAppStatus = x.status === "paid" || !isPayAppStatus(x.status) ? (x.approvedOn ? "approved" : "submitted") : x.status;
  let full: boolean;
  if (x.due < -0.005) {
    if (x.paidAmount > 0.005) return { error: `This app is a credit of ${money(x.due)} — record what was credited as a negative amount` };
    if (x.paidAmount < x.due - 0.005) return { error: `That's more than the ${money(x.due)} credit` };
    full = x.paidAmount <= x.due + 0.005;
  } else {
    if (x.paidAmount < -0.005) return { error: "A payment can't be negative" };
    if (x.paidAmount > x.due + 0.005) return { error: `That's more than the ${money(x.due)} due` };
    full = x.paidAmount >= x.due - 0.005;
  }
  return { status: full ? "paid" : open };
}
