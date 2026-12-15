import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  billedToDateByLine,
  carriedStoredMaterials,
  continuationSheet,
  createBlocker,
  editBlocker,
  fillFromProgress,
  isIssued,
  linesOnIssuedApps,
  payAppLabel,
  payAppProblems,
  payAppSummary,
  paymentOutcome,
  periodBlocker,
  previousCertificatesFor,
  reopenBlocker,
  round2,
  sovChangeBlocker,
  sovInputProblems,
  type PriorApp,
  type SovLine,
} from "@shared/billing";
import { sequencePercent, type Stage } from "@shared/stages";
import { payAppLines, payApps, projects, sovLines, tasks, wfApps, wfItems, wfStates } from "../../drizzle/schema";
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

type Db = Awaited<ReturnType<typeof db>>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** Where reads run. Inside the job lock every read uses the locked transaction, never a second pool connection. */
type Ex = Db | Tx;

async function projectOr404(id: number, ex: Ex) {
  const [p] = await ex.select().from(projects).where(eq(projects.id, id)).limit(1);
  if (!p) notFound("Job");
  return p;
}

async function sovFor(projectId: number, ex: Ex): Promise<SovLine[]> {
  const rows = await ex.select().from(sovLines).where(eq(sovLines.projectId, projectId)).orderBy(asc(sovLines.sortOrder), asc(sovLines.id));
  return rows.map(r => ({ id: r.id, itemNo: r.itemNo, description: r.description, scheduledValue: r.scheduledValue, sequenceTaskId: r.sequenceTaskId, coItemId: r.coItemId }));
}

async function appsFor(projectId: number, ex: Ex) {
  const apps = await ex.select().from(payApps).where(eq(payApps.projectId, projectId)).orderBy(asc(payApps.number));
  const ids = apps.map(a => a.id);
  const lines = ids.length ? await ex.select().from(payAppLines).where(inArray(payAppLines.payAppId, ids)) : [];
  const prior: PriorApp[] = apps.map(a => ({
    id: a.id,
    number: a.number,
    status: a.status,
    retainagePct: a.retainagePct,
    lines: lines.filter(l => l.payAppId === a.id).map(l => ({ sovLineId: l.sovLineId, workThisPeriod: l.workThisPeriod, storedMaterials: l.storedMaterials })),
  }));
  return { apps, prior };
}

async function appOr404(id: number, ex: Ex) {
  const [a] = await ex.select().from(payApps).where(eq(payApps.id, id)).limit(1);
  if (!a) notFound("Pay app");
  return a;
}

/** An issued app is shown with the schedule of values and contract it was submitted with. */
function asSubmitted(a: { status: string; sovSnapshot: SovLine[] | null; contractSnapshot: number | null }, sov: SovLine[], contractValue: number) {
  const frozen = isIssued(a.status) && a.sovSnapshot != null;
  return { sov: frozen ? (a.sovSnapshot as SovLine[]) : sov, contractValue: frozen && a.contractSnapshot != null ? a.contractSnapshot : contractValue };
}

type AppRow = Awaited<ReturnType<typeof appsFor>>["apps"][number];

/** G703 sheet and G702 summary of one app, from rows already loaded. */
function figuresFor(a: AppRow, sov: SovLine[], prior: PriorApp[], contractValue: number) {
  const me = prior.find(x => x.id === a.id)!;
  const shown = asSubmitted(a, sov, contractValue);
  const sheet = continuationSheet(shown.sov, me, prior);
  const summary = payAppSummary({ contractValue: shown.contractValue, sov: shown.sov, sheet, retainagePct: a.retainagePct, previousCertificates: previousCertificatesFor(sov, prior, a.number) });
  return { shown, sheet, summary };
}

/** Full view of one pay app: continuation sheet, G702 summary and anything that blocks submit. */
export async function payAppView(id: number, ex?: Ex) {
  const d = ex ?? (await db());
  const a = await appOr404(id, d);
  const p = await projectOr404(a.projectId, d);
  const sov = await sovFor(a.projectId, d);
  const { apps, prior } = await appsFor(a.projectId, d);
  const { shown, sheet, summary } = figuresFor(a, sov, prior, p.contractValue);
  const { sovSnapshot: _s, contractSnapshot: _c, ...app } = a;
  return {
    app: { ...app, label: payAppLabel(a.number) },
    project: { id: p.id, name: p.name, code: p.code, contractValue: shown.contractValue },
    sheet,
    summary,
    problems: payAppProblems(shown.sov, sheet, shown.contractValue),
    canReopen: reopenBlocker(a, apps) == null,
  };
}

/** Per job: each pay app with its G702 figures, the latest issued app, and what's left to bill (for Today and Financials). */
export async function billingSnapshot(projectId: number) {
  const d = await db();
  const p = await getProjectOr404(projectId);
  const sov = await sovFor(projectId, d);
  const { apps, prior } = await appsFor(projectId, d);
  const rows = apps.map(a => {
    const { summary: s } = figuresFor(a, sov, prior, p.contractValue);
    return { id: a.id, number: a.number, status: a.status, periodTo: a.periodTo, submittedOn: a.submittedOn, paidAmount: a.paidAmount, currentPaymentDue: s.currentPaymentDue, summary: s };
  });
  const latestIssued = rows.filter(r => isIssued(r.status)).sort((a, b) => b.number - a.number)[0] ?? null;
  // Today's contract (change orders added since included) less what the latest issued app has earned.
  const contractSum = round2(p.contractValue + sov.filter(s => s.coItemId != null).reduce((t, s) => t + s.scheduledValue, 0));
  const balanceToFinish = latestIssued ? round2(contractSum - latestIssued.summary.earnedLessRetainage) : null;
  return { project: p, hasSov: sov.length > 0, apps: rows, latestIssued, balanceToFinish };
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
  // Negative only on a change order line (a credit) — checked with sovInputProblems.
  scheduledValue: z.number().min(-1e10).max(1e10),
  sequenceTaskId: zId.nullable().optional(),
  coItemId: zId.nullable().optional(),
});
const appLineInput = z.object({ sovLineId: zId, workThisPeriod: z.number().min(-1e10).max(1e10), storedMaterials: z.number().min(0).max(1e10) });

async function assertSequences(projectId: number, ids: number[], ex: Ex) {
  if (!ids.length) return;
  const rows = await ex.select({ id: tasks.id, projectId: tasks.projectId, kind: tasks.kind }).from(tasks).where(inArray(tasks.id, ids));
  for (const id of ids) {
    const t = rows.find(r => r.id === id);
    if (!t || t.projectId !== projectId || t.kind !== "sequence") bad("Link a sequence on this job");
  }
}

async function writeLines(tx: Tx, payAppId: number, lines: { sovLineId: number; workThisPeriod: number; storedMaterials: number }[]) {
  await tx.delete(payAppLines).where(eq(payAppLines.payAppId, payAppId));
  const keep = lines.filter(l => l.workThisPeriod !== 0 || l.storedMaterials !== 0);
  if (keep.length) await tx.insert(payAppLines).values(keep.map(l => ({ payAppId, sovLineId: l.sovLineId, workThisPeriod: round2(l.workThisPeriod), storedMaterials: round2(l.storedMaterials) })));
}

/**
 * Every billing write on a job runs here, one at a time: the job row is locked and whatever `fn` checks is read
 * again inside the lock, on the same connection. So two tabs can't submit and delete, reopen and pay, or reopen and
 * start an app at once, and the snapshot taken at submit is the schedule of values that was checked.
 */
async function withJobLock<T>(projectId: number, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const d = await db();
  return d.transaction(async tx => {
    const [row] = await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).limit(1).for("update");
    if (!row) notFound("Job");
    return fn(tx);
  });
}

const isDuplicate = (e: unknown) => /Duplicate entry/.test((e as Error)?.message ?? "") || (e as { cause?: { code?: string } })?.cause?.code === "ER_DUP_ENTRY";

/** Billing: schedule of values and monthly pay applications. Financial data — every call needs job financials access. */
export const billingRouter = router({
  overview: protectedProcedure.input(z.object({ projectId: zId })).query(async ({ ctx, input }) => {
    await requireJobModule(ctx, input.projectId, FIN);
    const p = await getProjectOr404(input.projectId);
    const d = await db();
    const [sov, { apps, prior }, cos] = await Promise.all([sovFor(p.id, d), appsFor(p.id, d), approvedChangeOrders(p.id)]);
    const sequences = await d
      .select({ id: tasks.id, name: tasks.name })
      .from(tasks)
      .where(and(eq(tasks.projectId, p.id), eq(tasks.kind, "sequence")))
      .orderBy(asc(tasks.sortOrder), asc(tasks.id));
    const billed = billedToDateByLine(prior);
    const onIssued = linesOnIssuedApps(prior);
    const onSov = new Set(sov.map(s => s.coItemId).filter((x): x is number => x != null));
    const list = apps.map(a => {
      const { summary: s } = figuresFor(a, sov, prior, p.contractValue);
      const { sovSnapshot: _s, contractSnapshot: _c, ...row } = a;
      return { ...row, label: payAppLabel(a.number), completedAndStored: s.completedAndStored, currentPaymentDue: s.currentPaymentDue, retainage: s.retainage };
    });
    const baseTotal = round2(sov.filter(s => s.coItemId == null).reduce((t, s) => t + s.scheduledValue, 0));
    return {
      contractValue: p.contractValue,
      retainagePct: p.retainagePct,
      billingDay: p.billingDay,
      paymentTermsDays: p.paymentTermsDays,
      sov: sov.map(s => ({ ...s, billedToDate: billed.get(s.id) ?? 0, onIssuedApp: onIssued.has(s.id) })),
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
    for (const p of sovInputProblems(input.lines)) bad(p);
    const cos = new Set((await approvedChangeOrders(input.projectId)).map(c => c.id));
    try {
      await withJobLock(input.projectId, async tx => {
        const current = await sovFor(input.projectId, tx);
        const { prior } = await appsFor(input.projectId, tx);
        const billed = billedToDateByLine(prior);
        const byId = new Map(current.map(s => [s.id, s]));
        for (const l of input.lines) if (l.id != null && !byId.has(l.id)) bad("Schedule of values line not found on this job");
        const keptIds = new Set(input.lines.map(l => l.id).filter((x): x is number => x != null));
        const onIssued = linesOnIssuedApps(prior);
        for (const s of current) if (!keptIds.has(s.id)) guard(sovChangeBlocker({ id: s.id, itemNo: s.itemNo, scheduledValue: null }, billed, onIssued));
        for (const l of input.lines) if (l.id != null) guard(sovChangeBlocker({ id: l.id, itemNo: l.itemNo, scheduledValue: l.scheduledValue }, billed));
        // Only links that change are checked, so a line whose sequence was since deleted doesn't block the save.
        const changed = input.lines.filter(l => l.sequenceTaskId != null && byId.get(l.id ?? -1)?.sequenceTaskId !== l.sequenceTaskId).map(l => l.sequenceTaskId as number);
        await assertSequences(input.projectId, Array.from(new Set(changed)), tx);
        for (const l of input.lines) if (l.coItemId != null && !cos.has(l.coItemId) && byId.get(l.id ?? -1)?.coItemId !== l.coItemId) bad("Only an approved change order on this job can go on the schedule of values");
        const gone = current.filter(s => !keptIds.has(s.id)).map(s => s.id);
        if (gone.length) await tx.delete(sovLines).where(inArray(sovLines.id, gone));
        for (const [i, l] of input.lines.entries()) {
          const row = { itemNo: l.itemNo, description: l.description, scheduledValue: round2(l.scheduledValue), sequenceTaskId: l.sequenceTaskId ?? null, coItemId: l.coItemId ?? null, sortOrder: i };
          if (l.id != null) await tx.update(sovLines).set(row).where(eq(sovLines.id, l.id));
          else await tx.insert(sovLines).values({ ...row, projectId: input.projectId });
        }
      });
    } catch (e) {
      if (isDuplicate(e)) bad("That change order is already on the schedule of values — refresh");
      throw e;
    }
    await logActivity(ctx, { projectId: input.projectId, entityType: "project", entityId: input.projectId, action: "updated", summary: `Updated the schedule of values (${input.lines.length} lines)` });
    return { ok: true };
  }),

  /** One SOV line per approved change order not already on it (a deductive CO goes on as a credit). */
  addApprovedCos: protectedProcedure.input(z.object({ projectId: zId })).mutation(async ({ ctx, input }) => {
    await requireJobModule(ctx, input.projectId, FIN);
    const cos = await approvedChangeOrders(input.projectId);
    return withJobLock(input.projectId, async tx => {
      const sov = await sovFor(input.projectId, tx);
      const onSov = new Set(sov.map(s => s.coItemId));
      const add = cos.filter(c => !onSov.has(c.id));
      if (!add.length) return { added: 0 };
      await tx.insert(sovLines).values(add.map((c, i) => ({ projectId: input.projectId, sortOrder: sov.length + i, itemNo: c.label.slice(0, 16), description: c.title.slice(0, 300), scheduledValue: c.amount, coItemId: c.id })));
      return { added: add.length };
    });
  }),

  get: protectedProcedure.input(z.object({ id: zId })).query(async ({ ctx, input }) => {
    const a = await appOr404(input.id, await db());
    await requireJobModule(ctx, a.projectId, FIN);
    return payAppView(a.id);
  }),

  create: protectedProcedure.input(z.object({ projectId: zId, periodTo: zDay })).mutation(async ({ ctx, input }) => {
    await requireJobModule(ctx, input.projectId, FIN);
    const p = await getProjectOr404(input.projectId);
    try {
      return await withJobLock(p.id, async tx => {
        const sov = await sovFor(p.id, tx);
        const { apps, prior } = await appsFor(p.id, tx);
        if (!sov.length) bad("Set up the schedule of values first");
        guard(createBlocker(apps));
        const last = apps[apps.length - 1] ?? null;
        guard(periodBlocker(input.periodTo, last));
        const number = (last?.number ?? 0) + 1;
        const [{ id }] = await tx.insert(payApps).values({ projectId: p.id, number, periodTo: input.periodTo, retainagePct: p.retainagePct, createdBy: ctx.user.id }).$returningId();
        await writeLines(tx, id, carriedStoredMaterials(prior, number));
        return { id };
      });
    } catch (e) {
      if (isDuplicate(e)) bad("Another pay app was just started on this job — refresh");
      throw e;
    }
  }),

  update: protectedProcedure
    .input(z.object({ id: zId, periodTo: zDay.optional(), retainagePct: z.number().min(0).max(100).optional(), notes: z.string().max(5000).nullable().optional(), lines: z.array(appLineInput).max(500).optional() }))
    .mutation(async ({ ctx, input }) => {
      const first = await appOr404(input.id, await db());
      await requireJobModule(ctx, first.projectId, FIN);
      return withJobLock(first.projectId, async tx => {
        const a = await appOr404(input.id, tx);
        guard(editBlocker(a.status));
        const sovIds = new Set((await sovFor(a.projectId, tx)).map(s => s.id));
        for (const l of input.lines ?? []) if (!sovIds.has(l.sovLineId)) bad("Pay app line is not on this job's schedule of values");
        if (input.periodTo) {
          const { apps } = await appsFor(a.projectId, tx);
          const previous = apps.filter(x => x.number < a.number).sort((x, y) => y.number - x.number)[0] ?? null;
          guard(periodBlocker(input.periodTo, previous));
        }
        if (input.lines) await writeLines(tx, a.id, input.lines);
        const set: Partial<typeof payApps.$inferInsert> = {};
        if (input.periodTo) set.periodTo = input.periodTo;
        if (input.retainagePct != null) set.retainagePct = input.retainagePct;
        if (input.notes !== undefined) set.notes = input.notes;
        if (Object.keys(set).length) await tx.update(payApps).set(set).where(eq(payApps.id, a.id));
        return payAppView(a.id, tx);
      });
    }),

  /** Suggest this period from erection progress on sequence-linked lines. */
  fill: protectedProcedure.input(z.object({ id: zId })).mutation(async ({ ctx, input }) => {
    const first = await appOr404(input.id, await db());
    await requireJobModule(ctx, first.projectId, FIN);
    const p = await getProjectOr404(first.projectId);
    const d = await db();
    const seqs = await d.select().from(tasks).where(and(eq(tasks.projectId, p.id), eq(tasks.kind, "sequence")));
    const by = p.progressMethod === "pieces" ? "pieces" : "tonnage";
    const map = new Map(seqs.map(s => [s.id, { name: s.name, percent: sequencePercent(s, p.progressStage as Stage, by) }]));
    return withJobLock(p.id, async tx => {
      const a = await appOr404(input.id, tx);
      guard(editBlocker(a.status));
      const r = fillFromProgress((await payAppView(a.id, tx)).sheet.rows, map);
      await writeLines(tx, a.id, r.lines);
      return { notes: r.notes, view: await payAppView(a.id, tx) };
    });
  }),

  submit: protectedProcedure.input(z.object({ id: zId, submittedOn: zDayOpt })).mutation(async ({ ctx, input }) => {
    const first = await appOr404(input.id, await db());
    await requireJobModule(ctx, first.projectId, FIN);
    const submittedOn = input.submittedOn ?? (await orgToday());
    const view = await withJobLock(first.projectId, async tx => {
      const a = await appOr404(input.id, tx);
      guard(editBlocker(a.status));
      // Checked and snapshotted under the lock: what was checked is what the GC gets.
      const v = await payAppView(a.id, tx);
      if (v.problems.length) bad(`Fix before submitting: ${v.problems.join("; ")}`);
      const p = await projectOr404(a.projectId, tx);
      await tx.update(payApps).set({ status: "submitted", submittedOn, sovSnapshot: await sovFor(a.projectId, tx), contractSnapshot: p.contractValue }).where(eq(payApps.id, a.id));
      return payAppView(a.id, tx);
    });
    await logActivity(ctx, { projectId: first.projectId, entityType: "project", entityId: first.projectId, action: "updated", summary: `Submitted ${payAppLabel(first.number)} — ${view.summary.currentPaymentDue.toFixed(2)} due` });
    return view;
  }),

  approve: protectedProcedure.input(z.object({ id: zId, approvedOn: zDayOpt })).mutation(async ({ ctx, input }) => {
    const first = await appOr404(input.id, await db());
    await requireJobModule(ctx, first.projectId, FIN);
    const approvedOn = input.approvedOn ?? (await orgToday());
    return withJobLock(first.projectId, async tx => {
      const a = await appOr404(input.id, tx);
      if (a.status !== "submitted") bad("Only a submitted pay app can be marked approved");
      await tx.update(payApps).set({ status: "approved", approvedOn }).where(eq(payApps.id, a.id));
      return payAppView(a.id, tx);
    });
  }),

  /** Record the total the GC paid. Paid in full marks the app paid; a part payment keeps it open. A credit app is settled with a negative amount. */
  recordPayment: protectedProcedure.input(z.object({ id: zId, paidAmount: z.number().min(-1e10).max(1e10), paidOn: zDay })).mutation(async ({ ctx, input }) => {
    const first = await appOr404(input.id, await db());
    await requireJobModule(ctx, first.projectId, FIN);
    return withJobLock(first.projectId, async tx => {
      const a = await appOr404(input.id, tx);
      if (!isIssued(a.status)) bad("Submit the pay app before recording a payment");
      const view = await payAppView(a.id, tx);
      const r = paymentOutcome({ due: view.summary.currentPaymentDue, paidAmount: input.paidAmount, status: a.status, approvedOn: a.approvedOn });
      if ("error" in r) bad(`${r.error} on ${payAppLabel(a.number)}`);
      else await tx.update(payApps).set({ paidAmount: round2(input.paidAmount), paidOn: input.paidOn, status: r.status }).where(eq(payApps.id, a.id));
      return payAppView(a.id, tx);
    });
  }),

  reopen: protectedProcedure.input(z.object({ id: zId })).mutation(async ({ ctx, input }) => {
    const first = await appOr404(input.id, await db());
    await requireJobModule(ctx, first.projectId, FIN);
    const view = await withJobLock(first.projectId, async tx => {
      const a = await appOr404(input.id, tx);
      const { apps } = await appsFor(a.projectId, tx);
      guard(reopenBlocker(a, apps));
      // Another app may have been started since this one was issued; only one draft at a time.
      guard(createBlocker(apps.filter(x => x.id !== a.id)));
      await tx.update(payApps).set({ status: "draft", submittedOn: null, approvedOn: null, sovSnapshot: null, contractSnapshot: null }).where(eq(payApps.id, a.id));
      return payAppView(a.id, tx);
    });
    await logActivity(ctx, { projectId: first.projectId, entityType: "project", entityId: first.projectId, action: "updated", summary: `Reopened ${payAppLabel(first.number)}` });
    return view;
  }),

  /** Delete the draft (only the latest app can be a draft). */
  remove: protectedProcedure.input(z.object({ id: zId })).mutation(async ({ ctx, input }) => {
    const first = await appOr404(input.id, await db());
    await requireJobModule(ctx, first.projectId, FIN);
    await withJobLock(first.projectId, async tx => {
      const a = await appOr404(input.id, tx);
      if (a.status !== "draft") bad("Only a draft pay app can be deleted — reopen it first");
      await tx.delete(payAppLines).where(eq(payAppLines.payAppId, a.id));
      await tx.delete(payApps).where(eq(payApps.id, a.id));
    });
    return { ok: true };
  }),
});
