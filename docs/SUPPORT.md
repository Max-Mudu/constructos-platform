# ConstructOS — Pilot Support & Incident Runbook

> This document is for the operator (you) during the pilot. It covers triage steps,
> failure scenarios, recovery procedures, and support scripts for every area
> identified in the pilot readiness audit.

---

## Quick Reference

| What | Where |
|------|-------|
| Hosting | One server running `deploy/compose.yml`: the API, the web app and the Caddy proxy. A managed PostgreSQL database, a private Cloudflare R2 bucket, and encrypted backups in separate storage (VPS-DEPLOYMENT.md, "What runs where"; §13) |
| Addresses | Web app `https://app.constructos.co.ke`, which also sends `/api/v1`, `/uploads` and `/health` straight to the API. API for the phone apps `https://api.constructos.co.ke`; its host, `api.constructos.co.ke`, is the `<api-url>` below. Public website `https://constructos.co.ke` |
| API logs | `docker logs --since 1h constructos-api`, on the server as `deploy` (§3) |
| Web logs | Container `constructos-web`; the deploy docs give no command for its log (§3) |
| Proxy logs | `docker logs --since 1h constructos-caddy` (§3) |
| Live log tail | None in the deploy docs: run a `docker logs --since` command again (§3) |
| Releases and containers | `./deploy/deploy.sh status` (§3) |
| Database access | Read-only SQL session (see "Data access rule" below). The deploy docs do not say which connection or role to use for it: ask the developer |
| API health | `curl https://<api-url>/health` |
| Activity log | GET `/api/v1/activity` (company_admin token) |
| Audit log table | `audit_logs`, in a read-only session |

### Data access rule

Never edit, insert or delete production rows by hand, in Prisma Studio or in SQL. Look things up in a read-only session:

```sql
BEGIN TRANSACTION READ ONLY;
-- SELECT ... ;
ROLLBACK;
```

Correct data in the app, with an account whose role allows it, so that the rules and the audit log apply. If the app cannot make the correction, record the case and ask the developer for a reviewed migration or code change. Take a backup first (BACKUP-RESTORE.md §5, step 8, shows how to run one by hand).

---

## 1. Pilot User Issue Triage

When a user reports a problem, run through this checklist in order:

1. **Get specifics** — exact page/screen, exact action, exact error message shown, time of incident, which account (email), which project/site they were working in.
2. **Check the API log** (§3) — choose a `--since` window that covers the reported time; the containers run in UTC. Look for lines with `error`, `Error`, `500`, `Unhandled`.
3. **Check activity log** — `GET /api/v1/activity` shows recent mutations per company. Cross-reference with the reported time.
4. **Check audit log** — query `audit_logs` read-only, filtered by `userId` or timestamp.
5. **Reproduce** — use the same role and the same project/site context.
6. **Fix or workaround** — correct the data in the app, or deploy a reviewed fix.

---

## 2. Common Failure Scenarios

### 2a. "I can't log in" (web or mobile)

**Likely causes and steps:**

| Symptom | Cause | Fix |
|---------|-------|-----|
| "Invalid email or password" | Wrong email/password | Confirm the email in Settings → Team. The user resets their own password (see §6). |
| "Invalid email or password" but both are right | User account `isActive = false` | A company admin reactivates them in Settings → Team |
| Login form submits but nothing happens | API unreachable from browser | Check `/health` on the web app's host (the browser reaches the API there, through Caddy), then the proxy log (§3) |
| Mobile "Network Error" on login | Wrong `EXPO_PUBLIC_API_URL` in build | Rebuild EAS with correct env var |
| Token refresh loop on web (redirected to login repeatedly) | Expired refresh token or token revoked | User should log out fully and log back in |

### 2b. "Dashboard shows no data / zeros"

1. Confirm the user's `defaultProjectId` and `defaultSiteId` are set — `GET /api/v1/auth/me` returns them.
2. If both are null: create the project and site in the web app if they are missing, then the user picks them in Settings → Default workspace.
3. If project/site exist but stats are zero: the data truly is empty — this is expected for a new account.
4. If the dashboard returns a 500: check the API log (§3) immediately and look for a Prisma query error.

### 2c. "I submitted something and it disappeared"

1. The record may exist but be in a draft or inactive state. Check the list filters in the app, then the relevant table read-only.
2. If on mobile and offline at the time: ask the user to open Labour or Attendance, where entries still waiting or not synced are shown (see §4, "Offline actions didn't sync").
3. If a delivery/drawing/instruction upload was involved: see §15.

### 2d. "App is completely down"

1. `curl https://<api-url>/health`
   - Returns 200 → API is up, problem is elsewhere (web app, proxy, mobile config).
   - Returns 503 → Database unreachable. Check the managed PostgreSQL database in its provider's console, and the API log (§3).
   - Any other answer, connection refused or DNS error → the API container, the proxy or the server is down. On the server, `./deploy/deploy.sh status` shows the containers; read the API and proxy logs (§3). For a DNS error, check the records (VPS-DEPLOYMENT.md, "Domain").
2. Web shows blank / 500: check the `constructos-web` container in `./deploy/deploy.sh status`. Its `NEXT_PUBLIC_API_URL` is built in from `APP_DOMAIN` in `/etc/constructos/stack.env` (`deploy/compose.yml`); `packages/web/.env.production` is not used on the server (VPS-DEPLOYMENT.md, "Domain").
3. Mobile shows error on launch: if a new EAS build was pushed, check `EXPO_PUBLIC_API_URL` in that build's env.
4. A short outage around 00:30 UTC (03:30 in Nairobi) can be the server restarting after security updates; the containers start again by themselves (VPS-DEPLOYMENT.md, "Server set-up (once)").

---

## 3. Log Investigation

### Viewing logs

On the server, run `docker` and `./deploy/deploy.sh` as `deploy`; `deploy.sh` runs from `/opt/constructos/repo` (VPS-DEPLOYMENT.md, "Routine operation" and "Deploying").

| Log | Command or place |
|-----|------------------|
| API | `docker logs --since 1h constructos-api` |
| Proxy (Caddy; addresses without query strings or headers) | `docker logs --since 1h constructos-caddy` |
| Web app | Container `constructos-web` (`deploy/compose.yml`). The deploy docs give no command for its log. |
| Deploys and rollbacks | `./deploy/deploy.sh status`: the releases, the last events and the containers |
| Deploys started from GitHub | `/opt/constructos/github-deploy.log` on the server; the workflow run shows only whether it succeeded |
| Backups | `journalctl -u 'constructos-backup-*'` (BACKUP-RESTORE.md §6) |

The containers run in UTC, and their logs are rotated (`deploy/compose.yml`), so read them soon after a report. The deploy docs give no command that follows a log live: run a `docker logs --since` command again.

### Key log patterns

| Log line | Meaning | Action |
|----------|---------|--------|
| `API server running on port XXXX` | Clean startup | None |
| `check-schema: all N migrations are present in the API's database` | Deploy output: the database has every migration of the release (the API never migrates when it starts) | None |
| `Missing required environment variable: X` | Env var not set | Add it to `/etc/constructos/api.env` as root, then deploy the current commit again (VPS-DEPLOYMENT.md, "Settings files (once)") |
| `must be at least 32 characters` | JWT secret too short | Regenerate (VPS-DEPLOYMENT.md, "Settings files (once)"), then deploy the current commit again |
| `[WARN] CORS_ORIGIN contains "localhost"` | CORS misconfigured | Set `CORS_ORIGIN` to production web URL |
| `Unhandled server error` | Unexpected runtime exception | Read the full stack trace below it |
| `P2002` (Prisma) | Unique constraint violation | Duplicate record attempted |
| `P2025` (Prisma) | Record not found | Client sent an ID that doesn't exist |
| `P2003` (Prisma) | Foreign key constraint | Tried to delete a parent record with children |

The API reads `/etc/constructos/api.env` only when its container is created, so a `docker restart` keeps the old settings: after a change, deploy the current commit again (AI-ACTIVATION.md §4).

### Correlating a web error to logs

When a user reports a web error, the `error.tsx` boundary shows a **digest** code (e.g. `123456789`). Search the web app's log (container `constructos-web`, see "Viewing logs") for that digest to find the server-side error.

---

## 4. Mobile Support Steps

### "Network Error" on every request

1. Confirm `EXPO_PUBLIC_API_URL` in the EAS build points to the API host (`api.constructos.co.ke`), not localhost.
2. On a physical device: `http://10.0.2.2:3001` is Android emulator only — it will not work on real hardware.
3. The correct production value is `https://api.constructos.co.ke/api/v1` (`packages/mobile/eas.json`, production profile). A preview build takes it from the EAS `preview` environment instead (VPS-DEPLOYMENT.md, "Domain").
4. If the env var was wrong: rebuild the EAS binary with the corrected value. Distributing a new build is required — env vars are baked at build time.

### "Push notifications not appearing"

Push notifications are off in the store builds: the app registers for push only when its build sets `EXPO_PUBLIC_PUSH_ENABLED=true`, and no profile in `packages/mobile/eas.json` sets it (packages/mobile/docs/DEPLOYMENT.md, "Environment Variables"). Notifications inside the app still work. That is expected. The steps below apply only to a build with push on.

1. Confirm the user granted notification permission. On iOS, permission can only be requested once — if denied, they must re-enable in iOS Settings → Notifications → [App name].
2. On Android, notifications are enabled by default (Android 12 and below). Android 13+ requires explicit permission.
3. Confirm the app is using an EAS build (not Expo Go) — push tokens do not work in Expo Go.
4. Expo push token is registered on login. If the user logged in before the EAS build with the correct `projectId`, re-login to re-register the token.

### "Offline actions didn't sync"

In the pilot, two actions work offline: **recording attendance (supervisor)** and **creating a labour entry**. Worker self check-in is not part of the pilot. All other actions require connectivity at the time of submission.

Offline sync happens automatically when connectivity resumes. If it did not:
1. Ask the user to open the Labour or Attendance screen and tap **Sync now**, or to close and reopen the app. That screen shows how many entries are waiting and lists each one that failed. **Sync now** appears only while entries are waiting; an entry marked "Not synced" is not sent again by Sync now: it shows the reason, with **Retry** and **Dismiss**. Dismiss asks for confirmation, then removes the entry for good.
2. If still stuck: logging out does **not** delete unsynced entries. **Log Out** keeps them on that phone, and they are sent only when the same user signs in again on the same phone. Only **Delete them**, confirmed a second time, removes them. If they cannot be deleted (for example the phone is out of storage), the app says "Not deleted": the entries stay on the phone and the user stays signed in. Ask the user not to uninstall the app or clear its data: that deletes everything waiting. If it is still stuck after signing in again, write the entries down (worker, date, times or hours) and ask the developer.
   - To clean a shared phone, logging out is not enough: entries of other accounts stay on the phone and are only counted on screen. Ask each user of the phone to sign in and sync, then uninstall the app. If the screen says entries were saved by a previous version of the app, or that some entries could not be read, do not uninstall: the app keeps those entries and never sends them or gives them to another user, and uninstalling would delete them. Report the phone to the developer instead.
3. If the same record was submitted twice (once offline, once online), the API answers 409 and only one record is stored. The app marks the entry as synced if the stored record is the same user's with the same details. Otherwise it shows "Not synced" with the reason: compare it with the list, then dismiss it or correct the stored record.

---

## 5. Web Support Steps

### Browser console errors

1. Open DevTools → Console tab.
2. A red `Failed to fetch` or `net::ERR_*` error means the web app cannot reach the API. Check `/health` on the web app's host and the proxy log (§3).
3. A `CORS` error is not expected here: the web app calls the API on its own host, so the browser makes no cross-origin API request (VPS-DEPLOYMENT.md, "What runs where"), and `deploy.sh` accepts no `CORS_ORIGIN` other than `https://<APP_DOMAIN>`. Note the page and the request that failed, and ask the developer.
4. A `401 Unauthorized` means the user's session expired. They should log out and log in again.
5. A `403 Forbidden` means the user's role does not have access to that resource — not a bug.

### SSE (real-time updates) not working

Live updates are off in production for the pilot (`SSE_ENABLED` unset), so the sidebar shows "disconnected" and pages show new data when they are opened or refreshed. That is expected. The steps below apply only where live updates are on.

The web app connects to `GET /api/v1/events` for real-time updates. If a user says dashboard/notifications aren't updating live:
1. Check the API log (§3) for SSE connection errors.
2. The SSE client retries up to 10 times after failure, then stops. A page refresh re-initiates the connection.
3. Caddy does not buffer streamed responses (VPS-DEPLOYMENT.md, "What runs where"). A deploy, a rollback or an API restart closes every open stream, and `deploy/Caddyfile` notes that an HTTP/1.1 stream is reconnected when the proxy's 10-minute `read_body` timeout runs out.

---

## 6. Auth / Session Issue Recovery

### User forgot password

The user opens **Forgot password** on the sign-in page (web or mobile) and follows the emailed link, which expires after 60 minutes. If no email arrives, check SMTP (PRODUCTION-CONFIG.md §4). Never set a password for a user.

A user who never finished setup can be sent a new setup link by a company admin in **Settings → Team**.

### User account inactive

A company admin reactivates the account in **Settings → Team**.

### Account temporarily locked

After 10 wrong passwords in a row the account is locked for 15 minutes. It unlocks by itself; the user can then sign in or use "Forgot password".

### "Token expired" error in mobile app

Access tokens expire after 15 minutes. The mobile app should refresh automatically using the stored refresh token (7-day lifetime). If the user is seeing this error:
1. Ask them to log out with **Log Out**, not **Delete them**, and log back in as the same user (offline entries that are waiting stay on the phone and are sent afterwards, see §4) — this issues a fresh token pair.
2. If the refresh token is also expired (user has not opened the app in 7+ days): same fix — full re-login.

### Revoke all sessions for a user (security incident)

A company admin deactivates the user in **Settings → Team**. This ends every session of that user and removes their registered devices.

- Reactivate the account only when the user is ready, with you, to reset their password at once. "Forgot password" does not work while the account is inactive.
- If their mailbox may be compromised, do not reactivate the account. Follow "Recovering company_admin access" step 2 (§8) for any role: a new account with an address they control, and the old one stays deactivated.
- If only the password may be known to someone else and the mailbox is safe, the user can reset it with "Forgot password" without a deactivation. Completing the reset also ends every session.

---

## 7. Default Workspace Issues

A company created with the operator command starts without a project or site. If a user reports that their workspace context is missing:

1. Check that the project and site exist in the web app. If not, a company admin creates them (Projects → New Project → New Site).
2. Check that the user has access to that project (project members).
3. The user picks them in **Settings → Default workspace**.

---

## 8. Admin Account Recovery

### Recovering company_admin access

Keep **two** active company admins so that one can help the other.

1. The admin uses "Forgot password" on the sign-in page.
2. If they cannot receive email, another company admin adds a **new** account for them in **Settings → Team**, with the same role and an address they control, and then deactivates the old account. An account's email address cannot be changed there.
3. If no company admin can sign in and the mailbox is gone, verify the person's identity and ask the developer for a reviewed change. Do not change roles in the database.

### Creating an additional admin

An existing company admin adds a new account with the Company Admin role in **Settings → Team**.

---

## 9. Delivery / Inventory Support Issues

### Delivery record exists but photo is missing

Uploaded files are kept in the private bucket and survive a redeploy. A missing file is a fault: see §15.

### Inventory quantity looks wrong

Inventory quantities are computed from `inventory_transactions`. To investigate:
1. Query `inventory_transactions` read-only, filtered by `itemId`.
2. Check `txType` (delivery_in, usage_out, adjustment_in, adjustment_out, transfer_in, transfer_out) and `quantity` for each transaction.
3. Sum them manually: `delivery_in + adjustment_in + transfer_in - usage_out - adjustment_out - transfer_out` = current stock.
4. If the computed total does not match the displayed total, there is a bug — record the itemId and the computed vs displayed values and report.

---

## 10. Attendance / Labour Support Issues

### Attendance record submitted twice

If a supervisor or worker accidentally submits attendance twice for the same person, site and day, the API refuses the second one with a 409 conflict ("Attendance record already exists for this worker on this date", code `ATTENDANCE_EXISTS`), also when both arrive at the same moment. Only one record is stored. Verify on the Attendance page for that date. A second labour entry for the same worker, site and day is refused the same way (code `LABOUR_ENTRY_EXISTS`).

To correct a wrong attendance record (e.g. wrong status):
1. Open the Attendance page for the site and date, with an account that may correct records.
2. Edit the record and choose the correct status.

### Labour entry shows wrong rate

Labour entries store the `dailyRate` at the time of submission. If a worker's base rate changed after submission, existing entries are not retroactively updated — this is by design.

To correct: a user whose role allows it edits the entry on the Labour page. If the app refuses the change, do not work around it: record the entry and ask the developer.

---

## 11. Report Generation Issues

Reports are generated synchronously on the API. Large date ranges or many records may cause slow responses (up to 15 seconds before timeout).

If a report fails:
1. Check the API log (§3) for an error during the report request.
2. Try a shorter date range.
3. If the API returns a 500: look for a Prisma aggregation error in logs — it likely means a query hit a data edge case. Record the exact report parameters (type, date range, project/site) and report.

---

## 12. Migration / Deploy Failure Procedure

Every deploy runs `deploy/deploy.sh` on the server, from the server's shell or through the manual GitHub workflow "Deploy production (manual)", which runs the same script with the same checks (VPS-DEPLOYMENT.md, "Deploying from GitHub (optional, later)"). When migrations are pending, `deploy.sh` applies them (`prisma migrate deploy` with `MIGRATION_DATABASE_URL`) after the backup gate and before the new release starts; the API never migrates when it starts (VPS-DEPLOYMENT.md, "Deploying"). If a migration fails, the deploy is halted and the previous release keeps running.

### Steps when a deploy fails due to migration

1. The deploy output ends with a `STOPPED:` line saying that a migration failed and that the previous release is still running. A deploy started from GitHub shows only that the run failed: its output is in `/opt/constructos/github-deploy.log` on the server.
2. The migration error is printed after the `Applying migrations to` line. Keep the output; do not edit the database by hand and do not deploy again (VPS-DEPLOYMENT.md, "When a migration fails").
3. Common causes:
   - **SQL syntax error in migration file** — fix it with a corrected migration through a pull request (step 4 if the migration is recorded as failed).
   - **Constraint violation** — existing data violates the new constraint. Inspect the data read-only, then add a reviewed data migration that runs before the constraint.
   - **Column already exists / does not exist** — migration was already partially applied. Run `./deploy/deploy.sh preflight --commit <full commit id on main>`, which changes nothing that is running and prints the state of the migrations, and read the migration's row in `_prisma_migrations` (read-only).
4. If the migration must be skipped: never edit `_prisma_migrations`. Resolving it (`prisma migrate resolve`) or restoring the backup is the owner's decision, with the backup at hand (VPS-DEPLOYMENT.md, "When a migration fails"). The deploy tools have no step that runs `prisma migrate resolve`, and the docs do not say how to run it on this server.
5. A failed migration stops the deploy before the new release starts, so the previous release keeps running. If the new release starts but fails its health check, `deploy.sh` starts the previous release again by itself; migrations that were applied stay applied (VPS-DEPLOYMENT.md, "Deploying").

---

## 13. Database Backup / Restore

The database and the stored files are backed up every 6 hours, encrypted, to separate backup storage (BACKUP-RESTORE.md §1). To restore, follow BACKUP-RESTORE.md §7, "Restore", and for a real recovery its "Real recovery" steps. Always restore into a **new** database first; never restore over the live one. If a database is restored from the provider's own backups instead, set `cos_app`'s password again afterwards (VPS-DEPLOYMENT.md, "Database roles").

### Recommended pilot cadence

Follow the schedule and the restore tests in BACKUP-RESTORE.md §1 and §9, and take a manual backup right before every deploy that adds a migration (BACKUP-RESTORE.md §5, step 8, shows how to run one by hand): `deploy.sh` asks where that backup is before it migrates (VPS-DEPLOYMENT.md, "Deploying").

---

## 14. Rollback Procedure

See also: VPS-DEPLOYMENT.md, "Rollback"

### Code rollback

1. On the server, as `deploy`, in `/opt/constructos/repo`: `./deploy/deploy.sh status` lists the releases still on the server (the last three are kept).
2. `./deploy/deploy.sh rollback` returns to the previous release; `./deploy/deploy.sh rollback --to <commit id>` to another one listed by `status`. The manual GitHub workflow has the same `rollback` action (VPS-DEPLOYMENT.md, "Deploying from GitHub (optional, later)").
3. A release that is no longer on the server cannot be rolled back to: deploy that commit of `main` instead.
4. A rollback starts the earlier images only. It never applies or reverts migrations, so the old code must work with the current schema (migrations only add), and it does not change `api.env` (AI-ACTIVATION.md §7).

### Data rollback

Prisma does not generate automatic down-migrations. If a migration introduced a schema change that is causing problems:

1. Write a corrective migration that reverses the schema change.
2. Apply it as a normal deploy.
3. If the migration added a column with bad data: correct the data in the same reviewed corrective migration.

---

## 15. Missing Uploaded Files

Uploaded files live in the private bucket (`STORAGE_DRIVER=s3`) and must survive a redeploy. If a file that used to open is missing:

1. Check the `S3_*` settings in `/etc/constructos/api.env` (`deploy.sh` accepts no `STORAGE_DRIVER` other than `s3`: the container disk is read-only), and the API log (§3) for storage errors.
2. Check whether the object exists in the bucket (read-only). The key is the part of the file URL after `/uploads/`.
3. If it is gone, restore it from the file backups into a new, empty bucket or directory (BACKUP-RESTORE.md §7, step 5), and treat it as data loss (§21). The docs do not describe copying a single file back into the live bucket: ask the developer.

---

## 16. Test Account Strategy

### Recommended pilot setup

1. Have the company admin add one **test account** in Settings → Team before handing off to users. Use this account to verify the system is working after each deploy.
2. The company admin adds pilot users in Settings → Team; each receives a setup email.
3. Do not use the admin test account for real pilot data — keep it clean for troubleshooting.

### Account isolation

All data is scoped to a `companyId`. Within the company, what a user sees depends on their role and project membership.

---

## 17. Pilot Onboarding Checklist

Complete this before handing off to pilot users:

**Infrastructure**
- [ ] `GET https://<api-url>/health` returns `{"status":"ok"}`
- [ ] Web app loads at `https://app.constructos.co.ke` and redirects to `/login`
- [ ] EAS mobile build is distributed (TestFlight / internal track)
- [ ] Server settings files verified (VPS-DEPLOYMENT.md, "Settings files (once)"): JWT secrets ≥ 32 chars, `CORS_ORIGIN` correct; `NODE_ENV=production` is fixed in `deploy/compose.yml`

**Admin setup**
- [ ] Company and first admin created with the operator command (DEPLOYMENT.md, "First company and administrator", run through `docker exec constructos-api` as in VPS-DEPLOYMENT.md, "Deploying")
- [ ] Admin can log in to web app and reach `/dashboard`
- [ ] Admin can log in to mobile app
- [ ] At least one project and one site created
- [ ] Admin has added the pilot users, and each completed their setup email

**Communication to users**
- [ ] File storage redeploy test passed (DEPLOYMENT.md, "File storage"; here the redeploy is a deploy of the running commit, VPS-DEPLOYMENT.md, "Deploying")
- [ ] Offline scope communicated (supervisor attendance recording and labour entry creation only)
- [ ] Reporting channel established (how users report issues to you)

**Operator readiness**
- [ ] You can sign in to the server as `deploy` (VPS-DEPLOYMENT.md, "Server set-up (once)")
- [ ] Read-only SQL session tested
- [ ] Smoke test completed (see §18)
- [ ] Manual database backup taken

---

## 18. Smoke Test After Every Deploy

Run this sequence after every production deploy.

### 1. API health
```
curl https://<api-url>/health
# Expected: {"status":"ok","timestamp":"..."}
```

### 2. Auth round-trip (curl or Postman)
```
# Public registration is off
POST /api/v1/auth/register
# Expected: 403 REGISTRATION_DISABLED

# Login with the test account
POST /api/v1/auth/login
{ "email": "<test account>", "password": "<its password>" }
# → save the accessToken

# Me
GET /api/v1/auth/me
Authorization: Bearer <accessToken>
# Expected: user object with role, companyId
```

### 3. Core data endpoints
```
GET /api/v1/projects       → 200, array (may be empty)
GET /api/v1/dashboard      → 200, stats object
GET /api/v1/workers        → 200, array (may be empty)
GET /api/v1/notifications/count → 200, { count: N }
```

### 4. Web app
- [ ] Load `https://app.constructos.co.ke` → redirects to `/login`
- [ ] Login with the admin account → reaches `/dashboard`
- [ ] Dashboard card values load (no spinner stuck forever)
- [ ] Open Notification bell → "All caught up!" or a list
- [ ] Browser console: zero red errors

### 5. Mobile (EAS build)
- [ ] App launches → Login screen
- [ ] Login → reaches Home tab
- [ ] Dashboard stats load
- [ ] Profile tab shows user name and role

---

## 19. Support-Facing Error Messages

These are the error messages users will see and what they mean:

| Error message / code | Meaning | User-facing response |
|----------------------|---------|----------------------|
| `"Invalid email or password"` | Wrong email or password | "Please check your email and password. If you've forgotten your password, use Forgot password on the sign-in page." |
| `"UNAUTHORIZED"` | Session expired | "Your session has expired. Please log in again." |
| `"FORBIDDEN"` | Role doesn't allow this action | "Your account doesn't have permission for this action. Contact your company admin." |
| `"NOT_FOUND"` | The record was deleted or ID is wrong | "This item no longer exists. It may have been deleted." |
| `"CONFLICT"` | Duplicate submission | "This record already exists. Refresh the page and try again." |
| `"VALIDATION_ERROR"` | Form data failed validation | The specific field errors are shown in the UI. |
| Network error / no response | Can't reach server | "Check your internet connection. If the issue persists, contact support." |
| 503 from `/health` | Database down | Internal only — check the managed PostgreSQL database (§2d). |

---

## 20. When to Escalate vs. Self-Recover

| Situation | Action |
|-----------|--------|
| User can't log in, password needs reset | User uses "Forgot password" (§6) |
| Wrong data in a record | Correct it in the app; otherwise ask the developer ("Data access rule") |
| File/photo missing after redeploy | Not expected — check storage settings (§15) |
| Offline action didn't sync | Ask the user to tap Sync now on Labour or Attendance, or to restart the app; do not let them log out with "Delete them" or uninstall (§4) |
| Deploy failed, old version still running | Keep the output; fix the migration or code through a pull request, then deploy the fixed commit (§12) |
| Database unreachable (503) | Check the managed PostgreSQL database (§2d); the database provider's support if the service is down |
| All data lost / catastrophic failure | Restore from backup (§13); the database provider's support if the database itself is gone |
| A provider is down (server, database, file storage, backups, email) | That provider's status page and support (the docs do not list the status pages) |

---

## 21. Incident Severity Classification

Use this table to classify incidents and calibrate your response.

| Severity | Definition | Examples | Target Response |
|----------|------------|----------|-----------------|
| **Critical** | Platform fully unavailable or data loss occurring | API/web/DB completely down; database corruption; file upload overwriting wrong tenant data | Immediate — drop everything, fix or rollback within 30 min |
| **High** | Core workflow broken for one or more users; no workaround | Login broken; dashboard 500 for all users; attendance check-in fails; offline queue not flushing | Within 2 hours; consider rollback if fix isn't quick |
| **Medium** | Feature degraded but workaround exists | Push notifications not arriving; SSE not live-updating (page refresh works); report slow/timing out | Within 1 working day |
| **Low** | Cosmetic, minor UX friction, non-blocking confusion | Wrong label on a card; notification count off by one; mobile UI layout issue on one device model | Next deploy cycle |

### Classification decision tree

1. Can users log in and perform their primary workflow (attendance, deliveries, labour)? **No** → Critical or High.
2. Is data being corrupted or lost in any way? **Yes** → Critical.
3. Is the broken feature the only way to do something? **Yes, and user is blocked** → High.
4. Does a page refresh or app restart resolve it? **Yes** → Medium at most.
5. Is it visual/cosmetic with no functional impact? **Yes** → Low.

### Incident log entry format

When an incident occurs, record it in your notes:

```
Date/time:
Severity:
Reported by:
Symptom:
Root cause:
Fix applied:
Time to resolve:
Recurrence risk:
```

---

## 22. Pilot Feedback Capture Procedure

### What to capture

For each piece of feedback from a pilot user, record:

- **Who** reported it (user name / role)
- **What** they observed (exact words if possible — not your interpretation)
- **When** it happened (date/time, and how far into their workflow)
- **Which screen / module** they were using
- **Severity** (using the table in §21)
- **Type**: Bug / Confusion / Missing feature / Performance / Positive

### Feedback categories for the pilot

| Category | Description | Pilot action |
|----------|-------------|--------------|
| Bug | Something that should work doesn't | Log as incident; fix if Critical/High |
| Confusion | User didn't understand a flow or label | Note for future UX improvement; explain workaround now |
| Missing feature | User expected something that doesn't exist | Log for backlog; do not build during pilot |
| Performance | Something felt slow | Note which screen and approx. time; check the API log (§3) |
| Positive | Something worked well | Note it — these anchor what to protect in future changes |

### Recommended capture tool

Use whatever you already have: a WhatsApp group thread, a shared Google Sheet, a Notion page, or a plain text file. The format matters more than the tool. A simple spreadsheet with columns: `Date | User | Module | Type | Description | Severity | Status` is enough.

### Feedback response script (what to say to users)

> "Thank you — I've logged this. [If bug/Critical/High]: I'll look into this right away. [If Medium/Low]: This is noted for the next update. In the meantime, [workaround if any]."

Do not promise timelines unless you are confident. Do not build features during the pilot in response to feedback — log them for the post-pilot backlog.
