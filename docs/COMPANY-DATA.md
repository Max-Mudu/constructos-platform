# ConstructOS — Company data: export, deletion and retention

Operator procedure for one customer company's data. There are no screens for it: use the operator command `company-admin` (`packages/api/src/scripts/company-admin.ts`; its header lists every option, including the commands not described here: `list`, `subscription`, `suspend`, `reactivate` and `invite-admin`). Never change rows by hand ([SUPPORT.md](SUPPORT.md), "Data access rule").

## Running the command on the server

It runs in a one-off container of the current API release: the same image, settings, database role (`cos_app`) and limits as the API ([VPS-DEPLOYMENT.md](VPS-DEPLOYMENT.md)), plus one directory of the server for exports. Exports never go to `/tmp`: in the container it is memory, counted against the container's memory limit, and gone when the container ends.

Once per server, create the export directory. The API image runs as user `node` (uid 1000), so the directory belongs to uid 1000; with mode 0700 only uid 1000 and root can open it:

```sh
sudo install -d -m 0700 -o 1000 -g 1000 /var/lib/constructos/exports
getent passwd 1000
```

On the server, uid 1000 is the first account created after root. `bootstrap-vps.sh` creates `deploy` without choosing a uid, so on a server that had only root before it ([VPS-DEPLOYMENT.md](VPS-DEPLOYMENT.md), "Server set-up"), `getent passwd 1000` shows `deploy`. That is a login account (SSH key only): unencrypted exports can be read by root and by `deploy`, that is by whoever holds the root or the deploy SSH key (as a member of `docker`, `deploy` can become root anyway). If it shows another account (some images create one, for example `ubuntu`), that account can read them too. So an export stays unencrypted only until the command has finished (below).

In each shell session, as the `deploy` user, define `company-admin`:

```sh
company-admin() {
  RELEASE="$(basename "$(readlink /opt/constructos/current)")" docker compose --project-name constructos \
    --file /opt/constructos/current/deploy/compose.yml --env-file /dev/null \
    run --rm --no-deps -T --volume /var/lib/constructos/exports:/exports \
    api node dist/scripts/company-admin.js "$@"
}
```

Inside the container the directory is `/exports`: pass `--out /exports`. A file the command names as `/exports/<name>` is `/var/lib/constructos/exports/<name>` on the server.

Every command prints the target database (`host:port/name`). Every command except `list` also needs `--operator <your name>` (written to the audit log) and `--confirm-database <the target as printed>`; in production every command needs `--confirm-production`. They are left out of the examples. `--dry-run` checks the request and writes nothing. Find the company's slug and id with `company-admin list`.

Export and deletion each run in one database transaction that reads, and for a deletion deletes, every row of the company. For a large company this takes minutes; the command allows up to 30. The application keeps working meanwhile: a deletion does not hold up requests that add rows naming the company, such as the audit rows of its users' sign-in attempts.

### Protecting an export

An export holds personal data (names, email addresses, phone numbers, wages). As soon as the command has finished, encrypt it with [age](https://age-encryption.org) (Ubuntu package `age`), as the backups are, to the owner's public key, and remove the unencrypted files as soon as the encrypted file is written and checked. Keep the owner's public key or keys (`age1...`, one per line) in `/etc/constructos/export-recipients.txt`; the public half of the backup key ([BACKUP-RESTORE.md](BACKUP-RESTORE.md) §5, step 3) will do. The private key is never on the server. As root, with the directory name the command printed:

```sh
cd /var/lib/constructos/exports
d=<slug>-<time>
( set -o pipefail; tar -cf - "$d" | age -R /etc/constructos/export-recipients.txt -o "$d.tar.age" ) \
  && [ "$(head -c 21 "$d.tar.age")" = 'age-encryption.org/v1' ] \
  && find "$d" -type f ! -name manifest.json -delete \
  && ls -la "$d" "$d.tar.age"
```

The unencrypted files are removed only when `tar` and `age` both succeeded and the new file starts like every age file. Only `manifest.json` stays: the company's id and slug, row counts and stored-file keys, none of the exported rows. After an export, and after a `delete` that exited 0, remove it now with `rm -r "$d"`. Otherwise keep it while §2, step 4 needs it: when `delete` printed a `delete-files` command, until `delete-files` exits 0; after exit code 5, until every key listed as not deleted is checked (`delete-files` lists them again). Hand an export over only through a channel agreed with the customer, and delete working copies once it is handed over or stored.

## 1. Export

```sh
company-admin export --company <slug> --out /exports
```

- Writes `/exports/<slug>-<time>/`: one JSON and one CSV file per table and `manifest.json` (row counts per table, the keys of the company's stored files and the storage prefixes that only this company uses, what was left out). It prints the directory and the manifest's SHA-256.
- Only this company's rows, read in one consistent snapshot. Read-only, apart from one audit row (`company_data_exported`, with the manifest SHA-256 and the operator).
- Never exported: password hashes, sessions, password-reset links, push tokens. A test fails when an exported column is named like a secret, so a new one is reviewed before it can be exported.
- In the CSV files, a text cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading apostrophe, so a spreadsheet shows it rather than running it as a formula. The JSON files keep every value unchanged.
- Stored files (photos, documents, drawings, PDFs, the logo) are listed by key in the manifest, not copied. Copying the files themselves to the customer is a separate, manual step from the application bucket.
- Then protect it (above).

## 2. Deletion

Who may ask for a deletion, and how the request is checked: **OWNER DECISION**. Record the request before starting.

1. Suspend the company. Deletion refuses an active company.
   ```sh
   company-admin suspend --company <slug> --reason "Deletion requested on <date>"
   ```
   This ends the company's users' open sessions, their outstanding setup and password-reset links and their registered push devices. From then on they can no longer sign in or use the API, and no push notifications are sent to them; open live-update streams close within about 25 seconds. No data is deleted by this step: after `reactivate`, the users sign in again (and ask for a new setup or reset link if they need one).
2. Take a database backup now ([BACKUP-RESTORE.md](BACKUP-RESTORE.md) §5, step 8) and note its name, for example `daily/<stamp>`.
3. Check, then delete. `--confirm-delete` must repeat the slug; `--backup-reference` is the backup's name and goes into the audit row.
   ```sh
   company-admin delete --company <slug> --out /exports --backup-reference <backup name> --confirm-delete <slug> --dry-run
   company-admin delete --company <slug> --out /exports --backup-reference <backup name> --confirm-delete <slug>
   ```
   In one transaction (all or nothing) it writes the export, deletes the company's rows and leaves a tombstone; its audit row records the export's manifest SHA-256. Right after, it deletes the company's rows that requests added while it ran, which that transaction could not see (with the company suspended there are few or none), and prints how many (`Rows added while the deletion ran: ...`); an audit row (`company_late_rows_deleted`) records them and the stored files they name. Audit rows added meanwhile, for example of sign-in attempts by the company's users, are kept with the rest of its audit log: the command's database role cannot delete audit rows, and the owner removes them with the others (§3). Then it deletes the stored files: every key the export lists (and those of the rows added meanwhile), then everything under the company's own storage prefixes (below). It prints the export's directory and SHA-256, the rows deleted, the tombstone's company id and slug (`deleted-<id>`), and `Stored files deleted: <deleted> of <found>`.

   If its transaction fails, for example because the company's data changed meanwhile (a sign-in attempt by one of the company's users while it runs is enough), nothing was deleted and `company-admin list` still shows the slug. The command then removes the unfinished export it had written, which holds data that is all still in the database, and says so (`... its unfinished export <directory> was removed.`): run `delete` again. It keeps that export only when the transaction did commit and just its reply was lost (the deletion's audit row records the export): then it says so and prints the `delete-files` command to run (step 4). If only the rows added meanwhile could not be deleted, it says so, prints the `delete-files` command and exits 1: run that command (step 4), not `delete`, which would write one more unencrypted export.

   As soon as it has finished, protect the export (above).
4. Exit code 4 means the rows are deleted but some stored files are not; each is printed with the cause (for example `AccessDenied`). The same step is needed when rows added meanwhile could not be deleted (step 3: exit code 1, with the `delete-files` command printed), and when the run stopped after the rows were deleted (`company-admin list` shows `deleted-<id>`) without reporting the stored files. Fix the cause, then run `delete-files` with the export's manifest until it exits 0 (or 5, below):
   ```sh
   company-admin delete-files --company deleted-<id> --manifest /exports/<slug>-<time>/manifest.json --confirm-delete deleted-<id>
   ```
   It accepts only the manifest that the deletion recorded (its SHA-256 must match the deletion's audit row), and only for a deleted company. Each run first deletes the company's rows that requests added while the deletion ran and that are still there, keeping what that deletion kept (with or without `--retain financial`, as its audit row records), and prints how many (`Rows added while the deletion ran: none left.` when there are none). Then it deletes every key the manifest lists, the keys that `company_late_rows_deleted` recorded for that deletion, and everything under the company's prefixes again, and writes an audit row (`company_files_deleted`) with the counts and the keys left. Then remove `manifest.json` (Protecting an export, above).

   Exit code 5 means the command finished, but some keys that the company's rows name were not deleted, because they may not be the company's files: an upload key outside the upload layout, or a daily-report or logo key that is not a valid key under the company's own prefixes (below). Each is printed as `Not deleted: <key> ...`, the command ends with `Finished; <n> keys were not deleted, see the list above.` and exit code 5, and the audit row (`company_files_deleted`) records them (`skippedKeys`). The command never deletes such a key, so `delete-files` lists the same keys and exits 5 again as long as the manifest names them: running it again does not help. Check each listed key by hand in the storage: if the object is this company's file, delete it with the storage provider's own tools; if it belongs to another company or cannot be placed, leave it. Note every listed key and what was done with it in the register (step 6).
5. Store the encrypted export as §3 says.
6. Record the deletion in the **deletion register**, which is kept outside the database (§4 explains why): date and time, company id and former slug, who asked, operator, backup name, the export's SHA-256, whether `--retain financial` was used, whether `delete-files` was needed, and each key listed as not deleted (exit code 5) with what was done with it.

### Where the stored files are

| Files | Key | Deleted |
|---|---|---|
| Delivery photos and documents, drawing revisions, instruction attachments | `photos/`, `documents/`, `drawings/` or `instructions/` and a random id, in lower case as the upload service writes them: no company in the key | by the keys that the company's rows name, only keys of that form: any other key a row names (a worker's photo link can name any) is printed as `Not deleted: <key> ...`, recorded in the audit row and left for a check by hand (exit code 5) |
| Daily-report photos and PDFs | `daily-reports/<company id>/<report id>/...` | by the keys that the company's rows name, only valid keys under `daily-reports/<company id>/` or `companies/<company id>/` (any other is printed, recorded and left: exit code 5), then everything under `daily-reports/<company id>/`: also photos removed from a reopened report but kept for a finalised revision, and PDFs that no report row points at |
| Logo | `companies/<company id>/...` (no screen sets one yet) | by key, under the same rule, then everything under `companies/<company id>/` |

With `STORAGE_DRIVER=s3`, all of them are in the application bucket, and the bucket key must be allowed to list objects, as an R2 token with Object Read & Write is ([STORAGE-R2.md](../packages/api/docs/STORAGE-R2.md)): when listing is refused, the command says so and exits with code 4. Uploads written before the bucket was used are removed from the old local directory too.

### What is deleted and what is kept

| | |
|---|---|
| Deleted | Every row of the company: users with their sessions, devices and reset links; projects, sites, workers, attendance, labour, deliveries, inventory, daily reports, drawings, instructions, schedules, budgets, invoices and payments, pay-period locks, notifications, suppliers and contractors; the subscription record. Then the stored files. |
| Kept: tombstone | The company row: name replaced by "Deleted company", slug `deleted-<id>`, inactive, no country or logo. It is never reactivated: a `reactivate` is refused, also one that was already waiting while the deletion finished. No new company gets a slug that starts with `deleted-` (registration and `create-first-company` put `company-` in front), so that slug is always free for the tombstone. |
| Kept: audit log | Every audit row of the company, including the ones that record the deletion and any written while it ran (for example of sign-in attempts). They contain names, email addresses, IP addresses, device descriptions and the changes made. Their link to a deleted user is cleared. `cos_app` can add audit rows but never change or remove them; the database owner removes them at the end of their retention period (§3). |
| Kept with `--retain financial` | Invoices with their lines and payments; budgets with their lines, marketing and consultant cost entries and variation orders; finance inflows; pay-period locks (which pay periods were closed or reopened, by whom and why); and **every** project and site of the company, with their names, locations, addresses and GPS positions, whether or not a financial record names them. The users are anonymised ("Deleted user", an address at `deleted.invalid`, no phone, cannot sign in), not deleted. The company keeps its name. Everything else is deleted as above, including suppliers, contractors, deliveries and labour entries: a kept invoice's link to its supplier, contractor, delivery or labour entry is emptied (the vendor name written on the invoice stays). Whether this is the right set to keep is an **OWNER DECISION**. `--retain` accepts only `financial`. |
| Not touched | Backups (§4), the export, and copies outside the system (the customer's own, sent emails). |

## 3. Retention

The periods are an owner and legal decision. Until they are set, keep everything and delete nothing early.

| Record | Kept for | Then |
|---|---|---|
| Export written by a deletion (encrypted) | **OWNER DECISION** | Delete it and note that in the register. |
| Financial records kept with `--retain financial` | **OWNER DECISION** (statutory period for accounting records) | Take a backup, then `company-admin delete --company deleted-<id> --out /exports --backup-reference <backup name> --confirm-delete deleted-<id>`. It removes them, the projects and sites, and the anonymised users. |
| Audit rows of a deleted company | **OWNER DECISION** | The database owner removes them (below). |
| Deletion register | **OWNER DECISION** | |
| Backups | [BACKUP-RESTORE.md](BACKUP-RESTORE.md) §8, to be agreed with this policy | `prune-backups.js` |

Removing a deleted company's audit rows, as the owner role (the `MIGRATION_DATABASE_URL` connection) in psql. It removes every audit row of the company, those written while the deletion ran included, and deletes nothing unless the company is a tombstone:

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

## 5. One person's data

When one person asks for their data to be deleted, their account is anonymised and the records their employer must keep stay. The request comes from the company's administrator, or from the person by email from the account's own address. The privacy notice says how it is checked and how fast it is done. Tell the company's administrator, record the request in the deletion register (§2, step 6), then run:

```sh
company-admin anonymise-user --company <slug> --email <address> --confirm-anonymise <address> --dry-run
company-admin anonymise-user --company <slug> --email <address> --confirm-anonymise <address>
```

- It takes only a user of that company. The address is matched ignoring capitals, and a user of another company is refused. It also refuses the company's only active administrator: another administrator is added first (by the company on the web, or with `invite-admin`). If the whole company is leaving, delete the company instead (§2).
- In one transaction:
  - the name becomes "Deleted user", the email address `deleted-<id>@deleted.invalid`, and the phone is removed, as with `--retain financial`;
  - the account is deactivated and cannot sign in;
  - its sessions, setup and password-reset links and push devices are deleted;
  - one audit row (`user_anonymised`) records the operator and the counts. It holds no personal data, and the command prints counts only.
- Kept unchanged:
  - every record that names the user: attendance, labour, deliveries, invoices and payments, pay-period locks, daily reports, drawings, instructions, project memberships, notifications and the rest;
  - a worker record linked to the account (the company corrects or removes a worker's details on the web);
  - the audit log. Its earlier rows keep the email address, IP addresses and device descriptions for as long as the company's audit log is kept (§3).
- Not touched: backups. Copies stay until the backups expire, at most about 13 months (§4). After restoring an older backup, run the command again for every anonymisation in the register made after that backup's time.
- Then complete the register entry (date, company, operator, exit code 0) and tell the person and the administrator that it is done.
