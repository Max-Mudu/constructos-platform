# ConstructOS — Company data: export, deletion and retention

Operator procedure for one customer company's data. There are no screens for it: use the operator command `company-admin` (`packages/api/src/scripts/company-admin.ts`; its header lists every option). Never change rows by hand ([SUPPORT.md](SUPPORT.md), "Data access rule").

On the server it runs in the API container, like `create-first-company` ([VPS-DEPLOYMENT.md](VPS-DEPLOYMENT.md)), so it connects as the application role `cos_app`. Below, `company-admin` stands for:

```sh
docker exec constructos-api node dist/scripts/company-admin.js
```

Every command prints the target database (`host:port/name`). Every command except `list` also needs `--operator <your name>` (written to the audit log) and `--confirm-database <the target as printed>`; in production every command needs `--confirm-production`. They are left out of the examples. `--dry-run` checks the request and writes nothing. Find the company's slug and id with `company-admin list`.

The container's file system is read-only except `/tmp`, which is in memory and emptied when the container restarts. Write exports there, copy them out at once, then remove them:

```sh
docker exec constructos-api tar -C /tmp -cf - exports > company-export.tar
docker exec constructos-api rm -rf /tmp/exports
```

An export holds personal data (names, email addresses, phone numbers, wages). Keep it encrypted, hand it over only through a channel agreed with the customer, and delete working copies once it is handed over or stored.

## 1. Export

```sh
company-admin export --company <slug> --out /tmp/exports
```

- Writes `/tmp/exports/<slug>-<time>/`: one JSON and one CSV file per table and `manifest.json` (row counts per table, the keys of the company's stored files, what was left out). It prints the directory and the manifest's SHA-256.
- Only this company's rows, read in one consistent snapshot. Read-only, apart from one audit row (`company_data_exported`, with the manifest SHA-256 and the operator).
- Never exported: password hashes, sessions, password-reset links, push tokens.
- Stored files (photos, documents, drawings, PDFs, the logo) are listed by key in the manifest, not copied. Copying the files themselves to the customer is a separate, manual step from the application bucket.

## 2. Deletion

Who may ask for a deletion, and how the request is checked: **OWNER DECISION**. Record the request before starting.

1. Suspend the company. Deletion refuses an active company.
   ```sh
   company-admin suspend --company <slug> --reason "Deletion requested on <date>"
   ```
2. Take a database backup now ([BACKUP-RESTORE.md](BACKUP-RESTORE.md) §5, step 8) and note its name, for example `daily/<stamp>`.
3. Check, then delete. `--confirm-delete` must repeat the slug; `--backup-reference` is the backup's name and goes into the audit row.
   ```sh
   company-admin delete --company <slug> --out /tmp/exports --backup-reference <backup name> --confirm-delete <slug> --dry-run
   company-admin delete --company <slug> --out /tmp/exports --backup-reference <backup name> --confirm-delete <slug>
   ```
   It exports the company first, then deletes its rows in one transaction (all or nothing), then its stored files. It prints the export's directory and SHA-256, the rows deleted, the tombstone's company id and slug (`deleted-<id>`) and the number of files deleted.
4. Exit code 4: the rows are deleted but some stored files are not. They are listed: delete them from the bucket by hand.
5. Copy the export out of the container (above) and store it as §3 says.
6. Record the deletion in the **deletion register**, which is kept outside the database (§4 explains why): date and time, company id and former slug, who asked, operator, backup name, the export's SHA-256, whether `--retain financial` was used, and files deleted by hand.

### What is deleted and what is kept

| | |
|---|---|
| Deleted | Every row of the company: users with their sessions, devices and reset links; projects, sites, workers, attendance, labour, deliveries, inventory, daily reports, drawings, instructions, schedules, budgets, invoices and payments, pay-period locks, notifications, suppliers and contractors; the subscription record. Then the stored files. |
| Kept: tombstone | The company row: name replaced by "Deleted company", slug `deleted-<id>`, inactive, no country or logo. |
| Kept: audit log | Every audit row of the company, including the two that record the deletion. They contain names, email addresses, IP addresses, device descriptions and the changes made. Their link to a deleted user is cleared. `cos_app` can add audit rows but never change or remove them; the database owner removes them at the end of their retention period (§3). |
| Kept with `--retain financial` | Invoices with lines and payments, budgets with lines, cost entries and variations, finance inflows, pay-period locks (which pay periods were closed or reopened, by whom and why), and the projects and sites they belong to. The users are anonymised ("Deleted user", an address at `deleted.invalid`, no phone, cannot sign in), not deleted. The company keeps its name. |
| Not touched | Backups (§4), the export, and copies outside the system (the customer's own, sent emails). |

## 3. Retention

The periods are an owner and legal decision. Until they are set, keep everything and delete nothing early.

| Record | Kept for | Then |
|---|---|---|
| Export written by a deletion | **OWNER DECISION** | Delete it and note that in the register. |
| Financial records kept with `--retain financial` | **OWNER DECISION** (statutory period for accounting records) | Take a backup, then `company-admin delete --company deleted-<id> --out /tmp/exports --backup-reference <backup name> --confirm-delete deleted-<id>`. It removes them and the anonymised users. |
| Audit rows of a deleted company | **OWNER DECISION** | The database owner removes them (below). |
| Deletion register | **OWNER DECISION** | |
| Backups | [BACKUP-RESTORE.md](BACKUP-RESTORE.md) §8, to be agreed with this policy | `prune-backups.js` |

Removing a deleted company's audit rows, as the owner role (the `MIGRATION_DATABASE_URL` connection) in psql. It deletes nothing unless the company is a tombstone:

```sql
BEGIN;
DELETE FROM audit_logs a USING companies c
 WHERE a."companyId" = c.id AND c.id = '<company id>' AND c.slug = 'deleted-' || c.id AND NOT c."isActive";
-- Check the count psql prints: ROLLBACK if it is not what you expect, otherwise:
COMMIT;
```

Record the date and the count in the register.

## 4. Backups and deletion

- A deletion changes the live database and the live bucket only. Copies of the company's data stay in the encrypted backups until those backups expire ([BACKUP-RESTORE.md](BACKUP-RESTORE.md) §8, "Deleted data and backups"). Backups are never edited to remove one company.
- The backup taken in step 2 holds the company as it was just before the deletion. It is kept and expires like any other backup.
- If a backup made before a deletion is ever restored, the company is back in the restored copy. Before anyone uses the restored system, repeat every deletion from the register made after that backup's time: `suspend`, then `delete`, with the restore as the backup reference. The register lives outside the database because the restored audit log does not show deletions made after the backup.
