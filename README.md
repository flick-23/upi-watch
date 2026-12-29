# UPI Watch (`v1.2.0`)

**Live Setup Guide & RBI ₹100/Day Calculator:** https://flick-23.github.io/upi-watch/ *(requires pasting `@flick__23`'s X post link to unlock; append `?unlock=demo` for direct testing)*

**HDFC Bank (Jan 1, 2027)** and **ICICI Bank (Jan 7, 2027)** stop sending SMS alerts for UPI payments of **₹500 or less**.

Two facts most people miss:
1. **Bank email alerts stay mandatory for every rupee** — down to ₹1 (as long as your Gmail address is registered with your bank).
2. Under the **RBI (Digital Payments – Customer Protection) Directions, 2026 (`RBI/DPSS/2026-27/484`, Dec 24, 2026)**, banks must auto-reverse failed UPI debits within **1 calendar day (`T+1`) for a person (P2P)** or **5 calendar days (`T+5`) for a merchant (P2M)** — otherwise the bank must pay you **₹100 per late day** automatically (*suo motu*, without you filing a complaint).

**UPI Watch** is a single-file Google Apps Script ([`dist/Code.gs`](dist/Code.gs)) + static web setup guide & calculator ([https://flick-23.github.io/upi-watch/](https://flick-23.github.io/upi-watch/)) that runs **100% inside your own Google account**. Even if your bank still sends sub-₹500 SMS alerts (SBI, Axis, Kotak, IDFC FIRST, Federal, YES), UPI Watch gives you a unified UPI ledger and automatic RBI ₹100/day late-refund tracking across all 8 banks.

---

## Supported Banks (Older Alert Domains + Official RBI `.bank.in` Domains)

`.bank.in` is the Reserve Bank of India's official domain exclusively for Indian banks. UPI Watch verifies both older domains and `.bank.in` alert addresses:

| Bank | Verified Sender Domains | Escalation Contact / Portal |
|---|---|---|
| **HDFC Bank** | `hdfcbank.net`, `hdfcbank.com`, `hdfcbank.bank.in`, `hdfc.bank.in` | `pnohdfcbank@hdfc.bank.in` · [hdfc.bank.in](https://www.hdfc.bank.in) |
| **ICICI Bank** | `icicibank.com`, `icici.bank.in`, `icicibank.bank.in` | `pno@icicibank.com` · [icici.bank.in/complaint](https://www.icici.bank.in/complaint) |
| **SBI** | `sbi.co.in` (incl. `alerts.sbi.co.in`), `sbi.bank.in` | `customercare@sbi.co.in` · [crcf.sbi.co.in](https://crcf.sbi.co.in/ccf/) |
| **Axis Bank** | `axisbank.com`, `axis.bank.in` | `nodal.officer@axis.bank.in` · [Axis Support](https://application.axis.bank.in/webforms/axis-support/index.aspx) |
| **Kotak Bank** | `kotak.com`, `kotak.bank.in`, `kotak811.bank.in` | `customersupport@kotak.bank.in` · [kotak.bank.in](https://www.kotak.bank.in) |
| **IDFC FIRST** | `idfcfirstbank.com`, `idfcfirst.bank.in` | `pno@idfcfirstbank.com` · [idfcfirstbank.com](https://www.idfcfirstbank.com) |
| **Federal Bank** | `federalbank.co.in`, `federal.bank.in` | `contact@federalbank.co.in` · [federalbank.co.in](https://www.federalbank.co.in) |
| **YES Bank** | `yesbank.in`, `yes.bank.in` | `yestouch@yesbank.in` · [yesbank.in](https://www.yesbank.in) |

---

## Plain-English Quick Glossary

- **Apps Script (`Code.gs`)**: Google's built-in automation tool inside Google Sheets. You paste the script once into your own Sheet; no third-party server ever sees your inbox.
- **UTR / UPI Ref No.**: The 12-digit transaction reference number printed in GPay, PhonePe, Paytm, and your bank alert email.
- **UPI ID (`VPA`)**: Virtual Payment Address (such as `name@oksbi` or `swiggy@axisbank`).
- **Person (`P2P`, `T+1`) vs. Merchant (`P2M`, `T+5`)**: RBI allows banks 1 calendar day to reverse a failed payment to a person, and 5 calendar days for a merchant payment.
- **Suo motu**: Automatically credited by the bank without requiring a customer complaint.
- **RBI Ombudsman CMS**: RBI's free official complaint portal ([cms.rbi.org.in](https://cms.rbi.org.in/)) if your bank does not resolve your grievance within 30 days.

---

## What It Does

### 1. Replaces Dead Sub-₹500 UPI SMS Alerts
- Parses verified bank UPI emails (debits, credits, failed-UPI reversals, merchant refunds, debited failures, and RBI compensation credits), ignoring OTPs, statements, and non-debit declines (such as wrong PIN or insufficient balance).
- Logs every rupee into a 4-tab Google Sheet (`Dashboard`, `Transactions`, `RBI Claims`, and `Unparsed` for verified bank emails whose template didn't match).
- Labels Gmail cleanly (`UPI-Watch`, `UPI-Watch/Sub-500`, `UPI-Watch/RBI-Claim-Due`, `UPI-Watch/Unparsed`, `UPI-Watch/Flag-Failed`). Turn on **Gmail mobile app label notifications** for `UPI-Watch/Sub-500` to get phone alerts with zero third-party push relays.
- Emails a rolling **9 PM IST daily summary** (tracks the last digest timestamp so 9 PM–midnight transactions are never missed, and highlights same-day failed alerts).
- Optional external phone push via **[ntfy.sh](https://ntfy.sh)** (UTF-8 JSON POST with optional Bearer token) or **Telegram Bot** (`UPI Watch → Send Test Push Notification`). When left blank in the web configurator, all `UrlFetchApp` code is stripped from your generated `Code.gs`.

### 2. Tracks RBI ₹100/Day Failed-UPI Reversals (`RBI/DPSS/2026-27/484`)
- **Resumable 90-day retroactive audit:** Matches explicit failed-UPI reversals and plain bank credits sharing an exact 12-digit UTR (supporting multi-UTR reversals and split/partial reversals) while separating normal merchant order returns (`REFUND`) so Amazon/Myntra returns never generate false complaints.
- **Accurate category & shortfall handling:** Recognizes Indian merchant handles (`@okbiz*`, `paytmqr`, `vyapar.`, `bharatpe`, `mswipe`, payment gateways) and flags inferred `T+2..T+5` P2P claims for confirmation; detects suo-motu underpayments (`PARTIAL_COMPENSATION_SHORTFALL`) and updates existing Gmail Drafts when overdue amounts grow.
- **Silent failure detection:** Flags identical `₹amount + UPI ID` debits within 5 minutes (different UTRs) as a `Possible Failed Retry`, plus per-row `Mark Failed` checkboxes in `Transactions`.
- **Auto-drafted escalation letters (never auto-sent):** Creates ready-to-review **Gmail Drafts** citing `RBI/DPSS/2026-27/484`, `DPSS.CO.PD No.629/02.01.014/2019-20`, your UTR, delay calendar days, statutory `₹100 × days` penalty, bank Nodal Officer contact, and `https://cms.rbi.org.in/`.

---

## 2-Minute Desktop Install (Zero Backend Servers)

> **Prerequisites:** (1) Setup requires a **laptop or desktop browser** (the Google Sheets phone app has no `Extensions → Apps Script` menu; on a phone, the web link opens directly on the RBI ₹100/day Calculator with a laptop handoff link). (2) Your bank alert emails must arrive in **Gmail**. (3) If signed into multiple Google accounts in Chrome, make sure `sheets.new` opens under the Gmail account that receives your bank alerts.

1. Open the [live setup guide](https://flick-23.github.io/upi-watch/), pick your banks, and copy your configured `Code.gs` (or copy [`dist/Code.gs`](dist/Code.gs) directly).
2. Open [sheets.new](https://sheets.new), rename it to **UPI Watch**, and click **Extensions → Apps Script**.
3. Delete the placeholder code, paste your `Code.gs`, and press **Ctrl+S** (**Cmd+S** on Mac).
4. Pick **`setup`** in the top function dropdown → click **Run** → approve permissions for your own Google account.
   - *Why Google shows "Google hasn't verified this app":* Because you own this private script and never submitted it to Google's public store. Click **Review permissions → choose your Gmail → Advanced → Go to Untitled project (unsafe) → Allow**. Only your own Google account receives access.
5. Wait for `Execution completed` in the bottom log (large 90-day inboxes resume automatically on subsequent 5-minute ticks with push muted), then refresh your Google Sheet tab to see the **UPI Watch** menu (`Sync Gmail Now`, `Recalculate RBI Claims & Draft Emails`, `Send Daily Digest Email Now`, `Run Diagnostics / Health Check`, `Send Test Push Notification`, `Run First-Time Setup & Install Triggers`, `Pause / Remove Background Triggers`).

**How to pause or uninstall anytime:** Click **UPI Watch → Pause / Remove Background Triggers** inside your Google Sheet, delete the Sheet if desired, and optionally revoke script access at [myaccount.google.com/permissions](https://myaccount.google.com/permissions).

*Power users (`clasp`):* Copy [`.clasp.json.example`](.clasp.json.example) to `.clasp.json` (git-ignored) and push `dist/` with least-privilege [`dist/appsscript.json`](dist/appsscript.json). Note that copy-pasting `Code.gs` into `sheets.new` does not use `dist/appsscript.json`; if you deploy with `clasp` and enable ntfy/Telegram push, add `"https://www.googleapis.com/auth/script.external_request"` to `oauthScopes`.

---

## Security & Quota Architecture

- **Timestamp-cursor Gmail polling (no grouped-thread loss):** Tracks `LAST_SYNC_EPOCH_SEC` (`after:<epoch - 600>`) + message-ID deduplication instead of thread-level `-label:` exclusion, so Gmail conversations grouping up to 100 identical HDFC/ICICI/Axis alert subjects never drop new payments. Unparsed verified bank emails are logged in the `Unparsed` tab instead of silently discarded.
- **Quota-safe execution:** Fetches all Gmail labels in 1 RPC (`getUserLabels()`), batches message reads (`getMessagesForThreads`), flushes rows to Sheets every 25 rows before advancing cursors, guards all entrypoints with `LockService`, and skips full-sheet reconciles on idle 5-minute ticks.
- **Browser privacy & CSP:** Deployed on GitHub Pages via [`.github/workflows/pages.yml`](.github/workflows/pages.yml). [`web/index.html`](web/index.html) enforces `<meta http-equiv="Content-Security-Policy" content="... connect-src 'none'; script-src 'self' ...">` so JavaScript cannot transmit pasted emails or config over the network (typography stylesheets load from `fonts.googleapis.com` / `fonts.gstatic.com` only).
- **Anti-spoofing & formula-injection defense:** Strips RFC 5322 quoted display names and parenthesized comments before extracting the sender address, rejects multi-address headers, restricts trusted bank subdomains to transactional prefixes, checks `Authentication-Results` for `dmarc=fail`/`dkim=fail`, and prefixes formula-leading `=`, `+`, `-`, `@`, `|` strings with `'\u200B` so both Google Sheets and exported Excel CSVs treat them as plain text.
- **UTF-8 byte-bounded `PropertiesService`:** Prunes `DRAFTED_CLAIMS` and `PUSHED_MSG_IDS` strictly below 7,500 UTF-8 bytes (oldest timestamps evicted first), staying well under Apps Script's 9,216-byte property limit.

---

## Repository Structure & Local Commands

```text
upi-watch/
├── src/
│   ├── core.js                # Zero-dep 8-bank parser, IST date math, RBI TAT engine & draft builder
│   ├── appsScriptAdapter.js   # Timestamp-cursor Gmail + Sheets automation, locking & Unparsed quarantine
│   └── demoFixtures.js        # Sample preview fixtures (bundled for web/tests only, omitted from Code.gs)
├── dist/
│   ├── Code.gs                # Single-file copy-pasteable Google Apps Script bundle
│   └── appsscript.json        # Least-privilege Apps Script V8 manifest (Asia/Kolkata, zero external_request)
├── web/
│   ├── index.html             # Guided 5-step Code.gs configurator, RBI ₹100/Day Calculator & offline tester
│   ├── styles.css             # Quiet stone-and-graphite responsive desktop + mobile UI
│   ├── app.js                 # Zero-inline-script client logic (strict CSP compliant)
│   ├── upi-watch-bundle.js    # Auto-generated browser core + fixtures + Code.gs template
│   ├── favicon.svg            # SVG favicon
│   └── og-card.png            # 1200×630 OpenGraph / X share card
├── scripts/
│   ├── build.mjs              # Builds dist/Code.gs + web/upi-watch-bundle.js, syntax-checks & syncs asset hashes
│   └── serve.mjs              # Local static preview server with strict CSP headers
├── tests/
│   ├── core.test.mjs          # Parser, anti-spoofing, footer guards, merchant refunds & RBI math tests
│   └── bundle.test.mjs        # Realistic mocked Apps Script VM, multi-message thread, backfill & web tests
└── .github/workflows/
    ├── ci.yml                 # PR verification (build + tests + bundle freshness)
    └── pages.yml              # Main branch verify + GitHub Pages deploy
```

Zero `npm install` needed (Node.js 20+ built-in test runner):

```bash
node scripts/build.mjs        # Build dist/Code.gs + web/upi-watch-bundle.js & sync asset hashes
node --test tests/*.test.mjs  # Run all unit, VM & web configurator tests
node scripts/serve.mjs        # Preview web/ locally with production CSP headers
```

---

## License

[MIT](LICENSE) — built by [@flick__23](https://x.com/flick__23).
