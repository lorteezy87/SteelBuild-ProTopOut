/* Phase 5.1 end-to-end checks: the billing review fixes (credit COs, races, deletes, duplicates, payments, editor).
 * Run after e2e-phase1.cjs (needs the owner account). Needs the MySQL container for the row checks.
 * Usage: node scripts/e2e-phase5-1.cjs http://localhost:3460 pm@topout.test 'erect-the-steel-26' ./e2e-shots [mysql-container] */
const { chromium } = require("playwright");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");

const [BASE = "http://localhost:3460", EMAIL = "pm@topout.test", PASSWORD = "erect-the-steel-26", OUT = "e2e-shots", MYSQL = "topout-mysql"] = process.argv.slice(2);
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
const count = sql => Number(execFileSync("docker", ["exec", MYSQL, "mysql", "-uroot", "-proot", "topout", "-N", "-e", sql], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim());

async function signIn(ctx) {
  const page = await ctx.newPage();
  await page.goto(BASE, { waitUntil: "networkidle" });
  const status = await page.evaluate(
    async ({ email, password }) =>
      (await fetch("/api/auth/login", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) })).status,
    { email: EMAIL, password: PASSWORD },
  );
  const call = (proc, input, method = "POST") =>
    page.evaluate(
      async ({ proc, input, method }) => {
        const body = { json: input };
        const url = method === "GET" ? `/api/trpc/${proc}?input=${encodeURIComponent(JSON.stringify(body))}` : `/api/trpc/${proc}`;
        const res = await fetch(url, { method, credentials: "include", headers: { "Content-Type": "application/json" }, body: method === "GET" ? undefined : JSON.stringify(body) });
        const b = await res.json();
        return res.ok ? { ok: true, data: b.result.data.json } : { ok: false, error: b.error?.json?.message ?? JSON.stringify(b).slice(0, 300) };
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
  const { page, status, call, must } = await signIn(ctx);
  ok(status === 200, `owner signed in (${status})`);
  const today = phoenixToday();
  const lastMonth = plusDays(`${today.slice(0, 8)}01`, -1);
  const twoMonthsAgo = plusDays(`${lastMonth.slice(0, 8)}01`, -1);
  let n = 0;
  const newJob = async (extra = {}) => {
    const code = `P51-${Date.now() % 100000}-${n++}`;
    const j = await must("projects.create", { code, name: "Phase 5.1 check", state: "active", template: "blank", startDate: plusDays(today, -90), contractValue: 100000, retainagePct: 10, totalTons: 100, ...extra });
    return { ...j, code };
  };
  const coApp = await must("wf.app", { key: "co" }, "GET");
  const tr = name => coApp.transitions.find(t => t.name === name && (name !== "Submit" || coApp.states.find(s => s.id === t.fromStateId)?.name === "Identified")).id;
  const approvedCo = async (projectId, title, amount) => {
    const it = await must("wf.create", { appKey: "co", projectId, title, customFields: { reason: "e2e", amount_approved: amount } });
    await must("wf.transition", { id: it.id, transitionId: tr("Submit") });
    await must("wf.transition", { id: it.id, transitionId: tr("Approved") });
    return it;
  };
  const sovPayload = ov => ov.sov.map(({ billedToDate: _b, onIssuedApp: _o, ...l }) => l);

  // 1. A credit CO goes on the SOV, the SOV still saves, and pay apps still submit.
  const j1 = await newJob();
  await must("billing.saveSov", { projectId: j1.id, lines: [{ itemNo: "1", description: "Steel", scheduledValue: 100000, sequenceTaskId: null, coItemId: null }] });
  await approvedCo(j1.id, "Delete canopy", -5000);
  await must("billing.addApprovedCos", { projectId: j1.id });
  let ov = await must("billing.overview", { projectId: j1.id }, "GET");
  const creditLine = ov.sov.find(s => s.coItemId != null);
  ok(creditLine?.scheduledValue === -5000, `credit CO added as a -5,000 line (${creditLine?.scheduledValue})`);
  const resave = await call("billing.saveSov", { projectId: j1.id, lines: sovPayload(ov) });
  ok(resave.ok, `SOV with a credit CO line saves (${resave.error ?? "ok"})`);
  const neg = await call("billing.saveSov", { projectId: j1.id, lines: [...sovPayload(ov), { itemNo: "9", description: "Bad", scheduledValue: -1, sequenceTaskId: null, coItemId: null }] });
  ok(!neg.ok && /only a change order line can be a credit/.test(neg.error), `a negative base line is refused (${neg.error})`);
  const a1 = await must("billing.create", { projectId: j1.id, periodTo: lastMonth });
  await must("billing.update", { id: a1.id, lines: [{ sovLineId: ov.sov[0].id, workThisPeriod: 20000, storedMaterials: 0 }] });
  let sub = await call("billing.submit", { id: a1.id, submittedOn: lastMonth });
  ok(sub.ok, `pay app submits with an unbilled credit line on the SOV (${sub.error ?? "ok"})`);

  // 2. Credit app with a negative amount due can be settled.
  const a2 = await must("billing.create", { projectId: j1.id, periodTo: today });
  await must("billing.update", { id: a2.id, lines: [{ sovLineId: creditLine.id, workThisPeriod: -5000, storedMaterials: 0 }] });
  const v2 = await must("billing.submit", { id: a2.id, submittedOn: today });
  ok(v2.summary.currentPaymentDue === -4500, `credit app due is -4,500 (${v2.summary.currentPaymentDue})`);
  const settle = await call("billing.recordPayment", { id: a2.id, paidAmount: -4500, paidOn: today });
  ok(settle.ok && settle.data.app.status === "paid", `credit app settles and closes (${settle.error ?? settle.data.app.status})`);

  // 3. Correcting a paid app down: back to submitted when it was never approved.
  const pay1 = await must("billing.recordPayment", { id: a1.id, paidAmount: 18000, paidOn: today });
  ok(pay1.app.status === "paid", "app #1 paid in full");
  const fix1 = await must("billing.recordPayment", { id: a1.id, paidAmount: 0, paidOn: today });
  ok(fix1.app.status === "submitted", `payment corrected to 0 on a never-approved app goes back to submitted (${fix1.app.status})`);

  // 4. The SOV marks lines on an issued app, so the editor can lock their remove button.
  ov = await must("billing.overview", { projectId: j1.id }, "GET");
  ok(ov.sov.find(s => s.id === creditLine.id)?.onIssuedApp === true, "a credited-to-zero line is flagged as on an issued app");

  // 5. The same CO can't land on the SOV twice.
  const j2 = await newJob();
  await must("billing.saveSov", { projectId: j2.id, lines: [{ itemNo: "1", description: "Steel", scheduledValue: 100000, sequenceTaskId: null, coItemId: null }] });
  await approvedCo(j2.id, "Added canopy", 12000);
  const adds = await Promise.all([1, 2, 3, 4].map(() => call("billing.addApprovedCos", { projectId: j2.id })));
  ov = await must("billing.overview", { projectId: j2.id }, "GET");
  ok(ov.sov.filter(s => s.coItemId != null).length === 1, `four concurrent "add approved COs" add the CO once (${ov.sov.filter(s => s.coItemId != null).length} lines; ${adds.filter(a => !a.ok).map(a => a.error).join("; ") || "no errors"})`);
  const coLine = ov.sov.find(s => s.coItemId != null);
  const twice = await call("billing.saveSov", { projectId: j2.id, lines: [...sovPayload(ov), { itemNo: "CO-x", description: "Again", scheduledValue: 12000, sequenceTaskId: null, coItemId: coLine.coItemId }] });
  ok(!twice.ok && /twice/.test(twice.error), `saving the same CO twice is refused (${twice.error})`);

  // 6. Races: remove vs submit, reopen vs payment, reopen vs create.
  let lost = 0;
  let bad = 0;
  for (let i = 0; i < 10; i++) {
    const app = await must("billing.create", { projectId: j2.id, periodTo: plusDays(today, i * 31 + 1) });
    const [r, s] = await Promise.all([call("billing.remove", { id: app.id }), call("billing.submit", { id: app.id, submittedOn: today })]);
    const left = count(`select count(*) from pay_apps where id=${app.id}`);
    if (s.ok && !left) lost++;
    if (s.ok && r.ok) bad++;
  }
  ok(lost === 0 && bad === 0, `delete never removes an app another tab just submitted (${lost} lost, ${bad} both succeeded, of 10)`);
  // Leave one issued app as the latest for the next races.
  const base2 = await must("billing.create", { projectId: j2.id, periodTo: plusDays(today, 340) });
  await must("billing.submit", { id: base2.id, submittedOn: today });
  let paidDraft = 0;
  let twoDrafts = 0;
  for (let i = 0; i < 6; i++) {
    const apps = (await must("billing.overview", { projectId: j2.id }, "GET")).apps;
    const latest = apps[0];
    const [r, p] = await Promise.all([call("billing.reopen", { id: latest.id }), call("billing.recordPayment", { id: latest.id, paidAmount: 1, paidOn: today })]);
    const row = execFileSync("docker", ["exec", MYSQL, "mysql", "-uroot", "-proot", "topout", "-N", "-e", `select status, paidAmount from pay_apps where id=${latest.id}`], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim().split(/\s+/);
    if (row[0] === "draft" && Number(row[1]) > 0) paidDraft++;
    void r;
    void p;
    // Put it back to submitted with no payment for the next round.
    if (row[0] === "draft") await must("billing.submit", { id: latest.id, submittedOn: today });
    else await must("billing.recordPayment", { id: latest.id, paidAmount: 0, paidOn: today });
    const [ro, cr] = await Promise.all([call("billing.reopen", { id: latest.id }), call("billing.create", { projectId: j2.id, periodTo: plusDays(today, 400 + i * 31) })]);
    const drafts = count(`select count(*) from pay_apps where projectId=${j2.id} and status='draft'`);
    if (drafts > 1) twoDrafts++;
    // Back to one issued latest app and no draft.
    if (cr.ok) await must("billing.remove", { id: cr.data.id }).catch(() => {});
    const again = (await must("billing.overview", { projectId: j2.id }, "GET")).apps;
    for (const a of again.filter(x => x.status === "draft")) {
      if (a.id === latest.id) await must("billing.submit", { id: a.id, submittedOn: today });
      else await call("billing.remove", { id: a.id });
    }
    void ro;
  }
  ok(paidDraft === 0, `reopen racing a payment never leaves a draft with money on it (${paidDraft} of 6)`);
  ok(twoDrafts === 0, `reopen racing a new app never leaves two drafts (${twoDrafts} of 6)`);

  // 7. Many writes at once on one pay app finish promptly (no pool stall under the lock).
  const j3 = await newJob();
  await must("billing.saveSov", { projectId: j3.id, lines: [{ itemNo: "1", description: "Steel", scheduledValue: 100000, sequenceTaskId: null, coItemId: null }] });
  const sov3 = (await must("billing.overview", { projectId: j3.id }, "GET")).sov;
  const a3 = await must("billing.create", { projectId: j3.id, periodTo: lastMonth });
  const t0 = Date.now();
  const many = await Promise.all(Array.from({ length: 24 }, () => call("billing.fill", { id: a3.id })));
  const secs = (Date.now() - t0) / 1000;
  ok(many.every(m => m.ok) && secs < 10, `24 concurrent fills on one pay app all finish (${many.filter(m => m.ok).length}/24 in ${secs.toFixed(1)} s)`);

  // 8. A draft's period can't be moved before the previous app's.
  await must("billing.update", { id: a3.id, lines: [{ sovLineId: sov3[0].id, workThisPeriod: 1000, storedMaterials: 0 }] });
  await must("billing.submit", { id: a3.id, submittedOn: lastMonth });
  const a4 = await must("billing.create", { projectId: j3.id, periodTo: today });
  const back = await call("billing.update", { id: a4.id, periodTo: twoMonthsAgo });
  ok(!back.ok && /must end after/.test(back.error), `period moved before the previous app is refused (${back.error})`);

  // 9. Deleting a sequence unlinks it from the SOV, so the SOV still saves.
  const seq = await must("tasks.create", { projectId: j3.id, name: "Seq Z", kind: "sequence", durationDays: 5, startDate: today, plannedTons: 10 });
  ov = await must("billing.overview", { projectId: j3.id }, "GET");
  await must("billing.saveSov", { projectId: j3.id, lines: sovPayload(ov).map(l => ({ ...l, sequenceTaskId: seq.id })) });
  await must("tasks.delete", { id: seq.id });
  ov = await must("billing.overview", { projectId: j3.id }, "GET");
  ok(ov.sov[0].sequenceTaskId == null, `deleted sequence is unlinked from the SOV line (${ov.sov[0].sequenceTaskId})`);
  const afterDel = await call("billing.saveSov", { projectId: j3.id, lines: sovPayload(ov).map(l => ({ ...l, description: "Steel erection" })) });
  ok(afterDel.ok, `SOV saves after its sequence was deleted (${afterDel.error ?? "ok"})`);

  // 10. A job billed out with retainage released gets no pay app reminder.
  const dom = Number(today.slice(8, 10));
  const j4 = await newJob({ contractValue: 1000, retainagePct: 0, billingDay: Math.min(28, dom + 2) });
  await must("billing.saveSov", { projectId: j4.id, lines: [{ itemNo: "1", description: "Steel", scheduledValue: 1000, sequenceTaskId: null, coItemId: null }] });
  const s4 = (await must("billing.overview", { projectId: j4.id }, "GET")).sov;
  const a5 = await must("billing.create", { projectId: j4.id, periodTo: twoMonthsAgo });
  await must("billing.update", { id: a5.id, lines: [{ sovLineId: s4[0].id, workThisPeriod: 1000, storedMaterials: 0 }] });
  await must("billing.submit", { id: a5.id, submittedOn: plusDays(today, -45) });
  const td = await must("today.summary", undefined, "GET");
  ok(!td.payAppsDue.some(r => r.projectId === j4.id), "fully billed job isn't reminded for a pay app");
  ok(td.paymentsOverdue.every(r => !/\d,\d{3}\.\d\d|\d\.\d\d/.test(r.label)), "Today's overdue rows carry no dollar amounts");

  // 11. Deleting a job removes its billing rows.
  const jd = await newJob();
  await must("billing.saveSov", { projectId: jd.id, lines: [{ itemNo: "1", description: "Steel", scheduledValue: 100000, sequenceTaskId: null, coItemId: null }] });
  const sd = (await must("billing.overview", { projectId: jd.id }, "GET")).sov;
  const ad = await must("billing.create", { projectId: jd.id, periodTo: lastMonth });
  await must("billing.update", { id: ad.id, lines: [{ sovLineId: sd[0].id, workThisPeriod: 500, storedMaterials: 0 }] });
  await must("projects.delete", { id: jd.id, confirm: jd.code });
  const orphans = count(`select (select count(*) from sov_lines where projectId=${jd.id}) + (select count(*) from pay_apps where projectId=${jd.id}) + (select count(*) from pay_app_lines where payAppId=${ad.id})`);
  ok(orphans === 0, `job delete removes its SOV, pay apps and pay app lines (${orphans} left)`);

  // 12. Editor: live retainage matches the server to the cent; unsaved edits aren't dropped silently.
  const j5 = await newJob();
  await must("billing.saveSov", { projectId: j5.id, lines: [
    { itemNo: "1", description: "Steel A", scheduledValue: 50000, sequenceTaskId: null, coItemId: null },
    { itemNo: "2", description: "Steel B", scheduledValue: 50000, sequenceTaskId: null, coItemId: null },
  ] });
  const a6 = await must("billing.create", { projectId: j5.id, periodTo: lastMonth });
  await page.goto(`${BASE}/jobs/${j5.id}/billing?payapp=${a6.id}`, { waitUntil: "networkidle" });
  const inputs = page.locator("table.tp-table tbody tr input");
  await inputs.nth(0).fill("10.05");
  await inputs.nth(2).fill("10.05");
  await page.waitForTimeout(300);
  const line5 = await page.locator("text=5 · Retainage").locator("xpath=..").innerText();
  ok(/2\.02/.test(line5), `draft line 5 shows 2.02 like the saved app (${line5.replace(/\s+/g, " ")})`);
  let asked = 0;
  page.once("dialog", d => {
    asked++;
    void d.dismiss();
  });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  ok(asked === 1 && (await page.locator("text=5 · Retainage").count()) === 1, `closing with unsaved entries asks first and stays open when cancelled (asked ${asked})`);
  await page.screenshot({ path: `${OUT}/p51-editor.png` });
  await page.getByRole("button", { name: "Save" }).click();
  await page.waitForTimeout(800);
  const saved = await must("billing.get", { id: a6.id }, "GET");
  ok(saved.summary.retainage === 2.02, `saved app retainage 2.02 (${saved.summary.retainage})`);

  await approvedCo(j5.id, "Extra", 1000);
  await page.goto(`${BASE}/jobs/${j5.id}/billing`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.locator("[role=dialog] table input").first().waitFor();
  ok((await page.locator("[role=dialog] table tbody tr").count()) === 2, "SOV editor opens with the saved lines");
  await page.locator("[role=dialog] table input").first().fill("1A");
  const addBtn = page.getByRole("button", { name: /Add 1 approved CO/ });
  ok(await addBtn.isDisabled(), "Add approved COs waits for unsaved SOV edits to be saved");
  await page.screenshot({ path: `${OUT}/p51-sov.png` });

  await browser.close();
  console.log(failures ? `${failures} FAILED` : "ALL PASSED");
  process.exit(failures ? 1 : 0);
})().catch(e => {
  console.error(e);
  process.exit(1);
});
