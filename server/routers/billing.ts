import { and, asc, eq, inArray, max } from "drizzle-orm";
import { z } from "zod";
import {
  billedToDateByLine,
  carriedStoredMaterials,
  linesOnIssuedApps,
  continuationSheet,
  createBlocker,
  editBlocker,
  fillFromProgress,
  isIssued,
  payAppLabel,
  payAppProblems,
  payAppSummary,
  previousCertificatesFor,
  reopenBlocker,
  round2,
  sovChangeBlocker,
  type PriorApp,
  type SovLine,
} from "@shared/billing";
import { sequencePercent, type Stage } from "@shared/stages";
import { payAppLines, payApps, sovLines, tasks, wfApps, wfItems, wfStates } from "../../drizzle/schema";
import { protectedProcedure, router } from "../_core/trpc";
import { db } from "../db";
import { requireJobModule } from "../security/guard";
import { orgToday } from "../services/calendars";
import { getValues } from "../services/customFields";
import { logActivity } from "../services/events";
import { itemLabel } from "../services/wf";
import { bad, getProjectOr404, notFound, zDay, zDayOpt, zId, zText } from "./_util";

const FIN = "project.financials";
const guard = (reason: string | null) => {
  if (reason) bad(reason);
};

async function sovFor(projectId: number): Promise<SovLine[]> {
  const d = await db();
  const rows = await d.select().from(sovLines).where(eq(sovLines.projectId, projectId)).orderBy(asc(sovLines.sortOrder), asc(sovLines.id));
  return rows.map(r => ({ id: r.id, itemNo: r.itemNo, description: r.description, scheduledValue: r.scheduledValue, sequenceTaskId: r.sequenceTaskId, coItemId: r.coItemId }));
}

async function appsFor(projectId: number) {
  const d = await db();
  const apps = await d.select().from(payApps).where(eq(payApps.projectId, projectId)).orderBy(asc(payApps.number));
  const ids = apps.map(a => a.id);
  const lines = ids.length ? await d.select().from(payAppLines).where(inArray(payAppLines.payAppId, ids)) : [];
  const prior: PriorApp[] = apps.map(a => ({
    id: a.id,
    number: a.number,
    status: a.status,
    retainagePct: a.retainagePct,
    lines: lines.filter(l => l.payAppId === a.id).map(l => ({ sovLineId: l.sovLineId, workThisPeriod: l.workThisPeriod, storedMaterials: l.storedMaterials })),
  }));
  return { apps, prior };
}

async function appOr404(id: number) {
  const d = await db();
  const [a] = await d.select().from(payApps).where(eq(payApps.id, id)).limit(1);
  if (!a) notFound("Pay app");
  return a;
}

/** Full view of one pay app: continuation sheet, G702 summary and anything that blocks submit. */
export async function payAppView(id: number) {
  const a = await appOr404(id);
  const p = await getProjectOr404(a.projectId);
  const [sov, { prior }] = await Promise.all([sovFor(a.projectId), appsFor(a.projectId)]);
  const me = prior.find(x => x.id === a.id)!;
  const shown = asSubmitted(a, sov, p.contractValue);
  const sheet = continuationSheet(shown.sov, me, prior);
  const summary = payAppSummary({ contractValue: shown.contractValue, sov: shown.sov, sheet, retainagePct: a.retainagePct, previousCertificates: previousCertificatesFor(sov, prior, a.number) });
  const { sovSnapshot: _s, contractSnapshot: _c, ...app } = a;
  return {
    app: { ...app, label: payAppLabel(a.number) },
    project: { id: p.id, name: p.name, code: p.code, contractValue: shown.contractValue },
    sheet,
    summary,
    problems: payAppProblems(shown.sov, sheet, shown.contractValue),
    canReopen: reopenBlocker(a, prior) == null,
  };
}

/** Per job: each pay app with its G702 figures, and the latest issued app's totals (for Today and Financials). */
export async function billingSnapshot(projectId: number) {
  const p = await getProjectOr404(projectId);
  const [sov, { apps, prior }] = await Promise.all([sovFor(projectId), appsFor(projectId)]);
  const rows = apps.map(a => {
    const me = prior.find(x => x.id === a.id)!;
    const shown = asSubmitted(a, sov, p.contractValue);
    const sheet = continuationSheet(shown.sov, me, prior);
    const s = payAppSummary({ contractValue: shown.contractValue, sov: shown.sov, sheet, retainagePct: a.retainagePct, previousCertificates: previousCertificatesFor(sov, prior, a.number) });
    return { id: a.id, number: a.number, status: a.status, periodTo: a.periodTo, submittedOn: a.submittedOn, paidAmount: a.paidAmount, currentPaymentDue: s.currentPaymentDue, summary: s };
  });
  const latestIssued = rows.filter(r => isIssued(r.status)).sort((a, b) => b.number - a.number)[0] ?? null;
  return { project: p, hasSov: sov.length > 0, apps: rows, latestIssued };
}

/** Approved (or billed) change orders on the job with their approved amount. */
export async function approvedChangeOrders(projectId: number) {
  const d = await db();
  const [app] = await d.select().from(wfApps).where(eq(wfApps.key, "co")).limit(1);
  if (!app) return [];
  const rows = await d
    .select({ item: wfItems, stateName: wfStates.name })
    .from(wfItems)
    .innerJoin(wfStates, eq(wfStates.id, wfItems.stateId))
    .where(and(eq(wfItems.appId, app.id), eq(wfItems.projectId, projectId)));
  const approved = rows.filter(r => r.stateName === "Approved" || r.stateName === "Billed");
  const vals = await getValues("app:co", approved.map(r => r.item.id));
  return approved.map(r => {
    const v = vals.get(r.item.id) ?? {};
    const num = (k?: string) => (k && typeof v[k] === "number" ? (v[k] as number) : null);
    const amount = num(app.config?.approvedField) ?? num(app.config?.costField) ?? 0;
    return { id: r.item.id, label: itemLabel(app, r.item), title: r.item.title, amount: round2(amount) };
  });
}

const sovLineInput = z.object({
  id: zId.optional(),
  itemNo: zText(16).min(1),
  description: zText(300).min(1),
  scheduledValue: z.number().min(0).max(1e10),
  sequenceTaskId: zId.nullable().optional(),
  coItemId: zId.nullable().optional(),
});
const appLineInput = z.object({ sovLineId: zId, workThisPeriod: z.number().min(-1e10).max(1e10), storedMaterials: z.number().min(0).max(1e10) });

async function assertSequences(projectId: number, ids: number[]) {
  if (!ids.length) return;
  const d = await db();
  const rows = await d.select({ id: tasks.id, projectId: tasks.projectId, kind: tasks.kind }).from(tasks).where(inArray(tasks.id, ids));
  for (const id of ids) {
    const t = rows.find(r => r.id === id);
    if (!t || t.projectId !== projectId || t.kind !== "sequence") bad("Link a sequence on this job");
  }
}

type Tx = Parameters<Parameters<Awaited<ReturnType<typeof db>>["transaction"]>[0]>[0];

async function writeLines(tx: Tx, payAppId: number, lines: { sovLineId: number; workThisPeriod: number; storedMaterials: number }[]) {
  await tx.delete(payAppLines).where(eq(payAppLines.payAppId, payAppId));
  const keep = lines.filter(l => l.workThisPeriod !== 0 || l.storedMaterials !== 0);
  if (keep.length) await tx.insert(payAppLines).values(keep.map(l => ({ payAppId, sovLineId: l.sovLineId, workThisPeriod: round2(l.workThisPeriod), storedMaterials: round2(l.storedMaterials) })));
}

/** Runs `fn` holding a row lock on the app, after re-checking it is still a draft — so a save can't land on an app another tab just submitted. */
async function lockedDraft<T>(id: number, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const d = await db();
  return d.transaction(async tx => {
    const [row] = await tx.select({ status: payApps.status }).from(payApps).where(eq(payApps.id, id)).limit(1).for("update");
    if (!row) notFound("Pay app");
    guard(editBlocker(row.status));
    return fn(tx);
  });
}

/** An issued app is shown with the schedule of values and contract it was submitted with. */
function asSubmitted(a: { status: string; sovSnapshot: SovLine[] | null; contractSnapshot: number | null }, sov: SovLine[], contractValue: number) {
  const frozen = isIssued(a.status) && a.sovSnapshot != null;
  return { sov: frozen ? (a.sovSnapshot as SovLine[]) : sov, contractValue: frozen && a.contractSnapshot != null ? a.contractSnapshot : contractValue };
}

/** Billing: schedule of values and monthly pay applications. Financial data — every call needs job financials access. */
export const billingRouter = router({
  overview: protectedProcedure.input(z.object({ projectId: zId })).query(async ({ ctx, input }) => {
    await requireJobModule(ctx, input.projectId, FIN);
    const p = await getProjectOr404(input.projectId);
    const [sov, { apps, prior }, cos] = await Promise.all([sovFor(p.id), appsFor(p.id), approvedChangeOrders(p.id)]);
    const d = await db();
    const sequences = await d
      .select({ id: tasks.id, name: tasks.name })
      .from(tasks)
      .where(and(eq(tasks.projectId, p.id), eq(tasks.kind, "sequence")))
      .orderBy(asc(tasks.sortOrder), asc(tasks.id));
    const billed = billedToDateByLine(prior);
    const onSov = new Set(sov.map(s => s.coItemId).filter((x): x is number => x != null));
    const list = apps.map(a => {
      const me = prior.find(x => x.id === a.id)!;
      const sheet = continuationSheet(sov, me, prior);
      const s = payAppSummary({ contractValue: p.contractValue, sov, sheet, retainagePct: a.retainagePct, previousCertificates: previousCertificatesFor(sov, prior, a.number) });
      return { ...a, label: payAppLabel(a.number), completedAndStored: s.completedAndStored, currentPaymentDue: s.currentPaymentDue, retainage: s.retainage };
    });
    const baseTotal = round2(sov.filter(s => s.coItemId == null).reduce((t, s) => t + s.scheduledValue, 0));
    return {
      contractValue: p.contractValue,
      retainagePct: p.retainagePct,
      billingDay: p.billingDay,
      paymentTermsDays: p.paymentTermsDays,
      sov: sov.map(s => ({ ...s, billedToDate: billed.get(s.id) ?? 0 })),
      baseTotal,
      sovMatchesContract: Math.abs(baseTotal - p.contractValue) <= 0.005,
      sequences,
      coNotOnSov: cos.filter(c => !onSov.has(c.id)),
      apps: list.reverse(),
    };
  }),

  /** Replace the schedule of values. Lines left out are removed (refused if billed). */
  saveSov: protectedProcedure.input(z.object({ projectId: zId, lines: z.array(sovLineInput).max(500) })).mutation(async ({ ctx, input }) => {
    await requireJobModule(ctx, input.projectId, FIN);
    await getProjectOr404(input.projectId);
    const [current, { prior }] = await Promise.all([sovFor(input.projectId), appsFor(input.projectId)]);
    const billed = billedToDateByLine(prior);
    const byId = new Map(current.map(s => [s.id, s]));
    for (const l of input.lines) if (l.id != null && !byId.has(l.id)) bad("Schedule of values line not found on this job");
    const keptIds = new Set(input.lines.map(l => l.id).filter((x): x is number => x != null));
    const onIssued = linesOnIssuedApps(prior);
    for (const s of current) if (!keptIds.has(s.id)) guard(sovChangeBlocker({ id: s.id, itemNo: s.itemNo, scheduledValue: null }, billed, onIssued));
    for (const l of input.lines) if (l.id != null) guard(sovChangeBlocker({ id: l.id, itemNo: l.itemNo, scheduledValue: l.scheduledValue }, billed));
    await assertSequences(input.projectId, Array.from(new Set(input.lines.map(l => l.sequenceTaskId).filter((x): x is number => x != null))));
    const cos = new Set((await approvedChangeOrders(input.projectId)).map(c => c.id));
    for (const l of input.lines) if (l.coItemId != null && !cos.has(l.coItemId) && byId.get(l.id ?? -1)?.coItemId !== l.coItemId) bad("Only an approved change order on this job can go on the schedule of values");
    const d = await db();
    await d.transaction(async tx => {
      const gone = current.filter(s => !keptIds.has(s.id)).map(s => s.id);
      if (gone.length) await tx.delete(sovLines).where(inArray(sovLines.id, gone));
      for (const [i, l] of input.lines.entries()) {
        const row = { itemNo: l.itemNo, description: l.description, scheduledValue: round2(l.scheduledValue), sequenceTaskId: l.sequenceTaskId ?? null, coItemId: l.coItemId ?? null, sortOrder: i };
        if (l.id != null) await tx.update(sovLines).set(row).where(eq(sovLines.id, l.id));
        else await tx.insert(sovLines).values({ ...row, projectId: input.projectId });
      }
    });
    await logActivity(ctx, { projectId: input.projectId, entityType: "project", entityId: input.projectId, action: "updated", summary: `Updated the schedule of values (${input.lines.length} lines)` });
    return { ok: true };
  }),

  /** One SOV line per approved change order not already on it. */
  addApprovedCos: protectedProcedure.input(z.object({ projectId: zId })).mutation(async ({ ctx, input }) => {
    await requireJobModule(ctx, input.projectId, FIN);
    const [sov, cos] = await Promise.all([sovFor(input.projectId), approvedChangeOrders(input.projectId)]);
    const onSov = new Set(sov.map(s => s.coItemId));
    const add = cos.filter(c => !onSov.has(c.id));
    if (!add.length) return { added: 0 };
    const d = await db();
    await d.insert(sovLines).values(add.map((c, i) => ({ projectId: input.projectId, sortOrder: sov.length + i, itemNo: c.label.slice(0, 16), description: c.title.slice(0, 300), scheduledValue: c.amount, coItemId: c.id })));
    return { added: add.length };
  }),

  get: protectedProcedure.input(z.object({ id: zId })).query(async ({ ctx, input }) => {
    const a = await appOr404(input.id);
    await requireJobModule(ctx, a.projectId, FIN);
    return payAppView(a.id);
  }),

  create: protectedProcedure.input(z.object({ projectId: zId, periodTo: zDay })).mutation(async ({ ctx, input }) => {
    await requireJobModule(ctx, input.projectId, FIN);
    const p = await getProjectOr404(input.projectId);
    const [sov, { apps, prior }] = await Promise.all([sovFor(p.id), appsFor(p.id)]);
    if (!sov.length) bad("Set up the schedule of values first");
    guard(createBlocker(apps));
    const last = apps[apps.length - 1];
    if (last && input.periodTo <= last.periodTo) bad(`The period must end after ${payAppLabel(last.number)} (${last.periodTo})`);
    const d = await db();
    const [{ n }] = await d.select({ n: max(payApps.number) }).from(payApps).where(eq(payApps.projectId, p.id));
    try {
      const number = (n ?? 0) + 1;
      return await d.transaction(async tx => {
        const [{ id }] = await tx.insert(payApps).values({ projectId: p.id, number, periodTo: input.periodTo, retainagePct: p.retainagePct, createdBy: ctx.user.id }).$returningId();
        await writeLines(tx, id, carriedStoredMaterials(prior, number));
        return { id };
      });
    } catch (e) {
      if (/Duplicate entry/.test((e as Error)?.message ?? "") || (e as { cause?: { code?: string } })?.cause?.code === "ER_DUP_ENTRY") bad("Another pay app was just started on this job — refresh");
      throw e;
    }
  }),

  update: protectedProcedure
    .input(z.object({ id: zId, periodTo: zDay.optional(), retainagePct: z.number().min(0).max(100).optional(), notes: z.string().max(5000).nullable().optional(), lines: z.array(appLineInput).max(500).optional() }))
    .mutation(async ({ ctx, input }) => {
      const a = await appOr404(input.id);
      await requireJobModule(ctx, a.projectId, FIN);
      guard(editBlocker(a.status));
      const sovIds = new Set((await sovFor(a.projectId)).map(s => s.id));
      for (const l of input.lines ?? []) if (!sovIds.has(l.sovLineId)) bad("Pay app line is not on this job's schedule of values");
      await lockedDraft(a.id, async tx => {
        if (input.lines) await writeLines(tx, a.id, input.lines);
        const set: Partial<typeof payApps.$inferInsert> = {};
        if (input.periodTo) set.periodTo = input.periodTo;
        if (input.retainagePct != null) set.retainagePct = input.retainagePct;
        if (input.notes !== undefined) set.notes = input.notes;
        if (Object.keys(set).length) await tx.update(payApps).set(set).where(eq(payApps.id, a.id));
      });
      return payAppView(a.id);
    }),

  /** Suggest this period from erection progress on sequence-linked lines. */
  fill: protectedProcedure.input(z.object({ id: zId })).mutation(async ({ ctx, input }) => {
    const a = await appOr404(input.id);
    await requireJobModule(ctx, a.projectId, FIN);
    guard(editBlocker(a.status));
    const p = await getProjectOr404(a.projectId);
    const d = await db();
    const seqs = await d.select().from(tasks).where(and(eq(tasks.projectId, p.id), eq(tasks.kind, "sequence")));
    const by = p.progressMethod === "pieces" ? "pieces" : "tonnage";
    const map = new Map(seqs.map(s => [s.id, { name: s.name, percent: sequencePercent(s, p.progressStage as Stage, by) }]));
    const notes = await lockedDraft(a.id, async tx => {
      const r = fillFromProgress((await payAppView(a.id)).sheet.rows, map);
      await writeLines(tx, a.id, r.lines);
      return r.notes;
    });
    return { notes, view: await payAppView(a.id) };
  }),

  submit: protectedProcedure.input(z.object({ id: zId, submittedOn: zDayOpt })).mutation(async ({ ctx, input }) => {
    const a = await appOr404(input.id);
    await requireJobModule(ctx, a.projectId, FIN);
    guard(editBlocker(a.status));
    const submittedOn = input.submittedOn ?? (await orgToday());
    const view = await lockedDraft(a.id, async tx => {
      // Checked under the lock, so no save can slip in between the check and the status change.
      const v = await payAppView(a.id);
      if (v.problems.length) bad(`Fix before submitting: ${v.problems.join("; ")}`);
      const p = await getProjectOr404(a.projectId);
      await tx.update(payApps).set({ status: "submitted", submittedOn, sovSnapshot: await sovFor(a.projectId), contractSnapshot: p.contractValue }).where(eq(payApps.id, a.id));
      return v;
    });
    await logActivity(ctx, { projectId: a.projectId, entityType: "project", entityId: a.projectId, action: "updated", summary: `Submitted ${payAppLabel(a.number)} — ${view.summary.currentPaymentDue.toFixed(2)} due` });
    return payAppView(a.id);
  }),

  approve: protectedProcedure.input(z.object({ id: zId, approvedOn: zDayOpt })).mutation(async ({ ctx, input }) => {
    const a = await appOr404(input.id);
    await requireJobModule(ctx, a.projectId, FIN);
    if (a.status !== "submitted") bad("Only a submitted pay app can be marked approved");
    await (await db()).update(payApps).set({ status: "approved", approvedOn: input.approvedOn ?? (await orgToday()) }).where(eq(payApps.id, a.id));
    return payAppView(a.id);
  }),

  /** Record what the GC paid. Paid in full marks the app paid; a part payment keeps it open. */
  recordPayment: protectedProcedure.input(z.object({ id: zId, paidAmount: z.number().min(0).max(1e10), paidOn: zDay })).mutation(async ({ ctx, input }) => {
    const a = await appOr404(input.id);
    await requireJobModule(ctx, a.projectId, FIN);
    if (!isIssued(a.status)) bad("Submit the pay app before recording a payment");
    const view = await payAppView(a.id);
    const due = view.summary.currentPaymentDue;
    if (input.paidAmount > due + 0.005) bad(`That's more than the ${due.toFixed(2)} due on ${payAppLabel(a.number)}`);
    const full = input.paidAmount >= due - 0.005;
    await (await db())
      .update(payApps)
      .set({ paidAmount: round2(input.paidAmount), paidOn: input.paidOn, status: full ? "paid" : a.status === "paid" ? "approved" : a.status })
      .where(eq(payApps.id, a.id));
    return payAppView(a.id);
  }),

  reopen: protectedProcedure.input(z.object({ id: zId })).mutation(async ({ ctx, input }) => {
    const a = await appOr404(input.id);
    await requireJobModule(ctx, a.projectId, FIN);
    const { apps } = await appsFor(a.projectId);
    guard(reopenBlocker(a, apps));
    await (await db()).update(payApps).set({ status: "draft", submittedOn: null, approvedOn: null, sovSnapshot: null, contractSnapshot: null }).where(eq(payApps.id, a.id));
    await logActivity(ctx, { projectId: a.projectId, entityType: "project", entityId: a.projectId, action: "updated", summary: `Reopened ${payAppLabel(a.number)}` });
    return payAppView(a.id);
  }),

  /** Delete the draft (only the latest app can be a draft). */
  remove: protectedProcedure.input(z.object({ id: zId })).mutation(async ({ ctx, input }) => {
    const a = await appOr404(input.id);
    await requireJobModule(ctx, a.projectId, FIN);
    if (a.status !== "draft") bad("Only a draft pay app can be deleted — reopen it first");
    const d = await db();
    await d.transaction(async tx => {
      await tx.delete(payAppLines).where(eq(payAppLines.payAppId, a.id));
      await tx.delete(payApps).where(eq(payApps.id, a.id));
    });
    return { ok: true };
  }),
});

