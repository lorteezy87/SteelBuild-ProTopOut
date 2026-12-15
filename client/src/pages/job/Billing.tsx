import { useEffect, useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { PAY_APP_STATUSES, type PayAppStatus } from "@shared/billing";
import { EmptyState, ErrorState, Field, Loading, Panel } from "@/components/brand/Layout";
import { NumberInput, RecordDrawer, SimpleSelect } from "@/components/brand/Controls";
import { Pill } from "@/components/brand/Status";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PayAppEditor } from "@/features/billing/PayAppEditor";
import { errMsg, fmtDate, fmtMoney, toDay } from "@/lib/format";
import type { RouterOutputs } from "@/lib/ref";
import { trpc } from "@/lib/trpc";
import { useJob, useSearchParam } from "./JobContext";

export const PAY_APP_TONE: Record<PayAppStatus, "gray" | "blue" | "amber" | "green"> = { draft: "gray", submitted: "blue", approved: "amber", paid: "green" };
const money = (n: number | null | undefined) => fmtMoney(n, { cents: true });

type SovDraft = { id?: number; itemNo: string; description: string; scheduledValue: number; sequenceTaskId: number | null; coItemId: number | null; billedToDate: number; onIssuedApp: boolean };

/** Job tab: schedule of values and monthly pay applications. */
export default function Billing() {
  const { projectId, data: job } = useJob();
  const q = trpc.billing.overview.useQuery({ projectId }, { enabled: job.canFinancials });
  const linked = useSearchParam("payapp");
  const [openId, setOpenId] = useState<number | null>(linked ? Number(linked) : null);
  const [editingSov, setEditingSov] = useState(false);
  const [newPeriod, setNewPeriod] = useState<string | null>(null);
  const utils = trpc.useUtils();
  const onError = (e: unknown) => toast.error(errMsg(e));
  const create = trpc.billing.create.useMutation({
    onSuccess: async r => {
      await utils.billing.overview.invalidate({ projectId });
      setNewPeriod(null);
      setOpenId(r.id);
    },
    onError,
  });
  if (!job.canFinancials) return <ErrorState error={new Error("Financial access is required for this job.")} />;
  if (q.isLoading) return <Loading label="Loading billing…" />;
  if (q.error || !q.data) return <ErrorState error={q.error ?? new Error("Billing not found")} />;
  const d = q.data;
  const sovTotal = d.sov.reduce((t, s) => t + s.scheduledValue, 0);
  const draftOpen = d.apps.some(a => a.status === "draft");
  return (
    <div className="space-y-4 p-6">
      <Panel
        title="Schedule of values"
        actions={<Button size="sm" variant="outline" onClick={() => setEditingSov(true)}>{d.sov.length ? "Edit" : "Set up"}</Button>}
        bodyClassName="p-0"
      >
        {!d.sov.length ? (
          <EmptyState title="No schedule of values yet" body="Break the contract into the lines you bill against — mobilization, each erection sequence, deck, misc. Link a line to a sequence and the pay app can fill itself from tons erected." />
        ) : (
          <div className="overflow-x-auto">
            <table className="tp-table">
              <thead><tr><th>Item</th><th>Description</th><th>Follows</th><th className="right">Scheduled value</th><th className="right">Billed to date</th><th className="right">%</th></tr></thead>
              <tbody>
                {d.sov.map(s => (
                  <tr key={s.id}>
                    <td className="num">{s.itemNo}</td>
                    <td>{s.description}{s.coItemId != null && <Pill tone="blue" className="ml-2">CO</Pill>}</td>
                    <td className="text-[var(--tp-muted)]">{d.sequences.find(x => x.id === s.sequenceTaskId)?.name ?? "—"}</td>
                    <td className="right num">{money(s.scheduledValue)}</td>
                    <td className="right num">{money(s.billedToDate)}</td>
                    <td className="right num">{s.scheduledValue > 0 ? `${Math.round((s.billedToDate / s.scheduledValue) * 100)} %` : "—"}</td>
                  </tr>
                ))}
                <tr className="font-semibold">
                  <td colSpan={3} className="right">Total</td>
                  <td className="right num">{money(sovTotal)}</td>
                  <td className="right num">{money(d.sov.reduce((t, s) => t + s.billedToDate, 0))}</td>
                  <td />
                </tr>
              </tbody>
            </table>
          </div>
        )}
        {(!d.sovMatchesContract && d.sov.length > 0) && (
          <p className="border-t px-4 py-2 text-sm text-[var(--tp-red)]">
            Base lines total {money(d.baseTotal)} but the original contract is {money(d.contractValue)}. Pay apps can't be submitted until they match.
          </p>
        )}
        {d.coNotOnSov.length > 0 && (
          <p className="border-t px-4 py-2 text-sm text-[var(--tp-amber)]">
            {d.coNotOnSov.length} approved change order{d.coNotOnSov.length === 1 ? " isn't" : "s aren't"} on the schedule of values yet ({money(d.coNotOnSov.reduce((t, c) => t + c.amount, 0))}).
          </p>
        )}
      </Panel>

      <Panel
        title="Pay applications"
        actions={
          <Button size="sm" disabled={!d.sov.length || draftOpen} title={draftOpen ? "Finish the draft first" : !d.sov.length ? "Set up the schedule of values first" : undefined} onClick={() => setNewPeriod(toDay(new Date()))}>
            <Plus className="size-3.5" /> Pay app
          </Button>
        }
        bodyClassName="p-0"
      >
        {!d.apps.length ? (
          <EmptyState title="No pay apps yet" body={d.billingDay ? `Billing day is the ${d.billingDay}${ordinal(d.billingDay)} — Today reminds you 5 days ahead.` : "Set a billing day on the job (Edit job) to get a reminder on Today."} />
        ) : (
          <div className="overflow-x-auto">
            <table className="tp-table">
              <thead><tr><th>Pay app</th><th>Period to</th><th>Status</th><th>Submitted</th><th className="right">Completed & stored</th><th className="right">Retainage</th><th className="right">Due this app</th><th className="right">Paid</th></tr></thead>
              <tbody>
                {d.apps.map(a => (
                  <tr key={a.id} className="cursor-pointer" onClick={() => setOpenId(a.id)}>
                    <td className="num font-medium">{a.label}</td>
                    <td className="num">{fmtDate(a.periodTo)}</td>
                    <td><Pill tone={PAY_APP_TONE[a.status as PayAppStatus] ?? "gray"}>{PAY_APP_STATUSES[a.status as PayAppStatus] ?? a.status}</Pill></td>
                    <td className="num">{a.submittedOn ? fmtDate(a.submittedOn) : "—"}</td>
                    <td className="right num">{money(a.completedAndStored)}</td>
                    <td className="right num">{money(a.retainage)}</td>
                    <td className="right num">{money(a.currentPaymentDue)}</td>
                    <td className="right num">{a.status === "draft" ? "—" : money(a.paidAmount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      {editingSov && <SovEditor projectId={projectId} data={d} onClose={() => setEditingSov(false)} />}
      {newPeriod != null && (
        <RecordDrawer
          open
          onOpenChange={o => !o && setNewPeriod(null)}
          eyebrow="New pay application"
          title={`Pay App #${(d.apps[0]?.number ?? 0) + 1}`}
          width={420}
          footer={<Button disabled={!newPeriod || create.isPending} onClick={() => newPeriod && create.mutate({ projectId, periodTo: newPeriod })}>Start pay app</Button>}
        >
          <div className="space-y-3 p-4">
            <Field label="Period to"><Input type="date" value={newPeriod} onChange={e => setNewPeriod(e.target.value)} /></Field>
            <p className="text-sm text-[var(--tp-muted)]">Retainage starts at the job's {d.retainagePct} %; you can change it on the app while it's a draft.</p>
          </div>
        </RecordDrawer>
      )}
      {openId != null && <PayAppEditor id={openId} projectId={projectId} onClose={() => setOpenId(null)} />}
    </div>
  );
}

const ordinal = (n: number) => (n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th");

type Overview = RouterOutputs["billing"]["overview"];

function SovEditor({ projectId, data, onClose }: { projectId: number; data: Overview; onClose: () => void }) {
  // Seeded on open, so the editor never starts empty (an empty list would read as "everything removed").
  const [lines, setLines] = useState<SovDraft[]>(() => data.sov.map(s => ({ ...s })));
  const dirtyRef = useRef(false);
  // A background refetch doesn't overwrite lines being edited.
  useEffect(() => {
    if (!dirtyRef.current) setLines(data.sov.map(s => ({ ...s })));
  }, [data.sov]);
  const strip = (ls: SovDraft[]) => JSON.stringify(ls.map(({ billedToDate: _b, onIssuedApp: _o, ...l }) => l));
  const dirty = strip(lines) !== strip(data.sov.map(s => ({ ...s })));
  dirtyRef.current = dirty;
  const close = () => {
    if (dirty && !window.confirm("Discard the changes you haven't saved on the schedule of values?")) return;
    onClose();
  };
  const utils = trpc.useUtils();
  const onError = (e: unknown) => toast.error(errMsg(e));
  const refresh = () => utils.billing.overview.invalidate({ projectId });
  const save = trpc.billing.saveSov.useMutation({ onSuccess: async () => { dirtyRef.current = false; await refresh(); toast.success("Schedule of values saved."); onClose(); }, onError });
  // Stays open so the new lines can be reviewed; only offered with nothing unsaved, so no edit is lost.
  const addCos = trpc.billing.addApprovedCos.useMutation({ onSuccess: async r => { await refresh(); toast.success(r.added ? `Added ${r.added} change order line${r.added === 1 ? "" : "s"}.` : "No approved change orders to add."); }, onError });
  const setLine = (i: number, patch: Partial<SovDraft>) => setLines(ls => ls.map((l, n) => (n === i ? { ...l, ...patch } : l)));
  const base = lines.filter(l => l.coItemId == null).reduce((t, l) => t + (l.scheduledValue || 0), 0);
  const diff = Math.round((base - data.contractValue) * 100) / 100;
  const nextItem = () => String(lines.filter(l => l.coItemId == null).length + 1);
  const doSave = () => {
    if (lines.some(l => !l.itemNo.trim() || !l.description.trim())) return toast.error("Every line needs an item number and a description.");
    save.mutate({ projectId, lines: lines.map(({ billedToDate: _b, onIssuedApp: _o, ...l }) => ({ ...l, itemNo: l.itemNo.trim(), description: l.description.trim() })) });
  };
  return (
    <RecordDrawer
      open
      onOpenChange={o => !o && close()}
      eyebrow="Billing"
      title="Schedule of values"
      width={1000}
      footer={
        <div className="flex flex-wrap items-center gap-2">
          {data.coNotOnSov.length > 0 && <Button variant="outline" disabled={addCos.isPending || dirty} title={dirty ? "Save your changes first" : undefined} onClick={() => addCos.mutate({ projectId })}>Add {data.coNotOnSov.length} approved CO{data.coNotOnSov.length === 1 ? "" : "s"}</Button>}
          <span className={`ml-auto text-sm ${diff === 0 ? "text-[var(--tp-muted)]" : "text-[var(--tp-red)]"}`}>
            Base lines {money(base)} {diff === 0 ? "= contract" : `${diff > 0 ? "over" : "under"} contract by ${money(Math.abs(diff))}`}
          </span>
          <Button disabled={save.isPending} onClick={doSave}>Save</Button>
        </div>
      }
    >
      <div className="space-y-3 p-4">
        <div className="overflow-x-auto">
          <table className="tp-table">
            <thead><tr><th className="w-24">Item</th><th>Description</th><th className="w-56">Follows sequence</th><th className="w-40 right">Scheduled value</th><th className="w-32 right">Billed</th><th className="w-10" /></tr></thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={l.id ?? `new-${i}`}>
                  <td><Input value={l.itemNo} maxLength={16} onChange={e => setLine(i, { itemNo: e.target.value })} /></td>
                  <td><Input value={l.description} maxLength={300} onChange={e => setLine(i, { description: e.target.value })} /></td>
                  <td>
                    <SimpleSelect size="sm" allowNone noneLabel="— Not linked —" value={l.sequenceTaskId ? String(l.sequenceTaskId) : null} options={data.sequences.map(s => ({ value: String(s.id), label: s.name }))} onChange={v => setLine(i, { sequenceTaskId: v ? Number(v) : null })} />
                  </td>
                  <td><NumberInput min={l.coItemId != null ? undefined : 0} step="0.01" value={l.scheduledValue} onChange={v => setLine(i, { scheduledValue: v ?? 0 })} /></td>
                  <td className="right num">{l.billedToDate ? money(l.billedToDate) : "—"}</td>
                  <td>
                    <Button size="icon" variant="ghost" aria-label="Remove line" disabled={l.billedToDate !== 0 || l.onIssuedApp} title={l.billedToDate !== 0 || l.onIssuedApp ? "On an issued pay app — can't be removed" : "Remove line"} onClick={() => setLines(ls => ls.filter((_, n) => n !== i))}>
                      <Trash2 className="size-4" />
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Button size="sm" variant="outline" onClick={() => setLines(ls => [...ls, { itemNo: nextItem(), description: "", scheduledValue: 0, sequenceTaskId: null, coItemId: null, billedToDate: 0, onIssuedApp: false }])}>
          <Plus className="size-3.5" /> Line
        </Button>
        <p className="text-sm text-[var(--tp-muted)]">Base lines must add up to the original contract ({money(data.contractValue)}). Approved change orders go on as their own lines; a deductive change order is a credit (negative) line. A line on an issued pay app can't be removed, and a billed line can't be set below what's billed.</p>
      </div>
    </RecordDrawer>
  );
}
