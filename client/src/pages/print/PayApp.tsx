import { ErrorState, Loading } from "@/components/brand/Layout";
import { fmtDate, fmtMoney } from "@/lib/format";
import { trpc } from "@/lib/trpc";
import { PrintShell } from "./PrintShell";

const money = (n: number) => fmtMoney(n, { cents: true });
const pct = (n: number | null) => (n == null ? "—" : `${n.toFixed(1)}\u00a0%`);

/** Printable pay application: summary (G702 layout) and continuation sheet (G703 layout). */
export default function PayAppPrint({ params }: { params: { id: string } }) {
  const q = trpc.billing.get.useQuery({ id: Number(params.id) });
  if (q.isLoading) return <Loading label="Loading pay app…" />;
  if (q.error || !q.data) return <ErrorState error={q.error ?? new Error("Pay app not found")} />;
  const { app, project, sheet, summary: s } = q.data;
  const draft = app.status === "draft";
  const lines: [string, string, number][] = [
    ["1", "Original contract sum", s.originalContract],
    ["2", "Net change by change orders", s.netChangeByCo],
    ["3", "Contract sum to date (1 + 2)", s.contractSumToDate],
    ["4", "Total completed and stored to date", s.completedAndStored],
    ["5", `Retainage (${app.retainagePct} % of line 4)`, s.retainage],
    ["6", "Total earned less retainage (4 − 5)", s.earnedLessRetainage],
    ["7", "Less previous certificates for payment", s.previousCertificates],
    ["8", "Current payment due (6 − 7)", s.currentPaymentDue],
    ["9", "Balance to finish, including retainage (3 − 6)", s.balanceToFinish],
  ];
  return (
    <PrintShell title="Application and Certificate for Payment" subtitle={`${app.label} · Period to ${fmtDate(app.periodTo, { year: true })}${draft ? " · DRAFT" : ""}`} projectId={project.id} landscape>
      <section className="mb-4 grid grid-cols-2 gap-6">
        <table>
          <tbody>
            {lines.map(([n, label, v]) => (
              <tr key={n} className={n === "8" ? "font-bold" : undefined}>
                <td style={{ width: 24 }}>{n}.</td>
                <td>{label}</td>
                <td className="right num">{money(v)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="text-[12px]">
          <div><b>Application no.:</b> {app.number}</div>
          <div><b>Period to:</b> {fmtDate(app.periodTo, { year: true })}</div>
          <div><b>Status:</b> {app.status}</div>
          {app.submittedOn && <div><b>Submitted:</b> {fmtDate(app.submittedOn, { year: true })}</div>}
          {app.approvedOn && <div><b>Approved:</b> {fmtDate(app.approvedOn, { year: true })}</div>}
          {app.paidOn && <div><b>Paid:</b> {money(app.paidAmount ?? 0)} on {fmtDate(app.paidOn, { year: true })}</div>}
          {app.notes && <p className="mt-2 whitespace-pre-wrap">{app.notes}</p>}
          <div className="mt-6 grid grid-cols-2 gap-6">
            <div className="border-t border-black pt-1">Contractor · signature / date</div>
            <div className="border-t border-black pt-1">Certified by · signature / date</div>
          </div>
        </div>
      </section>
      <h2 className="mb-1 text-[13px] font-bold uppercase">Continuation Sheet</h2>
      <table>
        <thead>
          <tr>
            <th>Item</th><th>Description of work</th><th className="right">Scheduled value</th><th className="right">From previous</th><th className="right">This period</th>
            <th className="right">Materials stored</th><th className="right">Completed &amp; stored</th><th className="right">%</th><th className="right">Balance to finish</th><th className="right">Retainage</th>
          </tr>
        </thead>
        <tbody>
          {sheet.rows.map(r => (
            <tr key={r.sovLineId}>
              <td>{r.itemNo}</td><td>{r.description}</td><td className="right num">{money(r.scheduledValue)}</td><td className="right num">{money(r.fromPrevious)}</td>
              <td className="right num">{money(r.thisPeriod)}</td><td className="right num">{money(r.storedMaterials)}</td><td className="right num">{money(r.completedAndStored)}</td>
              <td className="right num">{pct(r.pct)}</td><td className="right num">{money(r.balance)}</td><td className="right num">{money(r.retainage)}</td>
            </tr>
          ))}
          <tr className="font-bold">
            <td /><td>Totals</td><td className="right num">{money(sheet.totals.scheduledValue)}</td><td className="right num">{money(sheet.totals.fromPrevious)}</td>
            <td className="right num">{money(sheet.totals.thisPeriod)}</td><td className="right num">{money(sheet.totals.storedMaterials)}</td><td className="right num">{money(sheet.totals.completedAndStored)}</td>
            <td className="right num">{pct(sheet.totals.pct)}</td><td className="right num">{money(sheet.totals.balance)}</td><td className="right num">{money(sheet.totals.retainage)}</td>
          </tr>
        </tbody>
      </table>
    </PrintShell>
  );
}
