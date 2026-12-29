# UPI Watch (`v1.1.0`)

**Live Playground & 90-Sec Installer:** https://flick-23.github.io/upi-watch/

**HDFC Bank (Jan 1, 2027)** and **ICICI Bank (Jan 7, 2027)** stop sending SMS alerts for UPI payments of **₹500 or less**.

Two facts most people miss:
1. **Bank email alerts stay mandatory for every rupee** — down to ₹1.
2. Under the **RBI (Digital Payments – Customer Protection) Directions, 2026 (`RBI/DPSS/2026-27/484`, Dec 24, 2026)**, failed UPI debits must be auto-reversed within **T+1 calendar day (P2P)** or **T+5 calendar days (P2M)** — otherwise the bank must pay you **₹100/calendar day** *suo motu*.

**UPI Watch** is a single-file Google Apps Script ([`dist/Code.gs`](dist/Code.gs)) + zero-backend web playground ([`web/index.html`](web/index.html)) that runs **100% inside your own Google account** to solve both.

---

## Supported Banks (Legacy + Official RBI `.bank.in` Domains)

| Bank | Verified Sender Domains | Escalation Contact / Portal |
|---|---|---|
| **HDFC Bank** | `hdfcbank.net`, `hdfcbank.com`, `hdfcbank.bank.in`, `hdfc.bank.in` | `pnohdfcbank@hdfc.bank.in` · [hdfc.bank.in](https://www.hdfc.bank.in) |
| **ICICI Bank** | `icicibank.com`, `icici.bank.in`, `icicibank.bank.in` | `pno@icicibank.com` · [icici.bank.in/complaint](https://www.icici.bank.in/complaint) |
| **SBI** | `alerts.sbi.co.in`, `sbi.co.in`, `sbi.bank.in` | `customercare@sbi.co.in` · [crcf.sbi.co.in](https://crcf.sbi.co.in/ccf/) |
| **Axis Bank** | `axisbank.com`, `axis.bank.in` | `nodal.officer@axis.bank.in` · [Axis Support](https://application.axis.bank.in/webforms/axis-support/index.aspx) |
| **Kotak Bank** | `kotak.com`, `kotak.bank.in`, `kotak811.bank.in` | `customersupport@kotak.bank.in` · [kotak.bank.in](https://www.kotak.bank.in) |
| **IDFC FIRST** | `idfcfirstbank.com`, `idfcfirst.bank.in` | `pno@idfcfirstbank.com` · [idfcfirstbank.com](https://www.idfcfirstbank.com) |
| **Federal Bank** | `federalbank.co.in`, `federal.bank.in` | `contact@federalbank.co.in` · [federalbank.co.in](https://www.federalbank.co.in) |
| **YES Bank** | `yesbank.in`, `yes.bank.in` | `yestouch@yesbank.in` · [yesbank.in](https://www.yesbank.in) |

---

## What It Does

### 1. Replaces Dead Sub-₹500 UPI SMS Alerts
- Parses official bank UPI emails (debit, credit, reversal, failed, and RBI suo-motu penalty credits) with directional debit/credit anchoring and footer-date guards.
- Logs every rupee into a conditional-formatted 3-tab Google Sheet (`Dashboard`, `Transactions`, `RBI Claims`).
- Auto-labels Gmail (`UPI-Watch/Sub-500`, `All-Debits`, `Reversals`, `Possible-Retry`, `RBI-Claim-Due`).
- Sends a **9 PM IST daily digest email** summarizing sub-₹500 spend + actionable RBI claims.
- Optional instant phone push alerts via free **[ntfy.sh](https://ntfy.sh)** or **Telegram Bot** (`UPI Watch → Send Test Push Notification` verifies setup in 1 click).

### 2. Tracks RBI ₹100/Day Failed-UPI Reversals Automatically (`RBI/DPSS/2026-27/484`)
- **90-day retroactive audit on first run:** Matches both explicit reversal emails **and plain bank credits sharing an exact 12-digit UTR** back to original debits, calculates IST calendar-day delays past **T+1 (P2P)** or **T+5 (P2M)**, and skips claims where the bank already paid suo-motu compensation.
- **Silent failure detection:** Flags identical `₹amount + VPA` debits within 5 minutes (different UTRs) as a `Possible Failed Retry`, plus 1-click `Mark Failed` checkboxes in Sheets or Gmail label `UPI-Watch/Flag-Failed`.
- **Auto-drafted escalation letters (never auto-sent):** Creates ready-to-review **Gmail Drafts** citing `RBI/DPSS/2026-27/484`, `DPSS.CO.PD No.629/02.01.014/2019-20`, exact UTR, delay calendar days, statutory `₹100 × days` penalty, bank Nodal Officer/portal details, and RBI Integrated Ombudsman escalation (`https://cms.rbi.org.in/`).

---

## 90-Second Install (Zero Servers, 100% Private)

1. Open [sheets.new](https://sheets.new) → **Extensions → Apps Script**.
2. Delete the placeholder code, paste [`dist/Code.gs`](dist/Code.gs) (or generate a pre-configured copy in [`web/index.html`](web/index.html)), and press **Ctrl+S**.
3. Pick **`setup`** in the top function dropdown → click **Run** → approve permissions for your own Google account.
   - *First-time Apps Script note:* Because this is self-hosted under your own Google account, click **Review Permissions → Advanced → Go to Untitled project (unsafe) → Allow**.
4. Done — runs a paginated 90-day backfill, installs quota-safe 5-minute sync + 9 PM IST digest triggers, and adds the **UPI Watch** menu to your Google Sheet (including `Run Diagnostics`, `Send Test Push`, and `Load Safe Demo Data`).

*Power users (`clasp`):* Copy [`.clasp.json.example`](.clasp.json.example) to `.clasp.json` and push `dist/` (includes least-privilege [`dist/appsscript.json`](dist/appsscript.json)). If you do not use ntfy/Telegram push, you can even remove `script.external_request` from `dist/appsscript.json`.

---

## Production Security & Quota Hardening

- **Quota-safe Gmail polling:** Every processed thread is labeled `UPI-Watch/Synced` and excluded from future polls via `-label:"UPI-Watch/Synced"`, cutting daily Gmail API reads from ~43,000/day to **< 50/day**.
- **Time-budgeted pagination:** Backfills up to 500 threads/run with a 4-minute soft runtime guard (under GAS's 6-minute hard limit) and resumes automatically on the next 5-minute tick.
- **Zero-network browser guarantee:** `netlify.toml` enforces `Content-Security-Policy: ... connect-src 'none'; script-src 'self'` — the browser itself blocks the web playground from ever sending pasted bank emails over the network.
- **Anti-spoofing & formula-injection defense:** Enforces RFC 5322 angle-bracket sender extraction (defeating display-name spoofing like `"alerts@hdfcbank.net" <scammer@evil.com>`), verifies official bank domains, and neutralizes `=`, `+`, `-`, `@` spreadsheet/CSV injection on all untrusted strings.
- **Bounded Google `PropertiesService`:** Caps state maps at 150 entries and cross-checks the `RBI Claims` sheet so properties never hit GAS's 9 KB per-key quota.

---

## Repository Structure & Local Commands

```text
upi-watch/
├── src/
│   ├── core.js                # Zero-dep 8-bank parser, IST calendar math, RBI TAT engine & draft builder
│   └── appsScriptAdapter.js   # Quota-safe Gmail + Sheets automation, conditional formatting & diagnostics
├── dist/
│   ├── Code.gs                # Single-file copy-pasteable Google Apps Script bundle
│   └── appsscript.json        # Least-privilege Apps Script V8 manifest (Asia/Kolkata)
├── web/
│   ├── index.html             # Live Inbox Simulator, RBI ₹100/Day Calculator & 90-sec Code.gs Configurator
│   ├── styles.css             # Responsive desktop + mobile editorial UI
│   ├── app.js                 # Zero-inline-script client logic (strict CSP compliant)
│   ├── upi-watch-bundle.js    # Auto-generated browser core + Code.gs template
│   ├── favicon.svg            # Crisp SVG favicon
│   └── og-card.png            # 1200×630 OpenGraph / X share card
├── scripts/
│   ├── build.mjs              # Builds dist/Code.gs + web/upi-watch-bundle.js & syntax-verifies output
│   └── serve.mjs              # Local static preview server with production CSP headers
├── tests/
│   ├── core.test.mjs          # Multi-bank parser, anti-spoofing, IST TZ, UTR reversal & RBI math tests
│   └── bundle.test.mjs        # Full mocked Google Apps Script V8 VM runtime & quota-safety tests
├── .github/workflows/ci.yml   # GitHub Actions CI verifying build + tests + bundle freshness
└── netlify.toml               # Zero-config Netlify deploy with strict CSP & security headers
```

Zero `npm install` needed (Node.js 20+ built-in test runner):

```bash
node scripts/build.mjs        # Build dist/Code.gs + web/upi-watch-bundle.js
node --test tests/*.test.mjs  # Run all unit & Apps Script VM tests
node scripts/serve.mjs        # Preview web/ locally with production CSP headers
```

---

## License

[MIT](LICENSE) — built by [@flick__23](https://x.com/flick__23).
