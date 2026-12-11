/* Phase 5 end-to-end checks: schedule of values, pay apps (G702/G703), receivables, productivity forecast, Today.
 * Run after e2e-phase1.cjs (needs the owner account). Any server build works; no fakes needed.
 * Usage: node scripts/e2e-phase5.cjs http://localhost:3460 pm@topout.test 'erect-the-steel-26' ./e2e-shots */
const { chromium } = require("playwright");
const fs = require("node:fs");

const [BASE = "http://localhost:3460", EMAIL = "pm@topout.test", PASSWORD = "erect-the-steel-26", OUT = "e2e-shots"] = process.argv.slice(2);
fs.mkdirSync(OUT, { recursive: true });
let failures = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? "PASS" : "FAIL"} ${msg}`);
  if (!cond) failures++;
};
const plusDays = (d, n) => {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};
const phoenixToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Phoenix", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

async function signIn(ctx, email, password) {
  const page = await ctx.newPage();
  await page.goto(BASE, { waitUntil: "networkidle" });
  const status = await page.evaluate(
    async ({ email, password }) =>
      (await fetch("/api/auth/login", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) })).status,
    { email, password },
  );
  const call = (proc, input, method = "POST") =>
    page.evaluate(
      async ({ proc, input, method }) => {
        const body = { json: input };
        const url = method === "GET" ? `/api/trpc/${proc}?input=${encodeURIComponent(JSON.stringify(body))}` : `/api/trpc/${proc}`;
        const res = await fetch(url, { method, credentials: "include", headers: { "Content-Type": "application/json" }, body: method === "GET" ? undefined : JSON.stringify(body) });
        const b = await res.json();
        return res.ok ? { ok: true, data: b.result.data.json } : { ok: false, code: b.error?.json?.data?.code, error: b.error?.json?.message ?? JSON.stringify(b).slice(0, 300) };
      },
      { proc, input, method },
    );
  const must = async (proc, input, method) => {
    const r = await call(proc, input, method);
    if (!r.ok) throw new Error(`${proc}: ${r.error}`);
    return r.data;
  };
  return { page, status, call, must };
}

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const { page, status, call, must } = await signIn(ctx, EMAIL, PASSWORD);
  ok(status === 200, `owner signed in (${status})`);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("response", r => {
    if (r.status() >= 500) errors.push(`HTTP ${r.status()} ${r.url()}`);
  });

  const today = phoenixToday();
  const dom = Number(today.slice(8, 10));
  const billingDay = Math.min(28, dom + 2);
  const lastMonth = plusDays(`${today.slice(0, 8)}01`, -1); // last day of the previous month
  const job = await must("projects.create", {
    code: `P5-${Date.now() % 100000}`, name: "Phase 5 check", state: "active", template: "blank", startDate: plusDays(today, -60),
    contractValue: 100000, retainagePct: 10, totalTons: 100, estimatedManHours: 500, billingDay, paymentTermsDays: 30,
  });
  const seqA = await must("tasks.create", { projectId: job.id, name: "Seq A — Low roof", kind: "sequence", durationDays: 5, startDate: plusDays(today, -30), plannedTons: 60 });
  const seqB = await must("tasks.create", { projectId: job.id, name: "Seq B — High roof", kind: "sequence", durationDays: 5, startDate: plusDays(today, -20), plannedTons: 40 });

  // 1. Schedule of values, first saved short of the contract.
  await must("billing.saveSov", { projectId: job.id, lines: [
    { itemNo: "1", description: "Structural steel — Seq A", scheduledValue: 60000, sequenceTaskId: seqA.id, coItemId: null },
    { itemNo: "2", description: "Structural steel — Seq B", scheduledValue: 30000, sequenceTaskId: seqB.id, coItemId: null },
  ] });
  let ov = await must("billing.overview", { projectId: job.id }, "GET");
  ok(ov.sov.length === 2, `schedule of values saved (${ov.sov.length} lines)`);

  // 2. Pay App #1 for last month; fill from erection progress.
  const app1 = await must("billing.create", { projectId: job.id, periodTo: lastMonth });
  const dup = await call("billing.create", { projectId: job.id, periodTo: today });
  ok(!dup.ok && /still a draft/.test(dup.error), `second app refused while #1 is a draft (${dup.error})`);
  const rep = await must("daily.save", { projectId: job.id, reportDate: plusDays(today, -35), crew: [], equipment: [], progress: [{ taskId: seqA.id, tons: 30, pieces: 40, note: null, stage: "set" }] });
  await must("daily.finalize", { id: rep.id, gateReasons: { [seqA.id]: "e2e" } });
  const filled = await must("billing.fill", { id: app1.id });
  const rowA = filled.view.sheet.rows.find(r => r.itemNo === "1");
  ok(rowA.thisPeriod === 30000, `fill from progress bills Seq A at 50 % erected (${rowA.thisPeriod})`);

  // 3. Submit is blocked by a short SOV, then by an overbilled line.
  let sub = await call("billing.submit", { id: app1.id });
  ok(!sub.ok && /Base schedule of values/.test(sub.error), `submit refused while the SOV is short of the contract (${sub.error})`);
  const lines = ov.sov;
  await must("billing.saveSov", { projectId: job.id, lines: lines.map(l => ({ id: l.id, itemNo: l.itemNo, description: l.description, scheduledValue: l.itemNo === "2" ? 40000 : l.scheduledValue, sequenceTaskId: l.sequenceTaskId, coItemId: l.coItemId })) });
  ov = await must("billing.overview", { projectId: job.id }, "GET");
  const lineB = ov.sov.find(l => l.itemNo === "2");
  const lineA = ov.sov.find(l => l.itemNo === "1");
  await must("billing.update", { id: app1.id, lines: [{ sovLineId: lineA.id, workThisPeriod: 30000, storedMaterials: 0 }, { sovLineId: lineB.id, workThisPeriod: 45000, storedMaterials: 0 }] });
  sub = await call("billing.submit", { id: app1.id });
  ok(!sub.ok && /past 100 %/.test(sub.error), `submit refused for a line billed past 100 % (${sub.error})`);
  await must("billing.update", { id: app1.id, lines: [{ sovLineId: lineA.id, workThisPeriod: 30000, storedMaterials: 0 }, { sovLineId: lineB.id, workThisPeriod: 0, storedMaterials: 5000 }] });

  // 4. Submit (40 days ago, so it is overdue at 30-day terms); G702 figures.
  const v1 = await must("billing.submit", { id: app1.id, submittedOn: plusDays(today, -40) });
  const s1 = v1.summary;
  ok(s1.completedAndStored === 35000 && s1.retainage === 3500 && s1.currentPaymentDue === 31500, `G702: completed 35,000 · retainage 3,500 · due 31,500 (${s1.completedAndStored} · ${s1.retainage} · ${s1.currentPaymentDue})`);
  const editSubmitted = await call("billing.update", { id: app1.id, notes: "late edit" });
  ok(!editSubmitted.ok && /reopen it/.test(editSubmitted.error), `a submitted app cannot be edited (${editSubmitted.error})`);

  // 5. Pay App #2 carries #1 forward; #1 cannot be reopened under it.
  const app2 = await must("billing.create", { projectId: job.id, periodTo: today });
  const v2 = await must("billing.get", { id: app2.id }, "GET");
  const r2A = v2.sheet.rows.find(r => r.itemNo === "1");
  const r2B = v2.sheet.rows.find(r => r.itemNo === "2");
  ok(r2A.fromPrevious === 30000 && r2B.storedMaterials === 5000 && v2.summary.previousCertificates === 31500, `#2 carries forward: from previous 30,000 · stored 5,000 · previous certificates 31,500 (${r2A.fromPrevious} · ${r2B.storedMaterials} · ${v2.summary.previousCertificates})`);
  const reopenUnder = await call("billing.reopen", { id: app1.id });
  ok(!reopenUnder.ok, `#1 cannot be reopened while #2 exists (${reopenUnder.error})`);
  await must("billing.remove", { id: app2.id });

  // 6. Approve and record a partial payment; a paid app cannot be reopened.
  await must("billing.approve", { id: app1.id, approvedOn: plusDays(today, -35) });
  const paid = await must("billing.recordPayment", { id: app1.id, paidAmount: 20000, paidOn: plusDays(today, -5) });
  ok(paid.app.status === "approved", `partial payment keeps the app approved (${paid.app.status})`);

  // 7. Financials: pay-app billing, receivables, over/under, productivity forecast.
  const fin = await must("financials.summary", { projectId: job.id }, "GET");
  ok(fin.billing.source === "pay_apps" && fin.billedToDate === 35000, `billed to date comes from Pay App #1 (${fin.billing.source} ${fin.billedToDate})`);
  ok(fin.billing.outstanding === 11500 && fin.billing.overdue.length === 1, `receivables: 11,500 outstanding and overdue (${fin.billing.outstanding}, ${fin.billing.overdue.length})`);
  ok(fin.forecast.erectedTons === 30, `forecast erected tons from sequence progress (${fin.forecast.erectedTons})`);
  ok(fin.forecast.estMhPerTon === 5, `estimated 5 man-hours / ton from the bid (${fin.forecast.estMhPerTon})`);

  // 8. Today: payment overdue, and pay app due when the billing day is within 5 days.
  const t = await must("today.summary", undefined, "GET");
  const flat = JSON.stringify(t);
  ok(flat.includes("Pay App #1 · 11,500.00 unpaid"), "Today lists the overdue payment");
  if (dom <= 26) ok(flat.includes("Pay app due") && flat.includes(`"projectId":${job.id}`), `Today lists this month's pay app as due (billing day ${billingDay})`);
  else console.log(`SKIP pay-app-due check (billing day would be ${billingDay}, today ${today})`);

  // 9. Screens: Billing tab, pay app editor, print, Financials.
  await page.goto(`${BASE}/jobs/${job.id}/billing`, { waitUntil: "networkidle" });
  await page.getByText("Pay App #1").first().waitFor({ timeout: 15000 });
  ok(await page.getByText("Schedule of values").first().isVisible(), "Billing tab shows the schedule of values");
  await page.screenshot({ path: `${OUT}/p5-billing.png`, fullPage: true });
  await page.goto(`${BASE}/jobs/${job.id}/billing?payapp=${app1.id}`, { waitUntil: "networkidle" });
  await page.getByText("Record payment").first().waitFor({ timeout: 15000 }).catch(() => {});
  await page.screenshot({ path: `${OUT}/p5-payapp.png` });
  await page.goto(`${BASE}/print/payapp/${app1.id}`, { waitUntil: "networkidle" });
  await page.getByText("Continuation Sheet").first().waitFor({ timeout: 15000 });
  const printText = await page.locator("body").innerText();
  ok(/Current payment due/.test(printText) && printText.includes("31,500.00") && !/AIA/.test(printText), "print shows the summary and continuation sheet");
  await page.screenshot({ path: `${OUT}/p5-print.png`, fullPage: true });
  await page.goto(`${BASE}/jobs/${job.id}/financials`, { waitUntil: "networkidle" });
  await page.getByText("Billing & receivables").first().waitFor({ timeout: 15000 });
  ok(await page.getByText("Cost forecast · productivity").first().isVisible(), "Financials shows billing and forecast panels");
  await page.screenshot({ path: `${OUT}/p5-financials.png`, fullPage: true });

  // 10. Review fixes: payments block reopen, issued apps are frozen, lines on issued apps stay, no save lands on a submitted app.
  const reopenPaid = await call("billing.reopen", { id: app1.id });
  ok(!reopenPaid.ok && /payment recorded/.test(reopenPaid.error), `an app with a payment recorded can't be reopened (${reopenPaid.error})`);
  await must("projects.update", { id: job.id, contractValue: 120000 });
  const sovNow = (await must("billing.overview", { projectId: job.id }, "GET")).sov;
  const keepAll = sovNow.map(l => ({ id: l.id, itemNo: l.itemNo, description: l.itemNo === "1" ? "Renamed later" : l.description, scheduledValue: l.scheduledValue, sequenceTaskId: l.sequenceTaskId, coItemId: l.coItemId }));
  await must("billing.saveSov", { projectId: job.id, lines: keepAll });
  const frozen = await must("billing.get", { id: app1.id }, "GET");
  ok(frozen.summary.originalContract === 100000 && frozen.sheet.rows[0].description === "Structural steel — Seq A", `Pay App #1 still shows what was submitted (${frozen.summary.originalContract}, ${frozen.sheet.rows[0].description})`);
  const rm = await call("billing.saveSov", { projectId: job.id, lines: keepAll.filter(l => l.itemNo === "1") });
  ok(!rm.ok, `a line on an issued app can't be removed (${rm.error})`);
  await must("projects.update", { id: job.id, contractValue: 100000 });
  const app3 = await must("billing.create", { projectId: job.id, periodTo: today });
  let landed = 0;
  for (let i = 0; i < 6; i++) {
    await must("billing.update", { id: app3.id, lines: [{ sovLineId: lineA.id, workThisPeriod: 1000, storedMaterials: 5000 }] });
    const [s, u] = await Promise.all([call("billing.submit", { id: app3.id }), call("billing.update", { id: app3.id, lines: [{ sovLineId: lineB.id, workThisPeriod: 999999, storedMaterials: 0 }] })]);
    const v = await must("billing.get", { id: app3.id }, "GET");
    if (v.app.status === "submitted") {
      if (v.problems.length) landed++;
      await must("billing.reopen", { id: app3.id });
    }
    if (!s.ok && !u.ok) landed++; // neither went through: something else is wrong
  }
  ok(landed === 0, `a save racing a submit never lands on the submitted app (${landed} of 6 bad)`);
  await must("billing.remove", { id: app3.id });

  ok(errors.length === 0, `no page errors or 5xx (${errors.slice(0, 3).join(" | ")})`);
  await browser.close();
  console.log(failures ? `${failures} FAILED` : "ALL PASSED");
  process.exit(failures ? 1 : 0);
})().catch(e => {
  console.log(`FAIL exception: ${e.message}`);
  process.exit(1);
});
