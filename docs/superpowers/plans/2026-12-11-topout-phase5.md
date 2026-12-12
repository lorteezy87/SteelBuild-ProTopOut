# TopOut Phase 5 Implementation Plan — Billing & cost forecast

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** The PM bills each job from a schedule of values, issues numbered monthly pay applications with retainage (G702/G703 layout), tracks what the GC has paid, and sees where the job will land: over/under billing, man-hours per ton against the estimate, and cost at completion from actual cost per ton.

**Architecture:** Pure rules in `shared/billing.ts` (pay-app math, guards, progress fill, receivables, forecast, Today reminders), unit-tested under `TZ=UTC`. Three tables (`sov_lines`, `pay_apps`, `pay_app_lines`) plus three job columns (migration `0013_billing`). A `billing` tRPC router behind the existing `project.financials` module. A new **Billing** job tab (financial-only), a print page for the pay application, and new figures on Financials and Today.

**Tech Stack:** unchanged (Vite 7, React 19, TS, Express + tRPC 11, Drizzle/MySQL 8, Tailwind 4, Vitest, Playwright). No new dependencies.

**Spec:** `docs/superpowers/specs/2026-11-20-topout-design.md` §11 ("features beyond the original: builder's judgment"). The spec has no Phase 5; the owner gave no preference when offered four options, so this phase is the builder's call.

## Global Constraints

- Stack, `tsc` clean, all tests green, production build, browser click-through, PR to `main` (spec §9).
- Unknown stays unknown: no planned tons → no progress suggestion (not 0 %); no erected tons → no productivity forecast (not $0/ton); no estimate → "no estimate", not 0 MH/t.
- Money rounds to cents at each stored or printed figure (`round2`).
- No real company names or the owner's details in seed data, PDFs or defaults. The pay-app PDF takes the contractor name from Settings → Company (already used by T&M tickets); the "AIA" trademark is not printed — the form is titled "Application and Certificate for Payment" / "Continuation Sheet".
- Billing is financial data: every procedure checks `project.financials` (same as Financials).

## Rulings (builder's calls the owner may override)

1. **One draft at a time, numbered in order.** A new pay app can be started only when every earlier one is submitted. Only the latest app can be reopened (submitted → draft), and only before it's marked paid. Cost if wrong: can't prepare next month while last month is still being edited.
2. **Retainage is a rate on each app** (copied from the job's retainage % when the app is created, editable while draft). Retainage held = completed-and-stored to date × that app's rate, so lowering the rate (e.g. reduction at 50 %) or setting 0 % on the final app releases it. Cost if wrong: a contract with separate retainage on stored materials needs two rates.
3. **Submit is blocked when the pay app would go out wrong:** a line billed past 100 %, a line below 0, or base schedule-of-values lines that don't add up to the original contract. Overbilling a line is never silently allowed.
4. **Fill from progress suggests, never overwrites a line the PM typed.** It fills only sequence-linked lines whose this-period is empty/0: this period = scheduled value × sequence % (at the job's progress stage) − billed before. Progress below what's already billed is flagged, and the line is left at 0, not made negative.
5. **Approved COs join the SOV by choice** ("Add approved COs" adds one line per approved CO not yet on it). Line 2 of the G702 (net change by COs) is the sum of CO lines on the SOV.
6. **"Billed to date" on Financials becomes pay-app based** once a job has a submitted pay app (gross completed & stored on the latest submitted app). Jobs without pay apps keep the existing invoiced-T&M figure. Over/under billing = billed to date − earned revenue.
7. **Productivity forecast** = actual cost + remaining tons × actual cost per erected ton, where erected tons are summed from sequences at the job's progress stage. Shown beside the budget-based EAC, not replacing it.
8. **Today reminders:** a job with a billing day (1–28) and an SOV shows "Pay app due" from 5 days before that day until a pay app for that month is submitted. A submitted pay app unpaid after the job's payment terms (default 30 days from submission) shows as "Payment overdue".

## Review Focus

1. A pay app reopened after the next one exists, or edited after submit → refused server-side (Task 3 tests).
2. Lowering a line's scheduled value below what's billed, or deleting a billed SOV line → refused (Task 3).
3. Previous certificates must come from the latest submitted app before this one, not from drafts or later apps (Task 1 `payAppSummary` test with a draft and a reopened app).
4. Fill from progress on a sequence with no planned tons → left alone and reported "no planned tons", not filled with 0 (Task 1).
5. Pay app due on Feb 29/30/31 → billing day limited to 1–28; a December app submitted with periodTo in December clears December only (Task 1 date tests, `TZ=UTC`).

---

### Task 1: Billing rules (`shared/billing.ts`)

**Files:** Create `shared/billing.ts`; Test `server/billing.test.ts`.

**Produces:**
- `PAY_APP_STATUSES = { draft, submitted, approved, paid }`, `payAppLabel(n) → "Pay App #3"`.
- `type SovLine = { id: number; itemNo: string; description: string; scheduledValue: number; sequenceTaskId: number | null; coItemId: number | null }`.
- `type AppLineIn = { sovLineId: number; workThisPeriod: number; storedMaterials: number }`; `type PriorApp = { id: number; number: number; status: string; lines: AppLineIn[]; retainagePct: number }`.
- `continuationSheet(sov, thisApp: { number, lines, retainagePct }, priorApps: PriorApp[]) → { rows: [{ sovLineId, itemNo, description, scheduledValue, fromPrevious, thisPeriod, storedMaterials, completedAndStored, pct (null when value 0), balance, retainage }], totals }` — previous = Σ workThisPeriod of earlier non-draft apps (number < this).
- `payAppSummary({ contractValue, sov, sheet, retainagePct, previousCertificates }) → { originalContract, netChangeByCo, contractSumToDate, completedAndStored, retainage, earnedLessRetainage, previousCertificates, currentPaymentDue, balanceToFinish }`; `previousCertificatesFor(apps, number)` = earnedLessRetainage of the latest non-draft app with a lower number (0 when none).
- `payAppProblems(sov, sheet, contractValue) → string[]` (over 100 %, below 0, base SOV ≠ contract).
- `fillFromProgress(rows, sequences: Map<id, { name, percent: number | null }>) → { lines: AppLineIn[], notes: string[] }`.
- `receivables(apps: { number, status, submittedOn, currentPaymentDue, paidAmount }[], today, termsDays) → { billed, paid, outstanding, overdue: [{ number, dueOn, outstanding }] }`.
- `productivityForecast({ actualCost, laborHours, erectedTons, totalTons, estimatedManHours }) → { estMhPerTon | null, actualMhPerTon | null, costPerTon | null, eacByProductivity | null }`.
- `payAppDue({ today, billingDay, hasSov, submittedPeriods: string[] }) → { dueOn: string } | null`.

- [ ] Tests: G703 columns for two apps; previous certificates skip drafts; problems list; fill from progress (filled, no planned tons, progress below billed, typed line untouched); receivables overdue at terms+1 day and not at terms; forecast nulls when no erected tons / no estimate; pay app due window and month boundary. Run `pnpm vitest run server/billing.test.ts` → FAIL (module missing).
- [ ] Implement → PASS. Commit `feat: billing rules`.

### Task 2: Schema and migration `0013_billing`

**Files:** `drizzle/schema.ts`, generated `drizzle/0013_billing.sql`.
- projects: `estimatedManHours double` (null), `billingDay int` (null), `paymentTermsDays int not null default 30`.
- `sov_lines(id, projectId, sortOrder, itemNo varchar(16), description varchar(300), scheduledValue double, sequenceTaskId int null, coItemId int null, createdAt, updatedAt)`, index projectId.
- `pay_apps(id, projectId, number, periodTo day, status varchar(12) default draft, retainagePct double, submittedOn day null, approvedOn day null, paidAmount double default 0, paidOn day null, notes text, createdAt, updatedAt)`, unique (projectId, number).
- `pay_app_lines(id, payAppId, sovLineId, workThisPeriod double default 0, storedMaterials double default 0)`, unique (payAppId, sovLineId).
- [ ] Generate with `DATABASE_URL=mysql://x@localhost/x pnpm drizzle-kit generate --name billing`; apply to a fresh MySQL with migrations 0000–0013 (also proves 0012 from PR #5). Commit.

### Task 3: `billing` router

**Files:** Create `server/routers/billing.ts`, register in `server/routers.ts`; project fields in `server/routers/projects.ts`; Test `server/billingRouter.test.ts` (guards via exported pure helpers + the e2e in Task 6).
- `sov.list / save (upsert lines) / remove / addApprovedCos`; refuse value below billed-to-date and removing a billed line.
- `payApps.list / get (sheet + summary + problems) / create / saveLines / fill / submit / approve / recordPayment / reopen / removeDraft`.
- [ ] Guard helpers tested first (`assertCanCreate`, `assertCanReopen`, `assertLineChange`), then router. Commit.

### Task 4: Financials and Today

**Files:** `server/routers/financials.ts`, `server/routers/today.ts`, `shared/today.ts`, `server/today.test.ts`.
- Financials adds `billing: { billedToDate, retainageHeld, paid, outstanding, overUnder, source: "pay_apps" | "invoiced" }` and `forecast` from `productivityForecast`.
- Today adds `payAppsDue` and `paymentsOverdue` panels.
- [ ] Today test for the two panels first. Commit.

### Task 5: Screens

**Files:** `shared/jobTabs.ts` (+ `billing` tab, `fin: true`, after Financials), `client/src/pages/job/Billing.tsx`, `client/src/features/billing/*` (SOV editor, pay-app drawer with continuation grid), `client/src/pages/print/PayApp.tsx` + route, Financials page additions, Today panels, `JobFormDrawer` fields (estimated man-hours, billing day, payment terms).
- [ ] `pnpm check` clean; click-through in the browser. Commit.

### Task 6: End-to-end and docs

**Files:** `scripts/e2e-phase5.cjs`, README Phase 5 section, DEPLOY.md migration note.
- [ ] Fresh DB, run all earlier e2e scripts + phase 5 (SOV, two pay apps, fill, overbill refused, submit, reopen guard, payment, print page, Financials, Today). Commit, push, draft PR.
