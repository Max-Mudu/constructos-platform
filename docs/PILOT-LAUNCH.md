# ConstructOS — Internal Pilot Launch Guide

This document covers two things:
1. **Operator launch execution checklist** — what you do on deploy day.
2. **Pilot user onboarding guide** — what you send/say to the 3–5 pilot users.

---

## Part 1 — Internal Pilot Launch Execution Checklist

Work through this in order on the day of the first real-user deploy. Check off each item before moving to the next section.

---

### T-minus: Before You Start

- [ ] You have Railway CLI installed and are logged in (`railway login` — confirm no error)
- [ ] You can run a read-only SQL query against the production database (see DEPLOYMENT.md, "Support procedure"); do not edit production rows by hand
- [ ] You have the pilot user names, emails, and roles written down
- [ ] You have a feedback capture spreadsheet/doc open and ready
- [ ] You have read SUPPORT.md and DEPLOYMENT.md once through this week

---

### Step 1 — Verify Infrastructure

```bash
# 1a. API health
curl https://<api host>/health
# Expected: {"status":"ok","timestamp":"..."}
# If 503: check Railway → PostgreSQL service is running

# 1b. Web app loads
# Open in browser: https://<your-web-railway-url>
# Expected: redirects to /login (not a blank screen or 500)
```

- [ ] `/health` returns 200 with `"status":"ok"`
- [ ] Web app loads and shows the login page

---

### Step 2 — Verify Environment Variables

In Railway → API service → Variables, confirm:

- [ ] `NODE_ENV` = `production`
- [ ] `JWT_SECRET` is set and ≥ 32 characters (the API refuses to start otherwise; do not paste secrets into a terminal)
- [ ] `JWT_REFRESH_SECRET` is set, ≥ 32 characters, and **different** from `JWT_SECRET`
- [ ] `CORS_ORIGIN` = exact URL of the web app (e.g. `https://your-web.up.railway.app`, no trailing slash)
- [ ] `DATABASE_URL` is present (auto-set by Railway if PostgreSQL is linked)
- [ ] `APP_URL` = the https URL of the web app
- [ ] `TRUST_PROXY` = `1`
- [ ] `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` and `SMTP_FROM` are set
- [ ] `STORAGE_DRIVER` = `s3`, and `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` are set
- [ ] `SSE_ENABLED`, `ALLOW_PUBLIC_REGISTRATION` and `CI` are not set
- [ ] Every other value matches PRODUCTION-CONFIG.md §8.2 and §8.3

In Railway → Web service → Variables, confirm:

- [ ] `NEXT_PUBLIC_API_URL` = `https://<api host>` (no trailing slash, no `/api/v1`; set before the build)

---

### Step 3 — Verify Admin Account

- [ ] The company and its first administrator were created with the operator command (DEPLOYMENT.md, "First company and administrator"); public registration stays off
- [ ] The administrator completed the setup link and can log in to the web app
- [ ] Dashboard loads (may show zeros — that is expected for a new account)
- [ ] The administrator created the pilot project and site
- [ ] Admin `defaultProjectId` and `defaultSiteId` are set — run:

  ```bash
  # GET /api/v1/auth/me with admin Bearer token
  # Response should include defaultProjectId and defaultSiteId (not null)
  ```

  If null: the administrator chooses a default project and site in the web app.

---

### Step 4 — Take a Pre-Pilot Database Backup

Follow DEPLOYMENT.md, "Backups and restore": take a custom-format `pg_dump -Fc` copy over the database's public connection string, encrypt it, and store it outside Railway.

- [ ] Railway database backups are on
- [ ] An encrypted off-platform backup exists and a restore test into a new database passed

---

### Step 5 — Run Full Smoke Test

Follow the smoke test procedure in SUPPORT.md §18. Mark each item complete.

- [ ] API health ✓
- [ ] Auth round-trip (login → /me) ✓
- [ ] GET /projects → 200 ✓
- [ ] GET /dashboard → 200 ✓
- [ ] GET /workers → 200 ✓
- [ ] GET /notifications/count → 200 ✓
- [ ] Web login → dashboard ✓
- [ ] Web: no red errors in browser console ✓
- [ ] Mobile: login → home tab ✓ (if EAS preview build is ready)

---

### Step 6 — Distribute Mobile App

If using EAS preview build:

```bash
cd packages/mobile
eas build --profile preview --platform android   # APK for Android pilot users
# or
eas build --profile preview --platform ios       # IPA for iOS pilot users (requires Apple provisioning)
```

- [ ] APK/IPA built successfully
- [ ] Distributed to pilot users via EAS internal distribution link or direct file transfer
- [ ] Each user confirmed they have installed the build (not Expo Go — the EAS build)

---

### Step 7 — Pilot User Invitations

For each pilot user:

1. **Create their account** — the company administrator adds them in the web app under **Settings → Team**, with their project and site. Each user receives a setup email and chooses their own password. Public self-registration is off in production.

2. **Choose the correct role** when creating the account:
   - Site supervisor: `site_supervisor`
   - Finance officer: `finance_officer`
   - Project manager: `project_manager`
   (Workers are site records, not sign-in accounts, in the pilot.)

3. **Confirm their `defaultProjectId` / `defaultSiteId`** are set — same check as Step 3.

- [ ] All pilot user accounts created with the right roles, and every user completed the setup email
- [ ] All pilot users have non-null `defaultProjectId` and `defaultSiteId`
- [ ] Each user can log in to web or mobile and reach the dashboard

---

### Step 8 — Confirm Pilot Communications

- [ ] Pilot users know how to report issues to you (WhatsApp / email / Slack — whichever you use)
- [ ] You have sent the pilot user onboarding guide (Part 2 of this document) to each user
- [ ] File storage redeploy test passed (DEPLOYMENT.md, "File storage")
- [ ] Offline scope communicated: supervisor attendance recording and labour entry creation work offline; everything else requires connectivity

---

### Step 9 — Confirm Operator Readiness

- [ ] SUPPORT.md is open in a tab or printed
- [ ] Railway logs are accessible (`railway logs --tail` or Railway dashboard Logs tab)
- [ ] A read-only SQL session against production is available for support queries
- [ ] Feedback capture spreadsheet is open
- [ ] You know the rollback steps (DEPLOYMENT.md, "Rollback") by heart or have them open

---

### Step 10 — Go / No-Go Decision

Review:

| Gate | Status |
|------|--------|
| `/health` returns 200 | Must be ✅ |
| Web app loads and login works | Must be ✅ |
| Admin account works on both web and mobile | Must be ✅ |
| Pre-pilot backup taken | Must be ✅ |
| All pilot user accounts created with the correct roles | Must be ✅ |
| `defaultProjectId` / `defaultSiteId` set for all users | Must be ✅ |
| Mobile build distributed | Must be ✅ for mobile pilot users; optional if web-only |
| Smoke test passed | Must be ✅ |

**If all gates pass: GO.**

If any Must-be gate fails: **NO-GO** — resolve before proceeding.

---

### Post-Launch (Day 1 Monitoring)

After handing off to users:

- Check Railway logs every 2 hours for the first day
- Respond to user reports within 1 hour (Critical/High) or by end of day (Medium/Low)
- Take a backup at the end of Day 1

---

## Part 2 — Pilot User Onboarding Guide

*This is what you send to pilot users. Adapt the wording to your relationship with them.*

---

### Welcome to ConstructOS Pilot

Thank you for participating in the ConstructOS internal pilot. This guide tells you everything you need to know to get started.

---

### How to Access

**Web app:**
Open [https://your-web.up.railway.app] in your browser (Chrome or Edge recommended). You do not need to install anything.

**Mobile app:**
Install the ConstructOS app using the link we sent you. Make sure you install the app we sent — do not use Expo Go.

---

### Logging In

1. Go to the login screen.
2. First time: open the setup email we sent you and choose your password. The link works once and expires after 60 minutes. Then sign in with your email and that password.
3. You'll land on the Dashboard — this is your operational home screen.

If you forget your password, or your setup link expired, use **Forgot password** on the sign-in page.

---

### What You Can Do

Your access level depends on your role. Here is what each role can do:

| Role | Capabilities |
|------|-------------|
| Company Admin | Everything — projects, users, budgets, reports |
| Project Manager | Projects, schedules, instructions, drawings, reports |
| Site Supervisor | Daily operations: attendance, deliveries, labour, inventory |
| Finance Officer | Invoices, budgets, financial reports |

---

### Your Workspace

When you log in, the app already knows your default project and site. You don't need to select a project or site to start working — just tap the module you need.

On the web sidebar, you'll see direct links to:
- Inventory
- Deliveries
- Schedules
- Labour
- Attendance

On mobile, the same modules load your default site automatically.

---

### Photos and Files

Photos and files you upload are kept in private storage and stay available when the app is updated. If a photo or file you could open before stops opening, tell us. We recommend keeping your own copies of important site photos until after the pilot.

---

### Working Offline (Mobile Only)

The mobile app supports offline mode for:
- Attendance recording (supervisor)
- Labour entry creation

Everything else requires an internet connection. When you reconnect, offline actions sync automatically. If they don't sync after 10 minutes, close and reopen the app. If you log out while entries are waiting, they stay on that phone and are sent when you sign in again on it. Choose "Delete them" only if you really want them removed. Do not uninstall the app or clear its data while entries are waiting: that deletes them.

---

### Reporting Issues

If something doesn't work as expected:

1. Note the exact screen you were on and what you were trying to do.
2. Note the exact error message (or take a screenshot).
3. Send it to [pilot coordinator contact] via [WhatsApp/email/Slack].

Please do not try to work around issues by submitting data twice — this can create duplicate records.

---

### What We're Testing

During this pilot, we're focused on:
- Does the core workflow (attendance, deliveries, inventory, labour) work reliably?
- Is the app fast enough for daily use?
- Is anything confusing or missing?

Your feedback on all three areas is valuable. We want to hear both problems and things that work well.

---

### Questions?

Contact [pilot coordinator name] at [contact details].

---

*ConstructOS v1.0 — Internal Pilot*
