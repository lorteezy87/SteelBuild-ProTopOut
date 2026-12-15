import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { PAY_APP_STATUSES, liveSheet, round2, rowProblem, type PayAppStatus } from "@shared/billing";
import { ErrorState, Field, Panel, TitleBlock } from "@/components/brand/Layout";
import { ConfirmButton, NumberInput, RecordDrawer } from "@/components/brand/Controls";
import { Pill } from "@/components/brand/Status";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { errMsg, fmtDate, fmtMoney, toDay } from "@/lib/format";
import { trpc } from "@/lib/trpc";

const money = (n: number | null | undefined) => fmtMoney(n, { cents: true });
const TONE: Record<PayAppStatus, "gray" | "blue" | "amber" | "green"> = { draft: "gray", submitted: "blue", approved: "amber", paid: "green" };
type Edit = { workThisPeriod: number; storedMaterials: number };

/** One pay application: continuation sheet (G703) you fill in, and the G702 summary it adds up to. */
export function PayAppEditor({ id, projectId, onClose }: { id: number; projectId: number; onClose: () => void }) {
  const q = trpc.billing.get.useQuery({ id });
  const utils = trpc.useUtils();
  const [edits, setEdits] = useState<Map<number, Edit>>(new Map());
  const [head, setHead] = useState({ periodTo: "", retainagePct: 10, notes: "" });
  const [payment, setPayment] = useState<{ amount: number | null; on: string } | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  // A background refetch must not wipe what's being typed; after our own save it re-seeds.
  const dirtyRef = useRef(false);
  const reseed = useRef(true);
  useEffect(() => {
    if (!q.data) return;
    if (dirtyRef.current && !reseed.current) return;
    reseed.current = false;
    setEdits(new Map(q.data.sheet.rows.map(r => [r.sovLineId, { workThisPeriod: r.thisPeriod, storedMaterials: r.storedMaterials }])));
    setHead({ periodTo: q.data.app.periodTo, retainagePct: q.data.app.retainagePct, notes: q.data.app.notes ?? "" });
  }, [q.data]);
  const refresh = () => Promise.all([utils.billing.get.invalidate({ id }), utils.billing.overview.invalidate({ projectId }), utils.financials.summary.invalidate({ projectId })]);
  const onError = (e: unknown) => toast.error(errMsg(e));
  const ok = (msg: string) => async () => {
    reseed.current = true;
    await refresh();
    toast.success(msg);
  };
  const save = trpc.billing.update.useMutation({ onSuccess: ok("Pay app saved."), onError });
  const fill = trpc.billing.fill.useMutation({
    onSuccess: async r => {
      reseed.current = true;
      await refresh();
      setNotes(r.notes);
      toast.success(r.notes.length ? "Filled from progress — see the notes." : "Filled from progress.");
    },
    onError,
  });
  const submit = trpc.billing.submit.useMutation({ onSuccess: ok("Pay app submitted."), onError });
  const approve = trpc.billing.approve.useMutation({ onSuccess: ok("Marked approved."), onError });
  const pay = trpc.billing.recordPayment.useMutation({ onSuccess: async () => { await ok("Payment recorded.")(); setPayment(null); }, onError });
  const reopen = trpc.billing.reopen.useMutation({ onSuccess: ok("Reopened as a draft."), onError });
  const remove = trpc.billing.remove.useMutation({ onSuccess: async () => { await utils.billing.overview.invalidate({ projectId }); toast.success("Draft deleted."); onClose(); }, onError });

  const live = useMemo(() => {
    if (!q.data) return null;
    // Same per-line math as the saved app, so a draft never shows a figure a cent off from the printed one.
    const sheet = liveSheet(q.data.sheet.rows, edits, head.retainagePct);
    const t = sheet.totals;
    const s = q.data.summary;
    const earned = round2(t.completedAndStored - t.retainage);
    return { rows: sheet.rows, completed: t.completedAndStored, retainage: t.retainage, earned, stored: t.storedMaterials, due: round2(earned - s.previousCertificates), balanceToFinish: round2(s.contractSumToDate - earned), thisPeriod: t.thisPeriod };
  }, [q.data, edits, head.retainagePct]);

  if (q.isLoading) return null;
  if (q.error || !q.data || !live) return <ErrorState error={q.error ?? new Error("Pay app not found")} />;
  const { app, summary: s, problems } = q.data;
  const status = app.status as PayAppStatus;
  const draft = status === "draft";
  const dirty =
    head.periodTo !== app.periodTo ||
    head.retainagePct !== app.retainagePct ||
    (head.notes || null) !== (app.notes || null) ||
    q.data.sheet.rows.some(r => {
      const e = edits.get(r.sovLineId);
      return e && (e.workThisPeriod !== r.thisPeriod || e.storedMaterials !== r.storedMaterials);
    });
  dirtyRef.current = dirty;
  const close = () => {
    if (dirty && !window.confirm("Discard the changes you haven't saved on this pay app?")) return;
    onClose();
  };
  const setEdit = (sovLineId: number, patch: Partial<Edit>) =>
    setEdits(m => {
      const next = new Map(m);
      next.set(sovLineId, { ...(m.get(sovLineId) ?? { workThisPeriod: 0, storedMaterials: 0 }), ...patch });
      return next;
    });
  const doSave = () =>
    save.mutate({
      id,
      periodTo: head.periodTo,
      retainagePct: head.retainagePct,
      notes: head.notes || null,
      lines: Array.from(edits, ([sovLineId, e]) => ({ sovLineId, workThisPeriod: e.workThisPeriod, storedMaterials: e.storedMaterials })),
    });
  const owed = round2(s.currentPaymentDue - app.paidAmount);
  return (
    <RecordDrawer
      open
      onOpenChange={o => !o && close()}
      eyebrow="Application for payment"
      title={`${app.label} · period to ${fmtDate(app.periodTo)}`}
      width={1180}
      actions={<Pill tone={TONE[status] ?? "gray"}>{PAY_APP_STATUSES[status] ?? app.status}</Pill>}
      footer={
        <div className="flex flex-wrap items-center gap-2">
          <a className="text-sm text-[var(--tp-accent-ink)] hover:underline" href={`/print/payapp/${id}`} target="_blank" rel="noreferrer">Print / PDF</a>
          {draft && (
            <ConfirmButton variant="ghost" destructive title={`Delete ${app.label}?`} body="The draft and its lines are removed. Earlier pay apps are not affected." confirmLabel="Delete draft" onConfirm={() => remove.mutate({ id })}>
              Delete draft
            </ConfirmButton>
          )}
          {!draft && q.data.canReopen && (
            <ConfirmButton title={`Reopen ${app.label}?`} body="It goes back to a draft so you can change it. Use this when the GC sends it back for revision." confirmLabel="Reopen" onConfirm={() => reopen.mutate({ id })}>
              Reopen
            </ConfirmButton>
          )}
          <span className="num ml-auto font-semibold">Due this app {money(draft ? live.due : s.currentPaymentDue)}</span>
          {draft && <Button variant="outline" disabled={fill.isPending || dirty} title={dirty ? "Save first" : undefined} onClick={() => fill.mutate({ id })}>Fill from progress</Button>}
          {draft && <Button variant="outline" disabled={!dirty || save.isPending} onClick={doSave}>Save</Button>}
          {draft && (
            <ConfirmButton
              variant="default"
              size="default"
              disabled={dirty || problems.length > 0}
              title={`Submit ${app.label}?`}
              body={`${money(s.currentPaymentDue)} due. It locks once submitted; reopen it if the GC sends it back.`}
              confirmLabel="Submit"
              onConfirm={() => submit.mutate({ id, submittedOn: toDay(new Date()) })}
            >
              Submit
            </ConfirmButton>
          )}
          {status === "submitted" && <Button variant="outline" onClick={() => approve.mutate({ id, approvedOn: toDay(new Date()) })}>Mark approved</Button>}
          {(status === "submitted" || status === "approved") && <Button onClick={() => setPayment({ amount: s.currentPaymentDue, on: toDay(new Date()) })}>Record payment</Button>}
        </div>
      }
    >
      <div className="space-y-4 p-4">
        {draft && problems.length > 0 && !dirty && (
          <div className="rounded-md border border-[var(--tp-red)] p-3 text-sm">
            <div className="font-semibold">Can't submit yet</div>
            <ul className="mt-1 list-disc pl-5">{problems.map(p => <li key={p}>{p}</li>)}</ul>
          </div>
        )}
        {notes.length > 0 && (
          <div className="rounded-md border border-[var(--tp-amber)] p-3 text-sm">
            <div className="font-semibold">Fill from progress</div>
            <ul className="mt-1 list-disc pl-5">{notes.map(n => <li key={n}>{n}</li>)}</ul>
          </div>
        )}
        <fieldset disabled={!draft} className="grid gap-3 sm:grid-cols-4">
          <Field label="Period to"><Input type="date" value={head.periodTo} onChange={e => setHead(h => ({ ...h, periodTo: e.target.value }))} /></Field>
          <Field label="Retainage (%)"><NumberInput min={0} step="0.5" value={head.retainagePct} onChange={v => setHead(h => ({ ...h, retainagePct: Math.min(100, Math.max(0, v ?? 0)) }))} disabled={!draft} /></Field>
          <Field label="Notes" className="sm:col-span-2"><Textarea rows={1} value={head.notes} onChange={e => setHead(h => ({ ...h, notes: e.target.value }))} /></Field>
        </fieldset>

        <Panel title="Continuation sheet" bodyClassName="p-0">
          <div className="overflow-x-auto">
            <table className="tp-table text-[13px]">
              <thead>
                <tr>
                  <th>Item</th><th>Description</th><th className="right">Scheduled value</th><th className="right">From previous</th>
                  <th className="right w-36">This period</th><th className="right w-32">Materials stored</th><th className="right">Completed & stored</th><th className="right">%</th><th className="right">Balance</th>
                </tr>
              </thead>
              <tbody>
                {live.rows.map(r => (
                  <tr key={r.sovLineId} className={rowProblem(r) ? "bg-[color-mix(in_oklab,var(--tp-red)_10%,transparent)]" : undefined}>
                    <td className="num">{r.itemNo}</td>
                    <td>{r.description}</td>
                    <td className="right num">{money(r.scheduledValue)}</td>
                    <td className="right num">{money(r.fromPrevious)}</td>
                    <td className="right">{draft ? <NumberInput step="0.01" value={r.thisPeriod} onChange={v => setEdit(r.sovLineId, { workThisPeriod: v ?? 0 })} /> : <span className="num">{money(r.thisPeriod)}</span>}</td>
                    <td className="right">{draft ? <NumberInput min={0} step="0.01" value={r.storedMaterials} onChange={v => setEdit(r.sovLineId, { storedMaterials: Math.max(0, v ?? 0) })} /> : <span className="num">{money(r.storedMaterials)}</span>}</td>
                    <td className="right num">{money(r.completedAndStored)}</td>
                    <td className="right num">{r.pct == null ? "—" : `${r.pct.toFixed(1)} %`}</td>
                    <td className="right num">{money(r.balance)}</td>
                  </tr>
                ))}
                <tr className="font-semibold">
                  <td colSpan={2} className="right">Totals</td>
                  <td className="right num">{money(q.data.sheet.totals.scheduledValue)}</td>
                  <td className="right num">{money(q.data.sheet.totals.fromPrevious)}</td>
                  <td className="right num">{money(live.thisPeriod)}</td>
                  <td className="right num">{money(live.stored)}</td>
                  <td className="right num">{money(live.completed)}</td>
                  <td />
                  <td className="right num">{money(round2(q.data.sheet.totals.scheduledValue - live.completed))}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </Panel>

        <Panel title="Application summary">
          <TitleBlock
            cells={[
              { label: "1 · Original contract", value: <span className="num">{money(s.originalContract)}</span> },
              { label: "2 · Net change by COs", value: <span className="num">{money(s.netChangeByCo)}</span> },
              { label: "3 · Contract sum to date", value: <span className="num">{money(s.contractSumToDate)}</span> },
              { label: "4 · Completed & stored to date", value: <span className="num">{money(live.completed)}</span> },
              { label: `5 · Retainage (${head.retainagePct} %)`, value: <span className="num">{money(live.retainage)}</span> },
              { label: "6 · Earned less retainage", value: <span className="num">{money(live.earned)}</span> },
              { label: "7 · Less previous certificates", value: <span className="num">{money(s.previousCertificates)}</span> },
              { label: "8 · Current payment due", value: <span className="num font-semibold">{money(live.due)}</span> },
              { label: "9 · Balance to finish incl. retainage", value: <span className="num">{money(live.balanceToFinish)}</span> },
            ]}
          />
          {!draft && (
            <p className="mt-3 text-sm text-[var(--tp-muted)]">
              Submitted {fmtDate(app.submittedOn)}
              {app.approvedOn ? ` · approved ${fmtDate(app.approvedOn)}` : ""}
              {app.paidAmount > 0 ? ` · paid ${money(app.paidAmount)}${app.paidOn ? ` on ${fmtDate(app.paidOn)}` : ""}` : ""}
              {status !== "paid" && owed > 0 ? ` · ${money(owed)} still owed` : ""}
            </p>
          )}
        </Panel>

        {payment && (
          <Panel title="Record payment" bodyClassName="flex flex-wrap items-end gap-3 p-3">
            <Field label={s.currentPaymentDue < 0 ? "Amount credited ($, negative)" : "Amount received ($)"}><NumberInput min={s.currentPaymentDue < 0 ? undefined : 0} step="0.01" value={payment.amount} onChange={v => setPayment(p => p && { ...p, amount: v })} /></Field>
            <Field label="Received on"><Input type="date" value={payment.on} onChange={e => setPayment(p => p && { ...p, on: e.target.value })} /></Field>
            <span className="pb-2 text-sm text-[var(--tp-muted)]">{s.currentPaymentDue < 0 ? `Total credited to the GC on this app, of the ${money(s.currentPaymentDue)} credit.` : `Total received on this app, of ${money(s.currentPaymentDue)} due.`}</span>
            <Button className="ml-auto" disabled={payment.amount == null || !payment.on || pay.isPending} onClick={() => payment.amount != null && pay.mutate({ id, paidAmount: payment.amount, paidOn: payment.on })}>Save payment</Button>
            <Button variant="ghost" onClick={() => setPayment(null)}>Cancel</Button>
          </Panel>
        )}
      </div>
    </RecordDrawer>
  );
}
