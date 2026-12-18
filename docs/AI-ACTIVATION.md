# AI drafting of daily reports: switching it on and off

AI drafting turns a supervisor's free-text site notes into a draft of the nine
daily report sections on the web app. It is **off** in production
(`DAILY_REPORT_AI_PROVIDER=disabled`), and nothing in the code switches it on
by itself. Switching it on is the owner's decision; the owner's steps are
marked **Owner**.

The draft is only a suggestion: it is stored apart from the report (the
`ai*` columns), and the supervisor checks every section on the Review screen
before the report can be finalised. AI drafting never changes the report's
content, its review state or any other record.

## 1. What is sent

The provider receives one request per draft with the system prompt, the
draft's output format and one user message with exactly three things: the
notes as the user checked them, the report date and the company's time zone.
Nothing else from the report or the company is sent: no ids, no project or
site names or locations, no photos or file names, no other report fields, no
worker, wage or contact records.

Before anything is sent, the API prepares the notes (the saved notes are not
changed):

1. **Identifiers are removed**: e-mail addresses, phone numbers, KRA PINs, ID
   and passport numbers written next to "ID", "passport" or "No.", account
   numbers written next to "account" or "a/c", and payment codes when the
   notes mention M-Pesa or a payment. Each becomes a marker such as
   `[phone removed]`. Quantities, amounts and grid references stay.
2. **Names from the records the user may read are replaced** with
   placeholders such as `[Worker 1]`, `[Person 2]`, `[Contractor 1]` and
   `[Supplier 3]`, by the same rules as the rest of the app: the workers the
   user may see (and their emergency contacts), the user's own name (a
   project manager also the members of their projects, a company admin every
   user), the company's contractors and suppliers (and their contact people),
   the supplier and driver names of deliveries on the user's projects and
   sites, and the consultants in budgets only for users with financial read
   access to that project. ID and phone numbers held in those records are
   removed wherever they appear. A person's full name and each part of it of
   three letters or more, and a business's name with or without "Ltd" and
   similar endings, are matched as whole words, in any case, also with "'s".
   A name that is not in those records is sent as written, so the user's own
   check (step 4) is the control for it.
3. **Notes about an injury or health** are not sent while
   `SENSITIVE_DATA_FIELDS=disabled`: the user is told why, and that they can
   remove those words or fill in the report themselves.
4. **The user checks the text**: the web app shows the exact text to send,
   with the report date and time zone and what was removed, and sends it only
   when the user chooses "Send for AI drafting". The API refuses a send whose
   text has changed since (`409 AI_PREVIEW_CHANGED`), and the web app then
   shows the new text to check.

The placeholders are put back in the draft before it is stored or shown. The
link between a placeholder and a name exists only in memory for that one
request: it is never stored, logged or sent.

Requests: `POST .../daily-reports/:reportId/extract/preview` (the text to
send; sends nothing, changes nothing in the report and uses no daily or
monthly slot) and `POST .../daily-reports/:reportId/extract` with
`{ "previewHash": "..." }` from the preview. The hash is keyed on the server,
so only a preview gives one that the send accepts.

Checks of the text to send are limited to 10 per report and 30 per user each
UTC day. Over a limit the preview is refused with `429 AI_PREVIEW_LIMIT` and a
`resetsAt` time; this uses no drafting slot. Notes longer than 20,000
characters are not sent (`422`). Every check of the notes takes time in
proportion to their length (`tests/ai-pattern-timing.test.ts`).

## 2. Settings

All of them are in `/etc/constructos/api.env` on the server. Write them with
the two scripts in `deploy/ai/` (run as root), not by hand:

| Variable | Default | Meaning |
|---|---|---|
| `DAILY_REPORT_AI_PROVIDER` | `disabled` | `disabled` or `anthropic`. |
| `ANTHROPIC_API_KEY` | none | The workspace key (section 3). Written by `set-key.sh`, never shown. |
| `DAILY_REPORT_AI_COMPANY_ALLOWLIST` | empty: no company | Comma-separated company ids that may use AI drafting. |
| `DAILY_REPORT_AI_MONTHLY_BUDGET_USD` | none | Required with `anthropic`. When the estimated cost of the current UTC month reaches it, AI drafting pauses for every company until the next month or a higher budget. |
| `DAILY_REPORT_AI_ALERT_EMAIL` | none | Receives the 50, 80 and 100 % budget alerts and the provider spend-limit alert (also written to the log). Needs SMTP. |
| `DAILY_REPORT_AI_DAILY_CAP_PER_COMPANY` | `25` | Drafts per company per UTC day. |
| `DAILY_REPORT_AI_MONTHLY_CAP_PER_COMPANY` | `300` | Drafts per company per UTC month. |
| `DAILY_REPORT_AI_MODEL` | `claude-sonnet-5-5` | See section 8. |
| `DAILY_REPORT_AI_TIMEOUT_MS` | `45000` | Per request. |

With `anthropic` but without a key, a budget or any company, AI drafting is
unavailable and the start-up log says why. Customers see only whether AI
drafting is available, never a budget or a spend. Days and months are UTC:
a new day starts at 03:00 in Nairobi.

## 3. Console set-up (Owner)

In the Claude Console (platform.claude.com), in the organisation that will
be billed:

1. Create a **dedicated workspace** for ConstructOS production, for example
   `constructos-production`. Do not use the Default workspace: its spend
   limit does not cover all usage in it.
2. Under **Spend limits** → **Workspace limits**, select that workspace and
   set a **Monthly spend limit** a little above
   `DAILY_REPORT_AI_MONTHLY_BUDGET_USD`, and add an **e-mail notification**.
   The in-app budget pauses AI drafting first; the Console limit is the hard
   stop. When the provider reports a spend limit, the app pauses AI drafting
   for 15 minutes at a time and sends one alert per day.
3. Required, **US-only inference**: on the Console's Data residency page
   (platform.claude.com/data-controls/residency), select this workspace and
   set Inference geo **Allowed** to `us` only and **Default** to `us`, then
   Save and Confirm. The workspace geo is `us`, set when the workspace is
   created. The app also sends `inference_geo: "us"` on every request and
   does not use an answer that reports any other geography (AI_ERROR). It
   costs 1.1 times the standard price; the app's cost estimate applies the
   1.1.
4. Create an **API key in that workspace**. Copy it once, straight into
   `set-key.sh` (section 4), and do not keep it anywhere else.

## 4. Switching on

On the server, as root:

```sh
cd /opt/constructos/repo
./deploy/ai/set-key.sh                # asks for the key; it is not shown
./deploy/ai/ai-switch.sh on --budget-usd 20 --companies <demo company id> \
  --alert-email <operator address> --dry-run
./deploy/ai/ai-switch.sh on --budget-usd 20 --companies <demo company id> \
  --alert-email <operator address>
./deploy/ai/ai-switch.sh status
```

Then, as `deploy`, deploy the commit that is already running (find it with
`./deploy/deploy.sh status`):

```sh
./deploy/deploy.sh preflight --commit <running commit id>
./deploy/deploy.sh deploy --commit <the same commit id>
```

The API reads `api.env` only when its container is created, so a
`docker restart` keeps the old settings. Check the start-up log for
`[daily-report-ai]` and `[WARN]` lines:

```sh
docker logs --since 10m constructos-api 2>&1 | grep -E 'daily-report-ai|WARN'
```

### Company ids

```sh
docker exec constructos-api node dist/scripts/company-admin.js list --confirm-production
```

## 5. Production check with the demo company only

Enable only the fictitious demo company first (`--companies <its id>`).
Signed in as one of its supervisors, on a draft report:

1. Write notes with invented names of workers on that supervisor's site, a
   phone number and a quantity. Choose **Generate draft with AI**: the text to
   send shows placeholders and markers instead of them, with the report date
   and time zone.
2. Choose **Send for AI drafting**: the Review screen opens with the draft;
   the names are back; nothing is final until every section is checked.
3. Notes that mention an injury: the app says they were not sent.
4. Signed in to a company that is not on the list: no AI panel at all.
5. Run the usage report (section 6): one attempt for the demo company.

Add customer companies to `--companies` only when the owner decides to;
each change needs the deploy above.

## 6. What to watch

- **Usage report**, read-only (counts and amounts only, never notes or
  drafts):

  ```sh
  docker exec constructos-api node dist/scripts/ai-usage-report.js --month 2026-12
  ```

- **Alert e-mails** at 50, 80 and 100 % of the monthly budget and when the
  provider reports a spend limit. The same alerts are in the log as
  `[daily-report-ai] budget alert` and `[daily-report-ai] provider spend limit
  reached`.
- **The Console**: the workspace's usage and cost, and its spend-limit
  e-mails. The provider's invoice is authoritative; the app's figures are
  estimates from the token usage it reports.
- **The log**: `[daily-report-ai]` lines carry codes, counts, timings and
  request ids only, never notes or model output.

## 7. Switching off

As root, then deploy the running commit again as in section 4:

```sh
./deploy/ai/ai-switch.sh off
./deploy/ai/set-key.sh --remove       # optional: also delete the key line
```

The AI panel disappears; drafts already made stay with their reports.
**Owner**: if the key may have been exposed, delete it in the Console
(API keys) as well. Rolling back to an earlier release does not change
`api.env`: use `ai-switch.sh off`.

## 8. Models and prices

| Model | Input / output, USD per million tokens | A typical draft |
|---|---|---|
| `claude-sonnet-5-5` (default) | 2 / 10 | about $0.03 |
| `claude-haiku-5-5` | 0.10 / 0.50 (prompts up to 100,000 tokens) | about $0.001 |

A typical draft is about 1,500 output tokens. Prices are from the Claude API
pricing page, checked on 17 Dec 2026; US-only inference is 1.1 times these.
Keep the table in `packages/api/src/services/daily-report/extractor/cost.ts`
up to date with the model in use. Change the model with
`ai-switch.sh on ... --model claude-haiku-5-5` only after a verification run
with it.

Server-side refusal fallback is asked for only with the models listed in
`SERVER_SIDE_FALLBACK_MODELS` (`extractor/anthropic.ts`), now only
`claude-sonnet-5-5`: a request it declines in the `cyber` or `frontier_llm`
category is retried on Claude Sonnet 5 in the same call. Haiku 5.5 has no
server-side fallback, so its requests carry neither the `fallbacks` parameter
nor the beta header. A declined request that is not retried, or is declined
again, gives no draft (`AI_NO_DRAFT`); the notes are kept and the user fills
in the report.

## 9. Verification run (Owner decides; billed)

`packages/api/tools/ai-verify` sends 26 fictitious Kenyan site notes (24 of
them; the two injury notes are refused) through the production code with a
real API call each, and writes a JSON and a Markdown report: drafts, checks,
tokens, cost, latency. Run it on the operator's computer, not on the server,
with a folder outside the repository:

```sh
cd packages/api
ant auth login            # or set ANTHROPIC_API_KEY in this shell
node ../../node_modules/tsx/dist/cli.mjs tools/ai-verify/run.ts --dry-run --max-spend-usd 3 --out ../../../ai-verify-out
node ../../node_modules/tsx/dist/cli.mjs tools/ai-verify/run.ts --max-spend-usd 3 --out ../../../ai-verify-out
```

The dry run sends nothing and prints the estimate: about $0.64 with Sonnet 5.5
and $0.03 with Haiku 5.5 for drafts of about 1,500 tokens. The run stops
before a request could take the estimated spend past `--max-spend-usd`.
