// ============================================================================
// UPI WATCH — Single-File Google Apps Script (dist/Code.gs)
// Built by @flick__23 · MIT License · Runs 100% inside YOUR Google account
// Zero external servers · Zero third-party access to your Gmail
//
// Quick Install (90 seconds):
//  1. Open https://sheets.new -> Extensions -> Apps Script
//  2. Delete default code, paste this ENTIRE file, press Ctrl+S
//  3. Pick "setup" in the top toolbar dropdown -> click Run -> Authorize
//  4. Done! Syncs every 5 min, logs every <=₹500 UPI, & drafts RBI ₹100/day claims.
// ============================================================================

/**
 * ============================================================================
 * UPI WATCH — Production Gmail & Google Sheets Automation (Google Apps Script V8)
 * ============================================================================
 * Solves two problems in one tiny script that lives 100% inside YOUR Google account:
 *  1. Sub-₹500 UPI Alert Replacement: HDFC (Jan 1, 2027) & ICICI (Jan 7, 2027)
 *     stopped SMS alerts for UPI <= ₹500, but bank email alerts remain mandatory.
 *     Parses official bank emails (including .bank.in), logs every UPI rupee into
 *     Google Sheets, auto-labels Gmail, sends optional phone push (ntfy/Telegram),
 *     and emails a clean 9 PM IST daily digest.
 *  2. RBI ₹100/Day Failed-UPI Reversal Tracker (RBI/DPSS/2026-27/484, Dec 24, 2026):
 *     Reconciles reversals (including UTR-matched credits) against debits, flags
 *     possible failed-retry duplicates, tracks T+1 (P2P) and T+5 (P2M) calendar-day
 *     SLAs in IST, and automatically creates ready-to-review Gmail escalation drafts
 *     (NEVER auto-sends!).
 *
 * Production Hardening:
 *  - Quota-safe polling via `-label:"UPI-Watch/Synced"` (~1000x fewer Gmail reads/day)
 *  - Paginated backfill + 4-minute runtime budget guard (never hits GAS 6-min timeout)
 *  - Spreadsheet formula-injection sanitization on untrusted email strings
 *  - Bounded PropertiesService maps (< 9 KB Google quota limit)
 *  - Strict sender domain verification (rejects spoofed / lookalike bank domains)
 *  - Zero external HTTP requests unless NTFY_TOPIC or TELEGRAM_BOT_TOKEN is configured
 * ============================================================================
 */

/* global GmailApp, SpreadsheetApp, PropertiesService, ScriptApp, LockService, UrlFetchApp, Session, Logger, UpiWatchCore */

var CONFIG = {
  // Banks to monitor (covers legacy domains AND official RBI .bank.in domains)
  BANKS: ['HDFC', 'ICICI', 'SBI', 'AXIS', 'KOTAK', 'IDFC', 'FEDERAL', 'YES'],

  // Amount threshold (₹) where bank SMS alerts stop (HDFC & ICICI = ₹500)
  SUB_SMS_THRESHOLD_INR: 500,

  // Days of past bank emails to scan on initial setup (catches retroactive late reversals!)
  INITIAL_LOOKBACK_DAYS: 90,

  // Rolling window (days) scanned on each 5-minute incremental sync trigger
  INCREMENTAL_LOOKBACK_DAYS: 14,

  // Background poll frequency in minutes (valid GAS values: 1, 5, 10, 15, 30)
  POLL_INTERVAL_MINUTES: 5,

  // Daily sub-₹500 spend + RBI claims summary email hour in IST (0–23, or -1 to disable)
  DAILY_DIGEST_HOUR_IST: 21,

  // Auto-create ready-to-review Gmail Drafts for overdue/late failed UPI claims (NEVER auto-sends)
  AUTO_CREATE_RBI_GMAIL_DRAFTS: true,

  // Minutes window to flag identical amount + VPA debits as a "Possible Failed Retry"
  RETRY_SUSPECT_WINDOW_MINUTES: 5,

  // OPTIONAL: Instant phone push replacing dead SMS via free https://ntfy.sh app
  // Pick a hard-to-guess topic name (e.g. 'venki-upi-9f8a2c'), subscribe in the ntfy phone app.
  NTFY_TOPIC: '',
  NTFY_SERVER: 'https://ntfy.sh',
  PUSH_ONLY_SUB_500: true, // true = push only <= ₹500 (since >₹500 still gets SMS); false = push all debits

  // OPTIONAL: Instant Telegram push alerts (leave blank to disable)
  TELEGRAM_BOT_TOKEN: '',
  TELEGRAM_CHAT_ID: '',

  // OPTIONAL: Pre-fill your name & phone inside generated RBI claim Gmail Drafts
  CUSTOMER_NAME: '',
  REGISTERED_MOBILE: ''
};

var RUNTIME_LIMITS = {
  PAGE_SIZE: 100,
  MAX_PAGES_PER_RUN: 5, // up to 500 threads per run before gracefully pausing
  MAX_RUNTIME_MS: 240000, // 4-minute soft budget (GAS hard limit is 6 minutes)
  MAX_PROP_ENTRIES: 150 // keeps PropertiesService payloads well under 9 KB limit
};

var LABELS = {
  ROOT: 'UPI-Watch',
  SYNCED: 'UPI-Watch/Synced',
  SUB_500: 'UPI-Watch/Sub-500',
  DEBITS: 'UPI-Watch/All-Debits',
  REVERSALS: 'UPI-Watch/Reversals',
  RETRY_SUSPECT: 'UPI-Watch/Possible-Retry',
  FLAG_FAILED: 'UPI-Watch/Flag-Failed',
  FLAG_ACK: 'UPI-Watch/Flag-Ack',
  RBI_CLAIM_DUE: 'UPI-Watch/RBI-Claim-Due'
};

var PROP_KEYS = {
  SPREADSHEET_ID: 'UPI_WATCH_SPREADSHEET_ID',
  DRAFTED_CLAIMS: 'UPI_WATCH_DRAFTED_CLAIMS_JSON',
  PUSHED_MSG_IDS: 'UPI_WATCH_PUSHED_MSG_IDS_JSON',
  INITIALIZED: 'UPI_WATCH_INITIALIZED',
  LAST_SYNC_STATUS: 'UPI_WATCH_LAST_SYNC_STATUS'
};

var SHEETS = {
  DASHBOARD: 'Dashboard',
  TRANSACTIONS: 'Transactions',
  CLAIMS: 'RBI Claims'
};

var TXN_HEADERS = [
  'Timestamp (IST)',
  'Date (IST)',
  'Bank',
  'Type',
  'Amount (₹)',
  '<= ₹500?',
  'Account',
  'Counterparty',
  'VPA',
  'Category',
  'UTR / Ref',
  'Alert / Flag',
  'Mark Failed',
  'Email Link',
  'Message ID'
];

var CLAIM_HEADERS = [
  'Claim Key',
  'Txn Date (IST)',
  'Bank',
  'Amount (₹)',
  'Counterparty',
  'VPA',
  'UTR / Ref',
  'Category',
  'RBI TAT',
  'Deadline (IST)',
  'Reversal Date',
  'Delay (Days)',
  'RBI Penalty (₹)',
  'Suo-Motu Paid?',
  'Status',
  'Draft Created?',
  'Source'
];

/* ============================================================================
 * ONE-CLICK SETUP (First function so Apps Script defaults the Run dropdown to `setup`!)
 * ==========================================================================*/

/**
 * Run this ONCE after pasting Code.gs into Apps Script.
 * Creates Gmail labels, sets up the Google Sheet, runs your initial 90-day scan,
 * and installs the 5-minute sync + 9 PM IST daily digest triggers.
 */
function setup() {
  ensureGmailLabels_();
  var ss = getOrCreateSpreadsheet_();
  ensureSheetStructure_(ss);
  installTriggers_();

  var props = PropertiesService.getUserProperties();
  var isFirstRun = !props.getProperty(PROP_KEYS.INITIALIZED);
  props.setProperty(PROP_KEYS.INITIALIZED, new Date().toISOString());

  var summary = syncUpiAlertsInternal_(
    isFirstRun ? CONFIG.INITIAL_LOOKBACK_DAYS : CONFIG.INCREMENTAL_LOOKBACK_DAYS,
    true // suppress individual push spam during initial 90-day historical backfill
  );

  var msg =
    'UPI Watch v' + UpiWatchCore.VERSION + ' is live!\n\n' +
    'Google Sheet: ' + ss.getUrl() + '\n' +
    'Scanned: ' + summary.newCount + ' new UPI emails (' + summary.totalTransactions + ' total tracked)\n' +
    'Sub-₹' + CONFIG.SUB_SMS_THRESHOLD_INR + ' debits tracked: ' + summary.sub500DebitsCount +
    ' (' + UpiWatchCore.formatINR(summary.sub500DebitsAmount) + ')\n' +
    'Actionable RBI ₹100/day claims: ' + summary.actionableClaimsCount +
    ' (' + UpiWatchCore.formatINR(summary.totalCompensationOwed) + ' owed)\n' +
    (summary.pausedAtBudget ? '\nNote: Large inbox backfill paused safely at 4 min and will finish automatically on the next 5-min sync.\n' : '') +
    '\nBackground triggers installed: Sync every ' + CONFIG.POLL_INTERVAL_MINUTES + ' min' +
    (CONFIG.DAILY_DIGEST_HOUR_IST >= 0 ? ' + Daily Digest at ' + CONFIG.DAILY_DIGEST_HOUR_IST + ':00 IST.' : '.');

  Logger.log(msg);

  if (!SpreadsheetApp.getActiveSpreadsheet()) {
    var me = Session.getActiveUser().getEmail();
    if (me) {
      GmailApp.sendEmail(me, 'UPI Watch is ready — Your Ledger & RBI Tracker link', msg);
    }
  } else {
    try {
      SpreadsheetApp.getUi().alert('UPI Watch Setup Complete', msg, SpreadsheetApp.getUi().ButtonSet.OK);
    } catch (e) {
      // Non-UI invocation
    }
  }
}

function onOpen() {
  try {
    SpreadsheetApp.getUi()
      .createMenu('UPI Watch')
      .addItem('Sync Gmail Now', 'syncUpiAlerts')
      .addItem('Recalculate RBI Claims & Draft Emails', 'reconcileAndDraftClaims')
      .addItem('Send Daily Digest Email Now', 'sendDailyDigest')
      .addSeparator()
      .addItem('Run Diagnostics / Health Check', 'runDiagnostics')
      .addItem('Send Test Push Notification', 'sendTestPush')
      .addItem('Run First-Time Setup & Install Triggers', 'setup')
      .addSeparator()
      .addItem('Load Safe Demo Data (for testing / video)', 'seedDemoData')
      .addItem('Clear Demo Data', 'clearDemoData')
      .addItem('Pause / Remove Background Triggers', 'uninstallTriggers')
      .addToUi();
  } catch (err) {
    Logger.log('onOpen skipped (standalone context): ' + err);
  }
}

function onEdit(e) {
  try {
    if (!e || !e.range) return;
    var sheet = e.range.getSheet();
    if (!sheet || sheet.getName() !== SHEETS.TRANSACTIONS) return;
    var col = e.range.getColumn();
    if (e.range.getRow() >= 2 && (col === 10 || col === 13)) {
      e.source.toast(
        'Saved! Click "UPI Watch → Recalculate RBI Claims" now, or wait for the next 5-min auto-sync.',
        'UPI Watch',
        5
      );
    }
  } catch (err) {
    // Simple trigger best-effort toast only
  }
}

function runDiagnostics() {
  var triggers = ScriptApp.getProjectTriggers().map(function (t) {
    return t.getHandlerFunction();
  });
  var props = PropertiesService.getUserProperties();
  var ss = getOrCreateSpreadsheet_();
  var query = UpiWatchCore.buildGmailSearchQuery(CONFIG.BANKS, CONFIG.INCREMENTAL_LOOKBACK_DAYS, LABELS.SYNCED);
  var report = [
    'UPI Watch v' + UpiWatchCore.VERSION + ' Diagnostics',
    '----------------------------------------',
    'Spreadsheet: ' + ss.getUrl(),
    'Active Triggers: ' + (triggers.length ? triggers.join(', ') : 'NONE — run Setup!'),
    'Banks Monitored: ' + CONFIG.BANKS.join(', '),
    'Sub-SMS Threshold: ₹' + CONFIG.SUB_SMS_THRESHOLD_INR,
    'Push Channel: ' + (CONFIG.NTFY_TOPIC ? 'ntfy.sh (' + CONFIG.NTFY_TOPIC + ')' : (CONFIG.TELEGRAM_BOT_TOKEN && CONFIG.TELEGRAM_CHAT_ID ? 'Telegram' : 'Disabled (Email Digest + Sheet only)')),
    'Last Sync Status: ' + (props.getProperty(PROP_KEYS.LAST_SYNC_STATUS) || 'Not run yet'),
    'Incremental Gmail Query:\n' + query
  ].join('\n');

  Logger.log(report);
  try {
    SpreadsheetApp.getUi().alert('UPI Watch Diagnostics', report, SpreadsheetApp.getUi().ButtonSet.OK);
  } catch (e) {
    // Non-UI context
  }
  return report;
}

function sendTestPush() {
  if (!CONFIG.NTFY_TOPIC && !(CONFIG.TELEGRAM_BOT_TOKEN && CONFIG.TELEGRAM_CHAT_ID)) {
    var noCfg = 'No push channel configured yet. Set NTFY_TOPIC or TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID in CONFIG inside Code.gs.';
    Logger.log(noCfg);
    try {
      SpreadsheetApp.getUi().alert('UPI Watch Push Test', noCfg, SpreadsheetApp.getUi().ButtonSet.OK);
    } catch (e) {}
    return false;
  }
  sendPushMessage_(
    'UPI Watch Test Alert',
    'Push alerts are working! Sub-₹' + CONFIG.SUB_SMS_THRESHOLD_INR + ' UPI debits & RBI ₹100/day claims will land here.'
  );
  return true;
}

function uninstallTriggers() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    var fn = triggers[i].getHandlerFunction();
    if (fn === 'syncUpiAlerts' || fn === 'sendDailyDigest') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  Logger.log('Removed UPI Watch triggers.');
}

function installTriggers_() {
  uninstallTriggers();

  var mins = CONFIG.POLL_INTERVAL_MINUTES || 5;
  if ([1, 5, 10, 15, 30].indexOf(mins) === -1) mins = 5;

  ScriptApp.newTrigger('syncUpiAlerts')
    .timeBased()
    .everyMinutes(mins)
    .create();

  if (
    typeof CONFIG.DAILY_DIGEST_HOUR_IST === 'number' &&
    CONFIG.DAILY_DIGEST_HOUR_IST >= 0 &&
    CONFIG.DAILY_DIGEST_HOUR_IST <= 23
  ) {
    ScriptApp.newTrigger('sendDailyDigest')
      .timeBased()
      .inTimezone('Asia/Kolkata')
      .atHour(CONFIG.DAILY_DIGEST_HOUR_IST)
      .everyDays(1)
      .create();
  }
}

/* ============================================================================
 * MAIN QUOTA-SAFE SYNC & RECONCILIATION LOOP
 * ==========================================================================*/

function syncUpiAlerts() {
  return syncUpiAlertsInternal_(CONFIG.INCREMENTAL_LOOKBACK_DAYS, false);
}

function syncUpiAlertsInternal_(lookbackDays, suppressPush) {
  var startedMs = Date.now();
  var lock = LockService.getUserLock();
  if (!lock.tryLock(25000)) {
    Logger.log('Another UPI Watch sync is already running; skipping.');
    return {
      newCount: 0,
      totalTransactions: 0,
      sub500DebitsCount: 0,
      sub500DebitsAmount: 0,
      actionableClaimsCount: 0,
      totalCompensationOwed: 0,
      pausedAtBudget: false
    };
  }

  try {
    var labels = ensureGmailLabels_();
    var ss = getOrCreateSpreadsheet_();
    ensureSheetStructure_(ss);

    var txnSheet = ss.getSheetByName(SHEETS.TRANSACTIONS);
    var existingMap = readExistingTransactionsMap_(txnSheet);
    var flagLabelName = LABELS.FLAG_FAILED;

    // 1. Quota-safe search: exclude already-synced threads (`-label:"UPI-Watch/Synced"`)
    var query = UpiWatchCore.buildGmailSearchQuery(CONFIG.BANKS, lookbackDays, LABELS.SYNCED);
    var seenThreadIds = {};
    var allThreads = [];
    var pausedAtBudget = false;

    for (var page = 0; page < RUNTIME_LIMITS.MAX_PAGES_PER_RUN; page++) {
      if (Date.now() - startedMs > RUNTIME_LIMITS.MAX_RUNTIME_MS) {
        pausedAtBudget = true;
        break;
      }
      var batch = GmailApp.search(query, page * RUNTIME_LIMITS.PAGE_SIZE, RUNTIME_LIMITS.PAGE_SIZE);
      if (!batch || !batch.length) break;
      for (var b = 0; b < batch.length; b++) {
        var tid = batch[b].getId();
        if (!seenThreadIds[tid]) {
          seenThreadIds[tid] = true;
          allThreads.push(batch[b]);
        }
      }
      if (batch.length < RUNTIME_LIMITS.PAGE_SIZE) break;
    }

    // Also pull newly user-flagged threads (`label:"UPI-Watch/Flag-Failed" -label:"UPI-Watch/Flag-Ack"`)
    var flaggedThreads = GmailApp.search(
      'label:"' + flagLabelName + '" -label:"' + LABELS.FLAG_ACK + '"',
      0,
      50
    );
    for (var f = 0; f < flaggedThreads.length; f++) {
      var ftid = flaggedThreads[f].getId();
      if (!seenThreadIds[ftid]) {
        seenThreadIds[ftid] = true;
        allThreads.push(flaggedThreads[f]);
      }
    }

    var newRows = [];
    var newlyParsed = [];
    var messageIdToThread = {};

    for (var i = 0; i < allThreads.length; i++) {
      if (Date.now() - startedMs > RUNTIME_LIMITS.MAX_RUNTIME_MS) {
        pausedAtBudget = true;
        break;
      }

      var thread = allThreads[i];
      var threadLabels = thread.getLabels().map(function (l) {
        return l.getName();
      });
      var isThreadFlaggedFailed = threadLabels.indexOf(flagLabelName) !== -1;
      var messages = thread.getMessages();

      for (var j = 0; j < messages.length; j++) {
        var msg = messages[j];
        var msgId = msg.getId();
        messageIdToThread[msgId] = thread;

        if (existingMap[msgId]) {
          if (isThreadFlaggedFailed && !existingMap[msgId].userFlaggedFailed) {
            txnSheet.getRange(existingMap[msgId].rowIndex, 13).setValue(true);
            existingMap[msgId].userFlaggedFailed = true;
          }
          continue;
        }

        var parsed = UpiWatchCore.parseUpiEmail(
          {
            messageId: msgId,
            threadId: thread.getId(),
            from: msg.getFrom(),
            subject: msg.getSubject(),
            body: msg.getPlainBody() || msg.getBody(),
            date: msg.getDate(),
            userFlaggedFailed: isThreadFlaggedFailed
          },
          {
            subSmsThreshold: CONFIG.SUB_SMS_THRESHOLD_INR,
            allowUnverifiedSender: false
          }
        );

        if (!parsed) continue;

        thread.addLabel(labels.ROOT);
        if (parsed.type === 'DEBIT' || parsed.type === 'FAILED') {
          thread.addLabel(labels.DEBITS);
          if (parsed.isSub500) {
            thread.addLabel(labels.SUB_500);
          }
        } else if (parsed.type === 'REVERSAL') {
          thread.addLabel(labels.REVERSALS);
        }

        var gmailLink = 'https://mail.google.com/mail/u/0/#inbox/' + msgId;
        newRows.push([
          parsed.timestampIST,
          parsed.txnDateIST,
          UpiWatchCore.sanitizeSheetText(parsed.bankId),
          parsed.type,
          parsed.amount,
          parsed.isSub500 ? 'YES' : 'NO',
          parsed.accountLast4 ? 'XX' + parsed.accountLast4 : '',
          UpiWatchCore.sanitizeSheetText(parsed.counterparty),
          UpiWatchCore.sanitizeSheetText(parsed.vpa),
          parsed.category,
          parsed.utr ? "'" + parsed.utr : '',
          '',
          Boolean(parsed.userFlaggedFailed),
          '=HYPERLINK("' + gmailLink + '", "Open")',
          msgId
        ]);
        existingMap[msgId] = { rowIndex: -1, userFlaggedFailed: Boolean(parsed.userFlaggedFailed) };
        newlyParsed.push(parsed);
      }

      // Mark thread synced so future 5-min triggers skip re-reading it (quota safety!)
      thread.addLabel(labels.SYNCED);
      if (isThreadFlaggedFailed) {
        thread.addLabel(labels.FLAG_ACK);
      }
    }

    if (newRows.length > 0) {
      var startRow = txnSheet.getLastRow() + 1;
      txnSheet.getRange(startRow, 1, newRows.length, TXN_HEADERS.length).setValues(newRows);
      formatTransactionRows_(txnSheet, startRow, newRows.length);
    }

    // 2. Reconcile ALL transactions in the sheet (handles manual checkboxes, P2P/P2M edits, & UTR credit reversals)
    var analysis = reconcileAndDraftClaimsInternal_(ss, labels, messageIdToThread);

    // 3. Push notifications for newly discovered transactions (optional ntfy.sh / Telegram)
    if (!suppressPush && newlyParsed.length > 0) {
      dispatchPushAlerts_(newlyParsed);
    }

    var statusLine =
      UpiWatchCore.toISTTimestampString(new Date()) +
      ' · +' + newRows.length + ' new · ' + analysis.summary.totalTransactions + ' total' +
      (pausedAtBudget ? ' (paused at 4m budget, resumes next tick)' : ' (OK)');
    PropertiesService.getUserProperties().setProperty(PROP_KEYS.LAST_SYNC_STATUS, statusLine);

    return Object.assign({ newCount: newRows.length, pausedAtBudget: pausedAtBudget }, analysis.summary);
  } finally {
    lock.releaseLock();
  }
}

/**
 * Re-reads Transactions tab (respecting any manual `Mark Failed` checkbox ticks or `P2P`/`P2M` edits),
 * recomputes RBI ₹100/day deadlines & penalties, updates `RBI Claims` tab, and creates Gmail Drafts.
 */
function reconcileAndDraftClaims() {
  var labels = ensureGmailLabels_();
  var ss = getOrCreateSpreadsheet_();
  ensureSheetStructure_(ss);
  return reconcileAndDraftClaimsInternal_(ss, labels, {});
}

function reconcileAndDraftClaimsInternal_(ss, labels, messageIdToThread) {
  var txnSheet = ss.getSheetByName(SHEETS.TRANSACTIONS);
  var claimSheet = ss.getSheetByName(SHEETS.CLAIMS);
  var lastRow = txnSheet.getLastRow();

  if (lastRow < 2) {
    updateDashboardMeta_(ss, 0);
    return {
      summary: {
        totalTransactions: 0,
        sub500DebitsCount: 0,
        sub500DebitsAmount: 0,
        actionableClaimsCount: 0,
        totalCompensationOwed: 0
      },
      claims: []
    };
  }

  var values = txnSheet.getRange(2, 1, lastRow - 1, TXN_HEADERS.length).getValues();
  var txns = [];

  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    if (!row[1] && !row[4]) continue;
    var tsStr = String(row[0] || '');
    var isoGuess = tsStr.replace(' IST', '').replace(' ', 'T') + '+05:30';
    var tsMs = Date.parse(isoGuess);
    if (isNaN(tsMs)) {
      tsMs = Date.parse(String(row[1]) + 'T12:00:00+05:30') || Date.now();
    }

    txns.push({
      _sheetRow: i + 2,
      timestampIST: tsStr,
      timestampMs: tsMs,
      txnDateIST: UpiWatchCore.toISTDateString(row[1]),
      bankId: String(row[2] || 'OTHER').replace(/^'/, ''),
      bankName: (UpiWatchCore.BANKS[String(row[2]).replace(/^'/, '')] || UpiWatchCore.BANKS.OTHER).name,
      type: String(row[3] || 'DEBIT'),
      amount: Number(row[4]) || 0,
      isSub500: Number(row[4]) <= CONFIG.SUB_SMS_THRESHOLD_INR,
      accountLast4: String(row[6] || '').replace(/^XX/i, ''),
      counterparty: String(row[7] || '').replace(/^'/, ''),
      vpa: String(row[8] || '').replace(/^'/, ''),
      category: String(row[9] || 'P2P') === 'P2M' ? 'P2M' : 'P2P',
      utr: String(row[10] || '').replace(/^'/, '').trim(),
      userFlaggedFailed: row[12] === true || String(row[12]).toUpperCase() === 'TRUE',
      messageId: String(row[14] || '')
    });
  }

  var analysis = UpiWatchCore.analyzeTransactions(txns, {
    asOfDateIST: UpiWatchCore.toISTDateString(new Date()),
    retryWindowMinutes: CONFIG.RETRY_SUSPECT_WINDOW_MINUTES,
    subSmsThreshold: CONFIG.SUB_SMS_THRESHOLD_INR
  });

  // Update the "Alert / Flag" column (col 12) in Transactions tab
  var flagUpdates = [];
  for (var r = 0; r < values.length; r++) {
    flagUpdates.push(['']);
  }

  for (var j = 0; j < analysis.transactions.length; j++) {
    var t = analysis.transactions[j];
    var flagText = '';
    if (t.rbiStatus === 'CLAIM_DUE_LATE_REVERSAL') {
      flagText = 'RBI CLAIM DUE (LATE REVERSAL)';
    } else if (t.rbiStatus === 'OVERDUE_UNREVERSED') {
      flagText = 'RBI OVERDUE (₹100/DAY ACCRUING)';
    } else if (t.rbiStatus === 'WITHIN_TAT_WATCHING') {
      flagText = 'FAILED — WATCHING RBI TAT';
    } else if (t.rbiStatus === 'REVERSED_ON_TIME') {
      flagText = 'Reversed within TAT';
    } else if (t.rbiStatus === 'COMPENSATION_PAID') {
      flagText = 'RBI Penalty Paid';
    } else if (t.inferredReversal) {
      flagText = 'Auto-matched as UTR reversal';
    } else if (t.possibleRetry) {
      flagText = 'Possible Failed Retry (check!)';
      if (labels && labels.RETRY_SUSPECT && t.messageId && messageIdToThread[t.messageId]) {
        messageIdToThread[t.messageId].addLabel(labels.RETRY_SUSPECT);
      }
    }
    if (t._sheetRow && t._sheetRow - 2 >= 0 && t._sheetRow - 2 < flagUpdates.length) {
      flagUpdates[t._sheetRow - 2] = [flagText];
    }
  }
  txnSheet.getRange(2, 12, flagUpdates.length, 1).setValues(flagUpdates);

  // Sync RBI Claims tab + auto-create Gmail Drafts for actionable claims (idempotently across sheet + props)
  var props = PropertiesService.getUserProperties();
  var draftedMap = safeJsonParse_(props.getProperty(PROP_KEYS.DRAFTED_CLAIMS), {});
  var existingSheetDrafts = readExistingDraftedClaimsFromSheet_(claimSheet);
  var claimRows = [];

  for (var c = 0; c < analysis.claims.length; c++) {
    var claim = analysis.claims[c];
    var isActionable =
      claim.status === 'CLAIM_DUE_LATE_REVERSAL' || claim.status === 'OVERDUE_UNREVERSED';
    var isDemo = String(claim.messageId || '').indexOf('demo-') === 0;
    var alreadyDrafted = Boolean(draftedMap[claim.claimKey] || existingSheetDrafts[claim.claimKey]);

    if (isActionable && CONFIG.AUTO_CREATE_RBI_GMAIL_DRAFTS && !isDemo && !alreadyDrafted) {
      var draftSpec = UpiWatchCore.buildRbiClaimDraft(claim, {
        customerName: CONFIG.CUSTOMER_NAME,
        registeredMobile: CONFIG.REGISTERED_MOBILE
      });
      GmailApp.createDraft(draftSpec.to || '', draftSpec.subject, draftSpec.body);
      draftedMap[claim.claimKey] = UpiWatchCore.toISTTimestampString(new Date());
      alreadyDrafted = true;

      if (labels && labels.RBI_CLAIM_DUE && claim.messageId && messageIdToThread[claim.messageId]) {
        messageIdToThread[claim.messageId].addLabel(labels.RBI_CLAIM_DUE);
      }
      sendPushMessage_(
        'RBI Claim Ready: ' + UpiWatchCore.formatINR(claim.compensationDue),
        claim.bankName +
          ' delayed failed UPI (' + UpiWatchCore.formatINR(claim.amount) +
          ', UTR ' + (claim.utr || 'N/A') + ') by ' + claim.delayDays + 'd past ' + claim.tatLabel +
          '. Gmail Draft created for review.'
      );
    }

    claimRows.push([
      claim.claimKey,
      claim.txnDateIST,
      UpiWatchCore.sanitizeSheetText(claim.bankId),
      claim.amount,
      UpiWatchCore.sanitizeSheetText(claim.counterparty),
      UpiWatchCore.sanitizeSheetText(claim.vpa),
      claim.utr ? "'" + claim.utr : '',
      claim.category,
      claim.tatLabel,
      claim.deadlineIST,
      claim.reversalDateIST || 'PENDING',
      claim.delayDays,
      claim.compensationDue,
      claim.suoMotuPaid ? 'YES' : 'NO',
      claim.status,
      alreadyDrafted ? 'Draft in Gmail' : isDemo ? 'Demo only' : '—',
      claim.source
    ]);
  }

  props.setProperty(PROP_KEYS.DRAFTED_CLAIMS, JSON.stringify(pruneMap_(draftedMap, RUNTIME_LIMITS.MAX_PROP_ENTRIES)));

  if (claimSheet.getLastRow() > 1) {
    claimSheet.getRange(2, 1, claimSheet.getLastRow() - 1, CLAIM_HEADERS.length).clearContent();
  }
  if (claimRows.length > 0) {
    claimSheet.getRange(2, 1, claimRows.length, CLAIM_HEADERS.length).setValues(claimRows);
    claimSheet.getRange(2, 4, claimRows.length, 1).setNumberFormat('₹#,##0.00');
    claimSheet.getRange(2, 13, claimRows.length, 1).setNumberFormat('₹#,##0');
  }

  updateDashboardMeta_(ss, analysis.summary.retrySuspectCount);
  return analysis;
}

/* ============================================================================
 * DAILY 9 PM IST SUMMARY EMAIL & OPTIONAL PUSH ALERTS (ntfy.sh / Telegram)
 * ==========================================================================*/

function sendDailyDigest() {
  var ss = getOrCreateSpreadsheet_();
  ensureSheetStructure_(ss);
  var analysis = reconcileAndDraftClaims();
  var todayIST = UpiWatchCore.toISTDateString(new Date());

  var todaySub500 = analysis.transactions.filter(function (t) {
    return t.type === 'DEBIT' && t.txnDateIST === todayIST && t.isSub500;
  });
  var retrySuspects = analysis.transactions.filter(function (t) {
    return t.possibleRetry && t.txnDateIST === todayIST;
  });
  var actionable = analysis.actionableClaims;

  if (todaySub500.length === 0 && retrySuspects.length === 0 && actionable.length === 0) {
    Logger.log('Daily digest skipped: ₹0 sub-500 debits today and 0 RBI claims due.');
    return;
  }

  var me = Session.getActiveUser().getEmail();
  if (!me) return;

  var todayTotal = todaySub500.reduce(function (s, t) {
    return s + t.amount;
  }, 0);

  var subject =
    'UPI Watch (' + todayIST + '): ' +
    todaySub500.length + ' sub-₹' + CONFIG.SUB_SMS_THRESHOLD_INR + ' txns (' +
    UpiWatchCore.formatINR(todayTotal) + ')' +
    (actionable.length > 0
      ? ' · ' + UpiWatchCore.formatINR(analysis.summary.totalCompensationOwed) + ' RBI claim due'
      : '');

  var rowsHtml = todaySub500
    .map(function (t) {
      return (
        '<tr>' +
        '<td style="padding:6px 10px;border-bottom:1px solid #e6e0d4;">' + escapeHtml_(t.timestampIST.slice(11, 16)) + '</td>' +
        '<td style="padding:6px 10px;border-bottom:1px solid #e6e0d4;">' + escapeHtml_(t.bankId) + '</td>' +
        '<td style="padding:6px 10px;border-bottom:1px solid #e6e0d4;">' + escapeHtml_(t.counterparty) + '</td>' +
        '<td style="padding:6px 10px;border-bottom:1px solid #e6e0d4;font-weight:700;text-align:right;">' + escapeHtml_(UpiWatchCore.formatINR(t.amount)) + '</td>' +
        '</tr>'
      );
    })
    .join('');

  var claimsHtml = actionable
    .map(function (c) {
      return (
        '<li style="margin-bottom:6px;"><strong>' + escapeHtml_(c.bankName) + '</strong> — ' +
        escapeHtml_(UpiWatchCore.formatINR(c.amount)) + ' (' + escapeHtml_(c.counterparty) + ', UTR ' +
        escapeHtml_(c.utr || 'N/A') + ') delayed <strong>' + c.delayDays + ' days</strong> past ' +
        escapeHtml_(c.tatLabel) + ' &rarr; <strong style="color:#b42318;">' +
        escapeHtml_(UpiWatchCore.formatINR(c.compensationDue)) + ' owed</strong> (Draft ready in Gmail Drafts)</li>'
      );
    })
    .join('');

  var retryHtml = retrySuspects.length
    ? '<p style="background:#fff7ed;border-left:3px solid #d97706;padding:10px 12px;"><strong>Possible Failed-Retry Detected Today (' +
      retrySuspects.length +
      '):</strong> You paid the exact same amount to the same VPA within ' +
      CONFIG.RETRY_SUSPECT_WINDOW_MINUTES +
      ' minutes. Check the Transactions sheet and tick <code>Mark Failed</code> if the first payment failed.</p>'
    : '';

  var htmlBody =
    '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;max-width:600px;color:#18181b;line-height:1.5;">' +
    '<h2 style="margin:0 0 6px;">UPI Watch · Daily Sub-₹' + CONFIG.SUB_SMS_THRESHOLD_INR + ' Digest</h2>' +
    '<p style="margin:0 0 16px;color:#52525b;">' + todayIST + ' (IST) — Catching every rupee bank SMS no longer sends.</p>' +
    '<div style="background:#f6f2ea;padding:14px 16px;border-radius:8px;margin-bottom:16px;">' +
    '<strong>Today (&le; ₹' + CONFIG.SUB_SMS_THRESHOLD_INR + '):</strong> ' + todaySub500.length + ' payments totaling <strong>' + UpiWatchCore.formatINR(todayTotal) + '</strong><br>' +
    '<strong>Actionable RBI ₹100/day Claims:</strong> ' + actionable.length + ' (' + UpiWatchCore.formatINR(analysis.summary.totalCompensationOwed) + ' owed)' +
    '</div>' +
    retryHtml +
    (todaySub500.length
      ? '<table style="width:100%;border-collapse:collapse;font-size:14px;margin-bottom:16px;">' +
        '<thead><tr style="text-align:left;background:#18181b;color:#fff;">' +
        '<th style="padding:7px 10px;">Time</th><th style="padding:7px 10px;">Bank</th><th style="padding:7px 10px;">Paid To</th><th style="padding:7px 10px;text-align:right;">Amount</th>' +
        '</tr></thead><tbody>' + rowsHtml + '</tbody></table>'
      : '') +
    (actionable.length
      ? '<h3 style="margin:12px 0 6px;color:#b42318;">RBI ₹100/Day Claims (RBI/DPSS/2026-27/484)</h3><ul style="padding-left:18px;">' + claimsHtml + '</ul>'
      : '') +
    '<p style="margin-top:16px;"><a href="' + ss.getUrl() + '" style="display:inline-block;background:#18181b;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none;font-weight:600;">Open UPI Watch Sheet</a></p>' +
    '</div>';

  GmailApp.sendEmail(me, subject, 'Open HTML view to see your UPI Watch daily digest: ' + ss.getUrl(), {
    htmlBody: htmlBody
  });
}

function dispatchPushAlerts_(newlyParsed) {
  if (!CONFIG.NTFY_TOPIC && !(CONFIG.TELEGRAM_BOT_TOKEN && CONFIG.TELEGRAM_CHAT_ID)) {
    return;
  }
  var props = PropertiesService.getUserProperties();
  var pushed = safeJsonParse_(props.getProperty(PROP_KEYS.PUSHED_MSG_IDS), {});

  for (var i = 0; i < newlyParsed.length; i++) {
    var t = newlyParsed[i];
    if (pushed[t.messageId]) continue;
    if (t.type !== 'DEBIT' && t.type !== 'FAILED' && t.type !== 'REVERSAL') continue;
    if (t.type === 'DEBIT' && CONFIG.PUSH_ONLY_SUB_500 && !t.isSub500) continue;

    var title =
      t.type === 'FAILED'
        ? 'Failed UPI: ' + UpiWatchCore.formatINR(t.amount)
        : t.type === 'REVERSAL'
          ? 'UPI Reversed: ' + UpiWatchCore.formatINR(t.amount)
          : (t.isSub500 ? 'UPI <=₹' + CONFIG.SUB_SMS_THRESHOLD_INR + ': ' : 'UPI Debit: ') +
            UpiWatchCore.formatINR(t.amount);

    var body =
      t.bankId + ' XX' + (t.accountLast4 || '----') + ' · ' + t.counterparty +
      (t.utr ? ' · UTR ' + t.utr : '') + ' · ' + t.timestampIST;

    sendPushMessage_(title, body);
    pushed[t.messageId] = Date.now();
  }

  props.setProperty(PROP_KEYS.PUSHED_MSG_IDS, JSON.stringify(pruneMap_(pushed, RUNTIME_LIMITS.MAX_PROP_ENTRIES)));
}

function sendPushMessage_(title, body) {
  if (CONFIG.NTFY_TOPIC) {
    try {
      var url =
        String(CONFIG.NTFY_SERVER || 'https://ntfy.sh').replace(/\/+$/, '') +
        '/' +
        encodeURIComponent(CONFIG.NTFY_TOPIC);
      UrlFetchApp.fetch(url, {
        method: 'post',
        payload: body,
        headers: {
          Title: title,
          Tags: 'money_with_wings'
        },
        muteHttpExceptions: true
      });
    } catch (e) {
      Logger.log('ntfy push failed: ' + e);
    }
  }

  if (CONFIG.TELEGRAM_BOT_TOKEN && CONFIG.TELEGRAM_CHAT_ID) {
    try {
      var tgUrl = 'https://api.telegram.org/bot' + CONFIG.TELEGRAM_BOT_TOKEN + '/sendMessage';
      UrlFetchApp.fetch(tgUrl, {
        method: 'post',
        contentType: 'application/json',
        payload: JSON.stringify({
          chat_id: CONFIG.TELEGRAM_CHAT_ID,
          text: title + '\n' + body
        }),
        muteHttpExceptions: true
      });
    } catch (e) {
      Logger.log('Telegram push failed: ' + e);
    }
  }
}

/* ============================================================================
 * SAFE DEMO MODE (For Screen-Recording / Testing Without Exposing Real Bank Data)
 * ==========================================================================*/

function seedDemoData() {
  var ss = getOrCreateSpreadsheet_();
  ensureSheetStructure_(ss);
  var txnSheet = ss.getSheetByName(SHEETS.TRANSACTIONS);
  var existingMap = readExistingTransactionsMap_(txnSheet);
  var demoEmails = UpiWatchCore.getDemoEmails(UpiWatchCore.toISTDateString(new Date()));
  var rows = [];

  for (var i = 0; i < demoEmails.length; i++) {
    var em = demoEmails[i];
    if (existingMap[em.messageId]) continue;
    var p = UpiWatchCore.parseUpiEmail(em, {
      subSmsThreshold: CONFIG.SUB_SMS_THRESHOLD_INR,
      allowUnverifiedSender: false
    });
    if (!p) continue;
    rows.push([
      p.timestampIST,
      p.txnDateIST,
      UpiWatchCore.sanitizeSheetText(p.bankId),
      p.type,
      p.amount,
      p.isSub500 ? 'YES' : 'NO',
      p.accountLast4 ? 'XX' + p.accountLast4 : '',
      UpiWatchCore.sanitizeSheetText(p.counterparty),
      UpiWatchCore.sanitizeSheetText(p.vpa),
      p.category,
      p.utr ? "'" + p.utr : '',
      '',
      false,
      'Demo Fixture',
      p.messageId
    ]);
  }

  if (rows.length > 0) {
    var startRow = txnSheet.getLastRow() + 1;
    txnSheet.getRange(startRow, 1, rows.length, TXN_HEADERS.length).setValues(rows);
    formatTransactionRows_(txnSheet, startRow, rows.length);
  }

  reconcileAndDraftClaims();
}

function clearDemoData() {
  var ss = getOrCreateSpreadsheet_();
  var txnSheet = ss.getSheetByName(SHEETS.TRANSACTIONS);
  if (!txnSheet || txnSheet.getLastRow() < 2) return;

  var ids = txnSheet.getRange(2, 15, txnSheet.getLastRow() - 1, 1).getValues();
  for (var i = ids.length - 1; i >= 0; i--) {
    if (String(ids[i][0]).indexOf('demo-') === 0) {
      txnSheet.deleteRow(i + 2);
    }
  }
  reconcileAndDraftClaims();
}

/* ============================================================================
 * SPREADSHEET, CONDITIONAL FORMATTING & GMAIL HELPERS
 * ==========================================================================*/

function ensureGmailLabels_() {
  var out = {};
  var keys = Object.keys(LABELS);
  for (var i = 0; i < keys.length; i++) {
    var name = LABELS[keys[i]];
    out[keys[i]] = GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
  }
  return out;
}

function getOrCreateSpreadsheet_() {
  var active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) return active;

  var props = PropertiesService.getUserProperties();
  var savedId = props.getProperty(PROP_KEYS.SPREADSHEET_ID);
  if (savedId) {
    try {
      return SpreadsheetApp.openById(savedId);
    } catch (e) {
      Logger.log('Saved spreadsheet unreachable; creating a new one.');
    }
  }

  var ss = SpreadsheetApp.create('UPI Watch — Sub-₹500 Alerts & RBI ₹100/day Tracker');
  props.setProperty(PROP_KEYS.SPREADSHEET_ID, ss.getId());
  return ss;
}

function ensureSheetStructure_(ss) {
  var dash = ss.getSheetByName(SHEETS.DASHBOARD);
  if (!dash) {
    var first = ss.getSheets()[0];
    dash = first && first.getLastRow() === 0 ? first.setName(SHEETS.DASHBOARD) : ss.insertSheet(SHEETS.DASHBOARD, 0);
    buildDashboardSheet_(dash);
  }

  var txns = ss.getSheetByName(SHEETS.TRANSACTIONS);
  if (!txns) {
    txns = ss.insertSheet(SHEETS.TRANSACTIONS);
    txns.getRange(1, 1, 1, TXN_HEADERS.length).setValues([TXN_HEADERS]);
    styleHeaderRow_(txns, TXN_HEADERS.length, '#18181b');
    txns.setFrozenRows(1);
    txns.setColumnWidths(1, 15, 130);
    txns.setColumnWidth(8, 200);
    txns.setColumnWidth(9, 200);
    txns.setColumnWidth(12, 230);
    txns.hideColumns(15);
    applyTransactionsConditionalFormatting_(txns);
  }

  var claims = ss.getSheetByName(SHEETS.CLAIMS);
  if (!claims) {
    claims = ss.insertSheet(SHEETS.CLAIMS);
    claims.getRange(1, 1, 1, CLAIM_HEADERS.length).setValues([CLAIM_HEADERS]);
    styleHeaderRow_(claims, CLAIM_HEADERS.length, '#991b1b');
    claims.setFrozenRows(1);
    claims.setColumnWidths(1, 17, 125);
    claims.setColumnWidth(5, 180);
    claims.setColumnWidth(15, 195);
    claims.hideColumns(1);
    applyClaimsConditionalFormatting_(claims);
  }
}

function applyTransactionsConditionalFormatting_(sheet) {
  try {
    if (typeof SpreadsheetApp.newConditionalFormatRule !== 'function') return;
    var flagRange = sheet.getRange('L2:L2000');
    var subRange = sheet.getRange('F2:F2000');
    var rules = [
      SpreadsheetApp.newConditionalFormatRule()
        .whenTextContains('RBI')
        .setBackground('#FEF2F2')
        .setFontColor('#991B1B')
        .setBold(true)
        .setRanges([flagRange])
        .build(),
      SpreadsheetApp.newConditionalFormatRule()
        .whenTextContains('Retry')
        .setBackground('#FFFBEB')
        .setFontColor('#B45309')
        .setBold(true)
        .setRanges([flagRange])
        .build(),
      SpreadsheetApp.newConditionalFormatRule()
        .whenTextContains('Reversed within TAT')
        .setBackground('#ECFDF3')
        .setFontColor('#146C43')
        .setRanges([flagRange])
        .build(),
      SpreadsheetApp.newConditionalFormatRule()
        .whenTextEqualTo('YES')
        .setBackground('#EDE9FE')
        .setFontColor('#5B21B6')
        .setBold(true)
        .setRanges([subRange])
        .build()
    ];
    sheet.setConditionalFormatRules(rules);
  } catch (e) {
    // Optional visual enhancement
  }
}

function applyClaimsConditionalFormatting_(sheet) {
  try {
    if (typeof SpreadsheetApp.newConditionalFormatRule !== 'function') return;
    var statusRange = sheet.getRange('O2:O1000');
    var rules = [
      SpreadsheetApp.newConditionalFormatRule()
        .whenTextContains('CLAIM_DUE')
        .setBackground('#FEF2F2')
        .setFontColor('#991B1B')
        .setBold(true)
        .setRanges([statusRange])
        .build(),
      SpreadsheetApp.newConditionalFormatRule()
        .whenTextContains('OVERDUE')
        .setBackground('#FEF2F2')
        .setFontColor('#991B1B')
        .setBold(true)
        .setRanges([statusRange])
        .build(),
      SpreadsheetApp.newConditionalFormatRule()
        .whenTextContains('ON_TIME')
        .setBackground('#ECFDF3')
        .setFontColor('#146C43')
        .setRanges([statusRange])
        .build()
    ];
    sheet.setConditionalFormatRules(rules);
  } catch (e) {
    // Optional visual enhancement
  }
}

function buildDashboardSheet_(dash) {
  dash.setHiddenGridlines(true);
  dash.setColumnWidth(1, 30);
  dash.setColumnWidth(2, 270);
  dash.setColumnWidth(3, 190);
  dash.setColumnWidth(4, 240);
  dash.setColumnWidth(5, 190);

  dash.getRange('B2:E2').merge()
    .setValue('UPI WATCH — Sub-₹500 Ledger & RBI ₹100/Day Tracker')
    .setFontFamily('Georgia')
    .setFontSize(18)
    .setFontWeight('bold')
    .setFontColor('#141413');

  dash.getRange('B3:E3').merge()
    .setValue('Tracks mandatory bank UPI emails after HDFC (Jan 1) & ICICI (Jan 7) SMS cutoffs + enforces RBI/DPSS/2026-27/484 (Dec 24, 2026).')
    .setFontSize(10)
    .setFontColor('#52525b');

  var cards = [
    [
      'Sub-₹' + CONFIG.SUB_SMS_THRESHOLD_INR + ' Spend (All Tracked)',
      '=SUMIFS(Transactions!E:E, Transactions!D:D, "DEBIT", Transactions!F:F, "YES")',
      'Sub-₹' + CONFIG.SUB_SMS_THRESHOLD_INR + ' Txn Count',
      '=COUNTIFS(Transactions!D:D, "DEBIT", Transactions!F:F, "YES")'
    ],
    [
      'Total UPI Debits Tracked',
      '=SUMIFS(Transactions!E:E, Transactions!D:D, "DEBIT")',
      'Possible Failed Retries',
      0
    ],
    [
      'RBI ₹100/Day Compensation Owed',
      '=SUMIFS(\'RBI Claims\'!M:M, \'RBI Claims\'!O:O, "CLAIM_DUE_LATE_REVERSAL") + SUMIFS(\'RBI Claims\'!M:M, \'RBI Claims\'!O:O, "OVERDUE_UNREVERSED")',
      'Actionable RBI Claims',
      '=COUNTIF(\'RBI Claims\'!O:O, "CLAIM_DUE_LATE_REVERSAL") + COUNTIF(\'RBI Claims\'!O:O, "OVERDUE_UNREVERSED")'
    ]
  ];

  var rowPtr = 5;
  for (var i = 0; i < cards.length; i++) {
    dash.getRange(rowPtr, 2).setValue(cards[i][0]).setFontWeight('bold').setBackground('#f6f2ea').setFontColor('#3f3f46');
    dash.getRange(rowPtr, 3).setFormula(cards[i][1]).setFontSize(14).setFontWeight('bold').setBackground('#f6f2ea').setNumberFormat('₹#,##0.00');
    dash.getRange(rowPtr, 4).setValue(cards[i][2]).setFontWeight('bold').setBackground('#f6f2ea').setFontColor('#3f3f46');
    if (String(cards[i][3]).charAt(0) === '=') {
      dash.getRange(rowPtr, 5).setFormula(cards[i][3]);
    } else {
      dash.getRange(rowPtr, 5).setValue(cards[i][3]);
    }
    dash.getRange(rowPtr, 5).setFontSize(14).setFontWeight('bold').setBackground('#f6f2ea').setNumberFormat('#,##0');
    dash.setRowHeight(rowPtr, 34);
    rowPtr += 2;
  }

  dash.getRange('B9:C9').setBackground('#fef2f2').setFontColor('#991b1b');
  dash.getRange('D9:E9').setBackground('#fef2f2').setFontColor('#991b1b');

  dash.getRange('B12:E12').merge()
    .setValue('HOW TO CATCH A SILENT FAILED UPI DEBIT')
    .setFontWeight('bold').setFontSize(11).setFontColor('#141413');
  dash.getRange('B13:E15').merge()
    .setWrap(true)
    .setVerticalAlignment('top')
    .setValue(
      '1. Automatic: If your bank sends a late reversal email (or a credit matching the same 12-digit UTR > T+1 day P2P / > T+5 days P2M), UPI Watch calculates ₹100/day and puts a ready-to-send Draft in Gmail Drafts.\n' +
      '2. Silent failure (money left your account, receiver never got it): Tick "Mark Failed" in the Transactions tab OR apply Gmail label "UPI-Watch/Flag-Failed" on your phone.\n' +
      '3. Possible Retry alerts: Paying the exact same ₹ amount to the same VPA within 5 minutes is auto-highlighted so you catch failed retries fast.'
    )
    .setFontColor('#3f3f46')
    .setFontSize(10);

  dash.getRange('B17').setValue('Last Synced (IST):').setFontWeight('bold').setFontColor('#52525b');
  dash.getRange('C17').setValue('Not synced yet').setFontColor('#52525b');
  dash.getRange('D17').setValue('Script Version:').setFontWeight('bold').setFontColor('#52525b');
  dash.getRange('E17').setValue('v' + UpiWatchCore.VERSION).setFontColor('#52525b');
}

function updateDashboardMeta_(ss, retryCount) {
  var dash = ss.getSheetByName(SHEETS.DASHBOARD);
  if (!dash) return;
  dash.getRange('E7').setValue(retryCount || 0);
  dash.getRange('C17').setValue(UpiWatchCore.toISTTimestampString(new Date()));
}

function styleHeaderRow_(sheet, numCols, bgHex) {
  sheet
    .getRange(1, 1, 1, numCols)
    .setBackground(bgHex)
    .setFontColor('#ffffff')
    .setFontWeight('bold')
    .setFontSize(10);
  sheet.setRowHeight(1, 30);
}

function formatTransactionRows_(sheet, startRow, count) {
  sheet.getRange(startRow, 5, count, 1).setNumberFormat('₹#,##0.00');
  sheet.getRange(startRow, 13, count, 1).insertCheckboxes();
  var catRule = SpreadsheetApp.newDataValidation()
    .requireValueInList(['P2P', 'P2M'], true)
    .setAllowInvalid(false)
    .build();
  sheet.getRange(startRow, 10, count, 1).setDataValidation(catRule);
}

function readExistingTransactionsMap_(txnSheet) {
  var map = {};
  var lastRow = txnSheet.getLastRow();
  if (lastRow < 2) return map;
  var data = txnSheet.getRange(2, 13, lastRow - 1, 3).getValues();
  for (var i = 0; i < data.length; i++) {
    var msgId = String(data[i][2] || '').trim();
    if (msgId) {
      map[msgId] = {
        rowIndex: i + 2,
        userFlaggedFailed: data[i][0] === true || String(data[i][0]).toUpperCase() === 'TRUE'
      };
    }
  }
  return map;
}

function readExistingDraftedClaimsFromSheet_(claimSheet) {
  var map = {};
  if (!claimSheet || claimSheet.getLastRow() < 2) return map;
  var keys = claimSheet.getRange(2, 1, claimSheet.getLastRow() - 1, 1).getValues();
  var statuses = claimSheet.getRange(2, 16, claimSheet.getLastRow() - 1, 1).getValues();
  for (var i = 0; i < keys.length; i++) {
    var k = String(keys[i][0] || '').trim();
    if (k && String(statuses[i][0] || '').indexOf('Draft') !== -1) {
      map[k] = true;
    }
  }
  return map;
}

function pruneMap_(obj, maxEntries) {
  var keys = Object.keys(obj || {});
  if (keys.length <= maxEntries) return obj || {};
  var trimmed = {};
  var start = keys.length - maxEntries;
  for (var i = start; i < keys.length; i++) {
    trimmed[keys[i]] = obj[keys[i]];
  }
  return trimmed;
}

function safeJsonParse_(str, fallback) {
  if (!str) return fallback;
  try {
    return JSON.parse(str);
  } catch (e) {
    return fallback;
  }
}

function escapeHtml_(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ============================================================================
// CORE PARSER & RBI ₹100/DAY TAT ENGINE (Auto-bundled from src/core.js)
// ============================================================================

/**
 * UPI Watch — Core Parser, RBI ₹100/Day TAT Engine & Escalation Draft Builder
 *
 * Pure JavaScript (ES2019+ compatible with Google Apps Script V8, Node.js, and Browsers).
 * Zero external dependencies. Runs 100% locally inside your own Google account or browser.
 *
 * Regulatory References:
 *  - RBI (Digital Payments – Customer Protection) Directions, 2026
 *    Notification: RBI/DPSS/2026-27/484 (dated December 24, 2026)
 *  - Harmonisation of Turn Around Time (TAT) and customer compensation for failed transactions
 *    Circular: DPSS.CO.PD No.629/02.01.014/2019-20 (dated September 20, 2019)
 *  - HDFC Bank (Jan 1, 2027) & ICICI Bank (Jan 7, 2027) sub-₹500 SMS cutoff:
 *    Email alerts remain mandatory for every transaction of any amount.
 */

const UpiWatchCore = (function () {
  'use strict';

  const VERSION = '1.1.0';
  const IST_OFFSET_MS = 330 * 60 * 1000; // UTC+05:30 (India Standard Time — no DST)
  const MS_PER_DAY = 24 * 60 * 60 * 1000;
  const RBI_PENALTY_PER_DAY_INR = 100;
  const DEFAULT_SUB_SMS_THRESHOLD_INR = 500;

  const BANKS = {
    HDFC: {
      id: 'HDFC',
      name: 'HDFC Bank',
      domains: ['hdfcbank.net', 'hdfcbank.com', 'hdfcbank.bank.in', 'hdfc.bank.in'],
      smsCutoffDate: '2027-01-01',
      smsCutoffThreshold: 500,
      grievanceEmail: 'pnohdfcbank@hdfc.bank.in',
      grievancePortal: 'https://www.hdfc.bank.in',
      tollFree: '1800 258 3838',
      escalationNote:
        'HDFC Bank asks customers to log a Level-1 UPI dispute via HDFC NetBanking / MobileBanking / UPI app first, then escalate with the SR number to the Principal Nodal Officer (pnohdfcbank@hdfc.bank.in).'
    },
    ICICI: {
      id: 'ICICI',
      name: 'ICICI Bank',
      domains: ['icicibank.com', 'icici.bank.in', 'icicibank.bank.in'],
      smsCutoffDate: '2027-01-07',
      smsCutoffThreshold: 500,
      grievanceEmail: 'pno@icicibank.com',
      grievancePortal: 'https://www.icici.bank.in/complaint',
      tollFree: '1800 1080',
      escalationNote:
        'Raise the initial ticket on https://www.icici.bank.in/complaint or iMobile, and escalate to pno@icicibank.com if unresolved.'
    },
    SBI: {
      id: 'SBI',
      name: 'State Bank of India',
      domains: ['alerts.sbi.co.in', 'sbi.co.in', 'sbi.bank.in'],
      smsCutoffDate: null,
      smsCutoffThreshold: 500,
      grievanceEmail: 'customercare@sbi.co.in',
      grievancePortal: 'https://crcf.sbi.co.in/ccf/',
      tollFree: '1800 1234',
      escalationNote: 'Log the complaint at customercare@sbi.co.in or https://crcf.sbi.co.in/ccf/.'
    },
    AXIS: {
      id: 'AXIS',
      name: 'Axis Bank',
      domains: ['axisbank.com', 'axis.bank.in'],
      smsCutoffDate: null,
      smsCutoffThreshold: 500,
      grievanceEmail: 'nodal.officer@axis.bank.in',
      grievancePortal: 'https://application.axis.bank.in/webforms/axis-support/index.aspx',
      tollFree: '1860 419 5555',
      escalationNote:
        'Log Level-1 ticket via Axis Support webform and escalate with ticket ID to nodal.officer@axis.bank.in or pno@axis.bank.in.'
    },
    KOTAK: {
      id: 'KOTAK',
      name: 'Kotak Mahindra Bank',
      domains: ['kotak.com', 'kotak.bank.in', 'kotak811.bank.in'],
      smsCutoffDate: null,
      smsCutoffThreshold: 500,
      grievanceEmail: 'customersupport@kotak.bank.in',
      grievancePortal: 'https://www.kotak.bank.in',
      tollFree: '1860 266 2666',
      escalationNote:
        'Send to customersupport@kotak.bank.in; escalate with SR number to nodalofficer@kotak.com or pno@kotak.com.'
    },
    IDFC: {
      id: 'IDFC',
      name: 'IDFC FIRST Bank',
      domains: ['idfcfirstbank.com', 'idfcfirst.bank.in'],
      smsCutoffDate: null,
      smsCutoffThreshold: 500,
      grievanceEmail: 'pno@idfcfirstbank.com',
      grievancePortal: 'https://www.idfcfirstbank.com',
      tollFree: '1800 10 888',
      escalationNote:
        'Log the initial UPI complaint in the IDFC FIRST app or call 1800 10 888, then escalate with the SR number to pno@idfcfirstbank.com.'
    },
    FEDERAL: {
      id: 'FEDERAL',
      name: 'Federal Bank',
      domains: ['federalbank.co.in', 'federal.bank.in'],
      smsCutoffDate: null,
      smsCutoffThreshold: 500,
      grievanceEmail: 'contact@federalbank.co.in',
      grievancePortal: 'https://www.federalbank.co.in',
      tollFree: '1800 425 1199',
      escalationNote:
        'Send to contact@federalbank.co.in with your UTR and escalate via Federal Bank grievance portal if unresolved.'
    },
    YES: {
      id: 'YES',
      name: 'YES Bank',
      domains: ['yesbank.in', 'yes.bank.in'],
      smsCutoffDate: null,
      smsCutoffThreshold: 500,
      grievanceEmail: 'yestouch@yesbank.in',
      grievancePortal: 'https://www.yesbank.in',
      tollFree: '1800 1200',
      escalationNote:
        'Send to yestouch@yesbank.in with your UTR and escalate to YES Bank Principal Nodal Officer if unresolved.'
    },
    OTHER: {
      id: 'OTHER',
      name: 'Your Bank',
      domains: [],
      smsCutoffDate: null,
      smsCutoffThreshold: 500,
      grievanceEmail: '',
      grievancePortal: 'https://cms.rbi.org.in/',
      tollFree: '',
      escalationNote:
        'Replace the recipient with your bank’s official Nodal Officer email. If unresolved after 30 days, file on RBI CMS (https://cms.rbi.org.in/).'
    }
  };

  const SUPPORTED_BANK_IDS = ['HDFC', 'ICICI', 'SBI', 'AXIS', 'KOTAK', 'IDFC', 'FEDERAL', 'YES'];

  // Non-VPA email domains we must never misidentify as a UPI VPA handle
  const NON_VPA_EMAIL_DOMAINS = new Set([
    'hdfcbank.net',
    'hdfcbank.com',
    'hdfcbank.bank.in',
    'hdfc.bank.in',
    'icicibank.com',
    'icici.bank.in',
    'icicibank.bank.in',
    'sbi.co.in',
    'alerts.sbi.co.in',
    'sbi.bank.in',
    'axisbank.com',
    'axis.bank.in',
    'kotak.com',
    'kotak.bank.in',
    'kotak811.bank.in',
    'idfcfirstbank.com',
    'idfcfirst.bank.in',
    'federalbank.co.in',
    'federal.bank.in',
    'yesbank.in',
    'yes.bank.in',
    'gmail.com',
    'googlemail.com',
    'yahoo.com',
    'yahoo.co.in',
    'outlook.com',
    'hotmail.com',
    'icloud.com',
    'proton.me',
    'protonmail.com',
    'rbi.org.in',
    'npci.org.in'
  ]);

  const MERCHANT_VPA_PATTERNS = [
    /^paytmqr/i,
    /^paytm[-.]/i,
    /^bharatpe/i,
    /^gpay[-.]/i,
    /^phonepemerchant/i,
    /^q\d+@/i,
    /^bqr/i,
    /\.rzp@/i,
    /\.payu@/i,
    /\.cf@/i,
    /razorpay/i,
    /billdesk/i,
    /cashfree/i,
    /juspay/i,
    /ccavenue/i,
    /pinelabs/i,
    /ezetap/i,
    /merchant/i,
    /\.pos@/i,
    /swiggy/i,
    /zomato/i,
    /zepto/i,
    /blinkit/i,
    /instamart/i,
    /bigbasket/i,
    /amazon/i,
    /flipkart/i,
    /myntra/i,
    /nykaa/i,
    /uber/i,
    /olacabs/i,
    /rapido/i,
    /irctc/i,
    /indigo/i,
    /makemytrip/i,
    /bookmyshow/i,
    /netflix/i,
    /spotify/i,
    /jio/i,
    /airtel/i,
    /bescom/i,
    /dmart/i,
    /starbucks/i,
    /thirdwave/i,
    /dominos/i,
    /cred\.club/i,
    /urbancompany/i,
    /lenskart/i,
    /apollo/i,
    /pharmeasy/i,
    /1mg/i
  ];

  const MERCHANT_NAME_PATTERNS = [
    /\b(PVT\.?\s*LTD\.?|PRIVATE\s+LIMITED|LIMITED|LTD\.?|LLP|INC\.?)\b/i,
    /\b(ENTERPRISES|TRADERS|STORES?|SUPERMARKET|MART|PHARMACY|MEDICALS?|RESTAURANT|CAFE|COFFEE|BAKERY|HOTEL|HOSPITAL|CLINIC|DIAGNOSTICS|SERVICES|SOLUTIONS|TECHNOLOGIES|INFOTECH|RETAIL|MOTORS|PETROLEUM|FUEL|FILLING\s+STATION|CINEMAS?|THEATRE|COMMUNICATIONS|TELECOM|BROADBAND|ELECTRICITY|WATER\s+SUPPLY|AIRLINES|TRAVELS)\b/i,
    /\b(SWIGGY|ZOMATO|ZEPTO|BLINKIT|BIGBASKET|AMAZON|FLIPKART|MYNTRA|UBER|OLA|RAPIDO|IRCTC|DMART|RELIANCE|STARBUCKS|DOMINOS|MCDONALDS|KFC|NETFLIX|SPOTIFY|AIRTEL|JIO|BESCOM|BOOKMYSHOW)\b/i
  ];

  const MONTH_MAP = {
    jan: 1,
    feb: 2,
    mar: 3,
    apr: 4,
    may: 5,
    jun: 6,
    jul: 7,
    aug: 8,
    sep: 9,
    sept: 9,
    oct: 10,
    nov: 11,
    dec: 12
  };

  /* --------------------------------------------------------------------------
   * Security & Spreadsheet / CSV Sanitization
   * ------------------------------------------------------------------------*/

  /**
   * Neutralize spreadsheet/CSV formula injection (=, +, -, @, tab, CR) on untrusted email strings.
   */
  function sanitizeSheetText(val) {
    if (val === null || val === undefined) return '';
    const s = String(val).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim();
    if (!s) return '';
    if (/^[=+\-@\t\r]/.test(s)) {
      return "'" + s;
    }
    return s;
  }

  /* --------------------------------------------------------------------------
   * IST Date Utilities (Deterministic across all host/browser timezones)
   * ------------------------------------------------------------------------*/

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function isValidCalendarDate(year, month, day) {
    if (year < 2020 || year > 2099 || month < 1 || month > 12 || day < 1 || day > 31) {
      return false;
    }
    const check = new Date(Date.UTC(year, month - 1, day));
    return (
      check.getUTCFullYear() === year &&
      check.getUTCMonth() === month - 1 &&
      check.getUTCDate() === day
    );
  }

  /**
   * Convert a JS Date, ISO string, or timestamp to YYYY-MM-DD in Asia/Kolkata (IST).
   */
  function toISTDateString(input) {
    if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.trim())) {
      return input.trim();
    }
    const d = input instanceof Date ? input : new Date(input);
    if (isNaN(d.getTime())) {
      return null;
    }
    const ist = new Date(d.getTime() + IST_OFFSET_MS);
    return (
      ist.getUTCFullYear() +
      '-' +
      pad2(ist.getUTCMonth() + 1) +
      '-' +
      pad2(ist.getUTCDate())
    );
  }

  /**
   * Format a Date/timestamp as "YYYY-MM-DD HH:MM IST".
   */
  function toISTTimestampString(input) {
    const d = input instanceof Date ? input : new Date(input);
    if (isNaN(d.getTime())) {
      return '';
    }
    const ist = new Date(d.getTime() + IST_OFFSET_MS);
    return (
      ist.getUTCFullYear() +
      '-' +
      pad2(ist.getUTCMonth() + 1) +
      '-' +
      pad2(ist.getUTCDate()) +
      ' ' +
      pad2(ist.getUTCHours()) +
      ':' +
      pad2(ist.getUTCMinutes()) +
      ' IST'
    );
  }

  /**
   * Parse YYYY-MM-DD into a UTC midnight epoch (ms) for pure calendar-day arithmetic.
   */
  function parseDateKeyUTC(dateStr) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim());
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (!isValidCalendarDate(y, mo, d)) return null;
    return Date.UTC(y, mo - 1, d);
  }

  /**
   * Add N calendar days to a YYYY-MM-DD date string.
   */
  function addCalendarDaysIST(dateStr, days) {
    const ms = parseDateKeyUTC(dateStr);
    if (ms === null) return null;
    const next = new Date(ms + days * MS_PER_DAY);
    return (
      next.getUTCFullYear() +
      '-' +
      pad2(next.getUTCMonth() + 1) +
      '-' +
      pad2(next.getUTCDate())
    );
  }

  /**
   * Signed calendar days between two YYYY-MM-DD strings: (end - start).
   */
  function calendarDaysBetweenIST(startDateStr, endDateStr) {
    const s = parseDateKeyUTC(startDateStr);
    const e = parseDateKeyUTC(endDateStr);
    if (s === null || e === null) return 0;
    return Math.round((e - s) / MS_PER_DAY);
  }

  /**
   * Parse Indian bank date formats from email body:
   *  - DD-MMM-YY / DD MMM YYYY / DDMMMYY (e.g., 28-Dec-26, 28 Dec 2026, 17Jan26)
   *  - DD-MM-YY / DD/MM/YYYY (anchored after "on " / "date" / "dated")
   *  - YYYY-MM-DD (anchored after "on " / "date")
   * Bounds result within [-45, +2] days of emailDateIST when provided so footer/policy dates never leak in.
   */
  function parseBodyDateIST(text, emailDateIST) {
    const candidates = [];

    // 1) DD-MMM-YYYY, DD-MMM-YY, DD MMM YYYY, or compact SBI DDMMMYY (17Jan26)
    const namedRe = /\b(\d{1,2})[\s\-\/]?(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*[\s\-\/]?(\d{2,4})\b/gi;
    let m;
    while ((m = namedRe.exec(text)) !== null) {
      const day = Number(m[1]);
      const mon = MONTH_MAP[m[2].toLowerCase().slice(0, 3)];
      let year = Number(m[3]);
      if (year < 100) year += 2000;
      if (mon && isValidCalendarDate(year, mon, day)) {
        candidates.push(year + '-' + pad2(mon) + '-' + pad2(day));
      }
    }

    // 2) ISO YYYY-MM-DD after "on" / "date"
    const isoRe = /(?:\bon\b|\bdate(?:\s*&\s*time)?\b[:\s-]*|\bdated?\b[:\s-]*)\s*(\d{4})[\-\/](\d{1,2})[\-\/](\d{1,2})\b/gi;
    while ((m = isoRe.exec(text)) !== null) {
      const year = Number(m[1]);
      const mon = Number(m[2]);
      const day = Number(m[3]);
      if (isValidCalendarDate(year, mon, day)) {
        candidates.push(year + '-' + pad2(mon) + '-' + pad2(day));
      }
    }

    // 3) DD-MM-YY or DD-MM-YYYY or DD/MM/YY anchored after "on" / "date" / "dated"
    const numRe = /(?:\bon\b|\bdate(?:\s*&\s*time)?\b[:\s-]*|\bdated?\b[:\s-]*)\s*(\d{1,2})[\-\/](\d{1,2})[\-\/](\d{2,4})\b/gi;
    while ((m = numRe.exec(text)) !== null) {
      const day = Number(m[1]);
      const mon = Number(m[2]);
      let year = Number(m[3]);
      if (year < 100) year += 2000;
      if (isValidCalendarDate(year, mon, day)) {
        candidates.push(year + '-' + pad2(mon) + '-' + pad2(day));
      }
    }

    if (!candidates.length) return null;

    if (emailDateIST) {
      for (let i = 0; i < candidates.length; i++) {
        const diff = calendarDaysBetweenIST(candidates[i], emailDateIST);
        // Valid txn date is typically same day up to 45 days before alert delivery (never >2d in future)
        if (diff >= -2 && diff <= 45) {
          return candidates[i];
        }
      }
      return null;
    }

    return candidates[0];
  }

  /* --------------------------------------------------------------------------
   * Bank Identification & Spoof Protection
   * ------------------------------------------------------------------------*/

  function extractEmailAddress(fromHeader) {
    if (!fromHeader) return '';
    const str = String(fromHeader);
    // Always honor RFC 5322 angle-bracket address first to defeat display-name spoofing:
    // e.g. `"alerts@hdfcbank.net" <scammer@evil.com>` -> extracts `scammer@evil.com`
    const angles = str.match(/<([^>\s]+@[^>\s]+)>/g);
    if (angles && angles.length) {
      const last = angles[angles.length - 1];
      return last.slice(1, -1).toLowerCase().trim();
    }
    const bare = str.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
    return bare ? bare[1].toLowerCase().trim() : '';
  }

  function domainMatches(host, allowedDomain) {
    return host === allowedDomain || host.endsWith('.' + allowedDomain);
  }

  /**
   * Detect bank strictly by verified sender domain first; optionally fall back to text
   * only when `allowTextFallback` is true (e.g. interactive paste simulator with no From header).
   */
  function detectBank(fromHeader, subject, body, allowTextFallback) {
    const email = extractEmailAddress(fromHeader);
    if (email) {
      const host = email.split('@')[1] || '';
      for (let i = 0; i < SUPPORTED_BANK_IDS.length; i++) {
        const bank = BANKS[SUPPORTED_BANK_IDS[i]];
        for (let j = 0; j < bank.domains.length; j++) {
          if (domainMatches(host, bank.domains[j])) {
            return { bankId: bank.id, bankName: bank.name, senderVerified: true, senderEmail: email };
          }
        }
      }
      // Sender exists but does NOT match known official bank domains
      return { bankId: 'OTHER', bankName: 'Unknown Sender', senderVerified: false, senderEmail: email };
    }

    if (allowTextFallback) {
      const combined = (subject || '') + '\n' + (body || '');
      if (/\bHDFC\s*Bank\b/i.test(combined)) {
        return { bankId: 'HDFC', bankName: BANKS.HDFC.name, senderVerified: false, senderEmail: '' };
      }
      if (/\bICICI\s*Bank\b/i.test(combined)) {
        return { bankId: 'ICICI', bankName: BANKS.ICICI.name, senderVerified: false, senderEmail: '' };
      }
      if (/\b(SBI|State\s+Bank\s+of\s+India)\b/i.test(combined)) {
        return { bankId: 'SBI', bankName: BANKS.SBI.name, senderVerified: false, senderEmail: '' };
      }
      if (/\bAxis\s*Bank\b/i.test(combined)) {
        return { bankId: 'AXIS', bankName: BANKS.AXIS.name, senderVerified: false, senderEmail: '' };
      }
      if (/\bKotak\s*(Mahindra\s*)?Bank\b/i.test(combined)) {
        return { bankId: 'KOTAK', bankName: BANKS.KOTAK.name, senderVerified: false, senderEmail: '' };
      }
      if (/\bIDFC\s*FIRST\b/i.test(combined)) {
        return { bankId: 'IDFC', bankName: BANKS.IDFC.name, senderVerified: false, senderEmail: '' };
      }
      if (/\bFederal\s*Bank\b/i.test(combined)) {
        return { bankId: 'FEDERAL', bankName: BANKS.FEDERAL.name, senderVerified: false, senderEmail: '' };
      }
      if (/\bYES\s*Bank\b/i.test(combined)) {
        return { bankId: 'YES', bankName: BANKS.YES.name, senderVerified: false, senderEmail: '' };
      }
    }

    return { bankId: 'OTHER', bankName: BANKS.OTHER.name, senderVerified: false, senderEmail: email };
  }

  /**
   * Build Gmail search query covering all selected banks (legacy + official .bank.in domains).
   * Optionally excludes already-synced threads (`excludeLabel`) to keep Gmail API quota near zero!
   */
  function buildGmailSearchQuery(bankIds, lookbackDays, excludeLabel) {
    const ids = Array.isArray(bankIds) && bankIds.length ? bankIds : SUPPORTED_BANK_IDS;
    const domains = [];
    for (let i = 0; i < ids.length; i++) {
      const b = BANKS[ids[i]];
      if (b && b.domains) {
        for (let j = 0; j < b.domains.length; j++) {
          domains.push('from:' + b.domains[j]);
        }
      }
    }
    const fromClause = domains.length ? '(' + domains.join(' OR ') + ')' : '';
    const keywordClause = '(UPI OR VPA OR "reference number" OR "Ref No" OR UTR OR reversal OR reversed OR "RBI" OR "compensation")';
    const windowClause = lookbackDays > 0 ? 'newer_than:' + Math.ceil(lookbackDays) + 'd' : '';
    const excludeClause = excludeLabel ? '-label:"' + excludeLabel + '"' : '';
    return [fromClause, keywordClause, windowClause, excludeClause].filter(Boolean).join(' ');
  }

  /* --------------------------------------------------------------------------
   * Text Cleaning & UPI Email Parser
   * ------------------------------------------------------------------------*/

  function normalizeText(raw) {
    if (!raw) return '';
    return String(raw)
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|tr|li|h\d)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&#8377;|&#x20B9;/gi, '₹')
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function parseAmountNumber(raw) {
    if (!raw) return null;
    const cleaned = String(raw).replace(/,/g, '').trim();
    const num = parseFloat(cleaned);
    if (!isFinite(num) || num <= 0) return null;
    return Math.round(num * 100) / 100;
  }

  function extractVpa(text) {
    const matches = text.match(/\b([a-zA-Z0-9][a-zA-Z0-9._-]{1,63}@[a-zA-Z][a-zA-Z0-9.-]{1,32})\b/g) || [];
    for (let i = 0; i < matches.length; i++) {
      const candidate = matches[i].toLowerCase();
      const parts = candidate.split('@');
      const user = parts[0];
      const domain = parts[1];
      if (!domain) continue;
      if (NON_VPA_EMAIL_DOMAINS.has(domain)) continue;
      if (
        /\.(com|net|org|in|co\.in|edu|gov|io)$/i.test(domain) &&
        !/(paytm|okaxis|okhdfcbank|okicici|oksbi|ybl|ibl|axl|upi|apl|ikwik|pingpay|fbl|jupiteraxis|waaxis|wahdfcbank|waicici|wasbi|sbi|hdfcbank|icici|axisbank|kotak|indus|federal|barodampay|aubank|yesbank|hsbc|slice|cred\.club)$/i.test(domain)
      ) {
        continue;
      }
      if (/^(alerts?|support|noreply|no-reply|customercare|grievance|pno|nodal|info|care|donotreply|contact|yestouch|fedmail)$/i.test(user)) {
        continue;
      }
      return candidate;
    }
    return '';
  }

  function extractCounterparty(text, vpa) {
    // Pattern 1: HDFC exact format — "to VPA rahul.k@oksbi RAHUL KUMAR on 28-12-26"
    if (vpa) {
      const escapedVpa = vpa.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const afterVpa = text.match(
        new RegExp(
          escapedVpa +
            '\\s+([A-Za-z0-9&.,\'\\-\\/ ]{2,60}?)(?=\\s+(?:on\\s+\\d|Your\\s+UPI|Ref|UTR|RRN|via\\s+UPI|\\.|\\n|$))',
          'i'
        )
      );
      if (afterVpa && afterVpa[1]) {
        const cleaned = afterVpa[1].trim().replace(/\s+/g, ' ');
        if (cleaned.length >= 2 && !/^(on|from|to|via|at|for|in|by)$/i.test(cleaned)) {
          return cleaned;
        }
      }
    }

    // Pattern 2: Axis / ICICI / Kotak "Transaction Info: UPI/P2M/123456789012/SWIGGY" or "Info- UPI/..."
    const infoMatch = text.match(
      /(?:Transaction\s+)?Info\s*[:\-]\s*UPI\/(?:(?:P2[AM]|REV|CR|DR)\/)?(?:\d{12}\/)?([A-Za-z0-9 &'_\-]{2,55}?)(?=\s*(?:\.|\/|\n|Beneficiary|VPA|Ref(?:erence)?|UTR|RRN|$))/i
    );
    if (infoMatch && infoMatch[1]) {
      const seg = infoMatch[1].split('/')[0].trim();
      if (seg.length >= 2 && !/^\d{12}$/.test(seg)) {
        return seg;
      }
    }

    // Pattern 3: SBI "transfer to SANTHOSH KUMAR M Ref No 301786029918" or "trf to NAME"
    const sbiTransfer = text.match(
      /\b(?:transfer|trf)\s+to\s+([A-Za-z0-9 .&'_\-]{2,55}?)(?=\s+(?:Ref(?:erence)?|UTR|RRN|on\s+\d|via\s+UPI|\.|,|\n|$))/i
    );
    if (sbiTransfer && sbiTransfer[1] && !/^VPA\b/i.test(sbiTransfer[1])) {
      return sbiTransfer[1].trim();
    }

    // Pattern 4: Explicit label "Beneficiary Name: ..." / "Merchant: ..."
    const namedField = text.match(
      /(?:Beneficiary(?:\s+Name)?|Merchant(?:\s+Name)?|Payee)\s*[:\-]\s*([A-Za-z0-9 .&'-]{2,55})/i
    );
    if (namedField && namedField[1]) {
      return namedField[1].trim();
    }

    // Pattern 5: "paid to <Name>"
    const paidTo = text.match(
      /(?:paid|transferred|sent)\s+to\s+([A-Za-z0-9 .&'-]{2,45}?)(?=\s+(?:via|on|Ref|UTR|\.|,|\n|$))/i
    );
    if (paidTo && paidTo[1] && !/^VPA\b/i.test(paidTo[1])) {
      return paidTo[1].trim();
    }

    // Fallback: humanize VPA prefix
    if (vpa) {
      return vpa.split('@')[0].replace(/[._-]+/g, ' ').trim();
    }

    return 'Unknown';
  }

  /**
   * Extract masked account trailing 3–4 digits (ICICI often masks as XX123; HDFC/SBI/Axis use **1234 / XX1234 / X1690).
   */
  function extractAccountLast4(text) {
    const patterns = [
      /(?:account|a\/c|acct\.?|ac)\s*(?:no\.?|number|ending(?:\s+with|\s+in)?)?\s*[*xX#\-]*?(\d{3,4})\b/i,
      /\*\*(\d{3,4})\b/,
      /\bX{1,8}(\d{3,4})\b/i
    ];
    for (let i = 0; i < patterns.length; i++) {
      const m = text.match(patterns[i]);
      if (m && m[1]) return m[1];
    }
    return '';
  }

  function extractUtr(text) {
    const patterns = [
      /(?:UPI\s+(?:transaction\s+)?reference\s+(?:number|no\.?)|transaction\s+reference\s+(?:number|no\.?)|reversal\s+reference\s+(?:number|no\.?)|UPI\s+Ref(?:erence)?\s*(?:No\.?|Number|#)?|Ref(?:erence)?\s*(?:No\.?|Number|#)|UTR(?:\s*(?:No\.?|Number))?|RRN)\s*(?:is|:|-)?\s*(\d{12})\b/i,
      /UPI\/(?:(?:P2[AM]|REV|CR|DR)\/)?(\d{12})\b/i,
      /REV[\-\/]UPI[\-\/](\d{12})\b/i,
      /\bRef\s+(\d{12})\b/i
    ];
    for (let i = 0; i < patterns.length; i++) {
      const m = text.match(patterns[i]);
      if (m && m[1]) return m[1];
    }
    return '';
  }

  function classifyCategory(vpa, counterparty, bodyText) {
    const combined = (vpa || '') + ' ' + (counterparty || '');
    if (/\bP2M\b|merchant\s+payment|POS\s+transaction/i.test(bodyText || '')) {
      return 'P2M';
    }
    if (/\b(P2P|P2A)\b/i.test(bodyText || '')) {
      return 'P2P';
    }
    for (let i = 0; i < MERCHANT_VPA_PATTERNS.length; i++) {
      if (MERCHANT_VPA_PATTERNS[i].test(vpa || '')) return 'P2M';
    }
    for (let i = 0; i < MERCHANT_NAME_PATTERNS.length; i++) {
      if (MERCHANT_NAME_PATTERNS[i].test(combined)) return 'P2M';
    }
    return 'P2P';
  }

  /**
   * Parse a single bank alert email into a structured UPI transaction object.
   * Returns null if the email is not a recognized UPI / RBI compensation transaction alert.
   */
  function parseUpiEmail(input, options) {
    const opts = options || {};
    const subThreshold =
      typeof opts.subSmsThreshold === 'number' ? opts.subSmsThreshold : DEFAULT_SUB_SMS_THRESHOLD_INR;
    const allowUnverifiedSender = Boolean(opts.allowUnverifiedSender);

    const subject = normalizeText(input.subject || '');
    const body = normalizeText(input.body || '');
    const fullText = (subject ? subject + '\n' : '') + body;

    if (!fullText) return null;

    // Ignore obvious OTP / statement / marketing emails
    if (
      /\b(one[\s-]time\s+password|OTP\s+is|e-?statement\s+for|monthly\s+statement|pre-approved\s+loan|credit\s+limit\s+increase)\b/i.test(
        fullText
      ) &&
      !/\b(debited|debit\s+by\s+transfer|credited|reversed|refunded|failed\s+UPI)\b/i.test(fullText)
    ) {
      return null;
    }

    const bankInfo = detectBank(input.from, subject, body, allowUnverifiedSender);
    if (input.from && !bankInfo.senderVerified && !allowUnverifiedSender) {
      return null;
    }

    // Must contain UPI / VPA / RBI TAT compensation signal (or SBI UPI Ref No transfer)
    const hasUpiSignal =
      /\b(UPI|VPA|Unified\s+Payments)\b/i.test(fullText) ||
      Boolean(extractVpa(fullText)) ||
      (/\b(transfer\s+to|trf\s+to)\b/i.test(fullText) && /\bRef\s*(?:No\.?)?\s*\d{12}\b/i.test(fullText));
    const hasRbiCompSignal =
      /\b(RBI|TAT|harmonisation|compensation|penalty)\b/i.test(fullText) &&
      /\b(delayed|failed\s+(?:UPI|transaction)|auto[\s-]?reversal)\b/i.test(fullText);

    if (!hasUpiSignal && !hasRbiCompSignal) {
      return null;
    }

    // Classify transaction type & extract amount with strict directional anchoring
    let type = null;
    let amount = null;

    const CURR = '(?:Rs\\.?|INR|₹)\\s*([\\d,]+(?:\\.\\d{1,2})?)';

    // 1. RBI suo-motu ₹100/day compensation credit
    if (hasRbiCompSignal && /\bcredited\b/i.test(fullText)) {
      const m = fullText.match(new RegExp(CURR, 'i'));
      if (m) {
        type = 'COMPENSATION_CREDIT';
        amount = parseAmountNumber(m[1]);
      }
    }

    // 2. Reversal / Refund credit (must check before generic CREDIT and DEBIT)
    if (!type) {
      const reversalPatterns = [
        new RegExp(CURR + '\\s+(?:has\\s+been|is|was)?\\s*(?:auto[\\s-]?)?(?:reversed|refunded|credited\\s+back)', 'i'),
        new RegExp('(?:auto[\\s-]?reversal|reversal|refund)\\s+(?:of\\s+)?' + CURR, 'i'),
        new RegExp('(?:REV[\\-\\/]UPI|UPI[\\-\\/]REV)[\\s\\S]{0,140}?' + CURR, 'i'),
        new RegExp(CURR + '[\\s\\S]{0,140}?(?:REV[\\-\\/]UPI|UPI[\\-\\/]REV)', 'i'),
        new RegExp('(?:failed\\s+UPI|UPI\\s+reversal|transaction\\s+reversal)[\\s\\S]{0,160}?' + CURR + '[\\s\\S]{0,80}?credited', 'i'),
        new RegExp(CURR + '[\\s\\S]{0,100}?(?:credited\\s+to\\s+(?:your\\s+)?(?:[A-Za-z]+\\s+Bank\\s+)?(?:account|a\\/c))[\\s\\S]{0,120}?(?:reversal|refund|failed\\s+UPI|unsuccessful)', 'i'),
        new RegExp('(?:reversal|refund|failed\\s+UPI)[\\s\\S]{0,120}?(?:credited\\s+to\\s+(?:your\\s+)?(?:[A-Za-z]+\\s+Bank\\s+)?(?:account|a\\/c))[\\s\\S]{0,80}?' + CURR, 'i')
      ];
      for (let i = 0; i < reversalPatterns.length; i++) {
        const m = fullText.match(reversalPatterns[i]);
        if (m && m[1]) {
          type = 'REVERSAL';
          amount = parseAmountNumber(m[1]);
          break;
        }
      }
    }

    // 3. Explicit failed/declined UPI debit (money debited, NOT yet reversed)
    if (!type) {
      const looksFailed =
        /\b(UPI\s+transaction\s+failed|failed\s+UPI|transaction\s+(?:has\s+)?failed|unsuccessful\s+UPI|could\s+not\s+be\s+completed|beneficiary\s+(?:account\s+)?not\s+credited)\b/i.test(
          fullText
        ) &&
        !/\b(successfully\s+reversed|has\s+been\s+credited\s+back|amount\s+has\s+been\s+reversed|successfully\s+credited\s+to\s+your\s+account)\b/i.test(
          fullText
        );
      if (looksFailed) {
        const m = fullText.match(new RegExp(CURR, 'i'));
        if (m && m[1]) {
          type = 'FAILED';
          amount = parseAmountNumber(m[1]);
        }
      }
    }

    // 4. Directional DEBIT (anchored to user's account so "beneficiary credited" never fools it!)
    if (!type) {
      const debitPatterns = [
        new RegExp(
          CURR + '\\s+(?:has\\s+been|is|was)?\\s*debited\\s+from\\s+(?:your\\s+)?(?:[A-Za-z ]{0,25})?(?:account|a\\/c|ac\\b)',
          'i'
        ),
        new RegExp(
          '(?:your\\s+)?(?:[A-Za-z ]{0,25})?(?:account|a\\/c|ac\\b)\\s*(?:no\\.?|number|ending(?:\\s+with|\\s+in)?)?\\s*[*xX#\\d]{2,}\\s*(?:[-–—]\\s*)?(?:has\\s+been|is|was|has\\s+a)?\\s*(?:debited|debit\\s+by\\s+transfer)\\s*(?:by|for|with|of)?\\s*' +
            CURR,
          'i'
        ),
        new RegExp('Amount\\s+Debited\\s*[:\\-]\\s*' + CURR, 'i'),
        new RegExp('debited\\s+(?:from|by|for|with)\\s+(?:your\\s+)?(?:account|a\\/c)?[^\\n]{0,40}?' + CURR, 'i'),
        new RegExp('(?:Sent|Paid)\\s+' + CURR + '\\s+(?:from|via|to)', 'i'),
        new RegExp(CURR + '\\s+(?:has\\s+been\\s+)?(?:sent|paid|deducted)\\s+(?:from|via|to)', 'i')
      ];
      for (let i = 0; i < debitPatterns.length; i++) {
        const m = fullText.match(debitPatterns[i]);
        if (m && m[1]) {
          type = 'DEBIT';
          amount = parseAmountNumber(m[1]);
          break;
        }
      }
    }

    // 5. Directional CREDIT (anchored to user's account)
    if (!type) {
      const creditPatterns = [
        new RegExp(
          CURR + '\\s+(?:has\\s+been|is|was)?\\s*(?:successfully\\s+)?credited\\s+to\\s+(?:your\\s+)?(?:[A-Za-z ]{0,25})?(?:account|a\\/c|ac\\b)',
          'i'
        ),
        new RegExp(
          '(?:your\\s+)?(?:[A-Za-z ]{0,25})?(?:account|a\\/c|ac\\b)\\s*(?:no\\.?|number|ending(?:\\s+with|\\s+in)?)?\\s*[*xX#\\d]{2,}\\s*(?:[-–—]\\s*)?(?:has\\s+been|is|was)?\\s*(?:successfully\\s+)?credited\\s+(?:by|for|with)?\\s*' +
            CURR,
          'i'
        ),
        new RegExp('Amount\\s+Credited\\s*[:\\-]\\s*' + CURR, 'i'),
        new RegExp('Received\\s+' + CURR + '\\s+(?:in|into|from)', 'i')
      ];
      for (let i = 0; i < creditPatterns.length; i++) {
        const m = fullText.match(creditPatterns[i]);
        if (m && m[1]) {
          type = 'CREDIT';
          amount = parseAmountNumber(m[1]);
          break;
        }
      }
    }

    if (!type || !amount) return null;

    const vpa = extractVpa(fullText);
    const counterparty = extractCounterparty(fullText, vpa);
    const accountLast4 = extractAccountLast4(fullText);
    const utr = extractUtr(fullText);
    const category = classifyCategory(vpa, counterparty, fullText);

    const emailDateObj = input.date ? new Date(input.date) : new Date();
    const emailTimestampMs = isNaN(emailDateObj.getTime()) ? Date.now() : emailDateObj.getTime();
    const emailDateIST = toISTDateString(emailTimestampMs);
    const bodyDateIST = parseBodyDateIST(fullText, emailDateIST);
    const txnDateIST = bodyDateIST || emailDateIST;

    return {
      messageId: input.messageId || '',
      threadId: input.threadId || '',
      bankId: bankInfo.bankId,
      bankName: bankInfo.bankName,
      senderVerified: bankInfo.senderVerified,
      senderEmail: bankInfo.senderEmail,
      type: type, // 'DEBIT' | 'CREDIT' | 'REVERSAL' | 'FAILED' | 'COMPENSATION_CREDIT'
      amount: amount,
      isSub500: amount <= subThreshold,
      accountLast4: accountLast4,
      vpa: vpa,
      counterparty: counterparty,
      category: category, // 'P2P' (T+1) | 'P2M' (T+5)
      utr: utr,
      txnDateIST: txnDateIST,
      emailDateIST: emailDateIST,
      timestampMs: emailTimestampMs,
      timestampIST: toISTTimestampString(emailTimestampMs),
      subject: subject,
      userFlaggedFailed: Boolean(input.userFlaggedFailed)
    };
  }

  /* --------------------------------------------------------------------------
   * RBI ₹100/Day TAT Calculator & Transaction Reconciliation Engine
   * ------------------------------------------------------------------------*/

  /**
   * Compute RBI statutory deadline, delay calendar days, and ₹100/day penalty for a single txn.
   *
   * Rules (RBI/DPSS/2026-27/484 & DPSS.CO.PD No.629/02.01.014/2019-20):
   *  - P2P (Person-to-Person UPI): T + 1 calendar day
   *  - P2M (Merchant / PoS UPI):   T + 5 calendar days
   *  - Penalty: ₹100 per calendar day of delay beyond deadline (suo motu credit)
   */
  function calculateRbiClaim(params) {
    const category = params.category === 'P2M' ? 'P2M' : 'P2P';
    const tatDays = category === 'P2M' ? 5 : 1;
    const txnDateIST = toISTDateString(params.txnDateIST);
    const asOfDateIST = toISTDateString(params.asOfDateIST || new Date());
    const reversalDateIST = params.reversalDateIST ? toISTDateString(params.reversalDateIST) : null;
    const deadlineIST = addCalendarDaysIST(txnDateIST, tatDays);

    if (!txnDateIST || !deadlineIST) {
      return null;
    }

    const compareDateIST = reversalDateIST || asOfDateIST;
    const delayDays = Math.max(0, calendarDaysBetweenIST(deadlineIST, compareDateIST));
    const compensationDue = delayDays * RBI_PENALTY_PER_DAY_INR;

    let status;
    if (reversalDateIST) {
      if (delayDays === 0) {
        status = 'REVERSED_ON_TIME';
      } else if (params.suoMotuPaid) {
        status = 'COMPENSATION_PAID';
      } else {
        status = 'CLAIM_DUE_LATE_REVERSAL';
      }
    } else {
      if (delayDays > 0) {
        status = 'OVERDUE_UNREVERSED';
      } else {
        status = 'WITHIN_TAT_WATCHING';
      }
    }

    return {
      txnDateIST: txnDateIST,
      category: category,
      tatDays: tatDays,
      tatLabel: 'T+' + tatDays + ' calendar ' + (tatDays === 1 ? 'day' : 'days'),
      deadlineIST: deadlineIST,
      reversalDateIST: reversalDateIST,
      asOfDateIST: asOfDateIST,
      delayDays: delayDays,
      compensationDue: compensationDue,
      suoMotuPaid: Boolean(params.suoMotuPaid),
      status: status
    };
  }

  /**
   * Reconcile a list of parsed UPI transactions:
   *  1. Promote any plain CREDIT sharing an exact 12-digit UTR + bank + amount with an earlier DEBIT
   *     into an implicit auto-reversal (real Indian banks often omit the word "reversal" in credit alerts!).
   *  2. Match REVERSAL emails back to original DEBIT / FAILED emails (exact UTR first, then amount+meta)
   *  3. Detect possible failed-retry pairs (same bank + amount + counterparty/VPA within 5 min, diff UTR)
   *  4. Match any RBI suo-motu ₹100/day COMPENSATION_CREDIT emails
   *  5. Produce actionable RBI Claims + sub-₹500 spend rollups
   */
  function analyzeTransactions(transactions, options) {
    const opts = options || {};
    const asOfDateIST = toISTDateString(opts.asOfDateIST || new Date());
    const retryWindowMs = (typeof opts.retryWindowMinutes === 'number' ? opts.retryWindowMinutes : 5) * 60 * 1000;
    const subThreshold =
      typeof opts.subSmsThreshold === 'number' ? opts.subSmsThreshold : DEFAULT_SUB_SMS_THRESHOLD_INR;

    const txns = (transactions || [])
      .map(function (t, idx) {
        return Object.assign(
          {
            _idx: idx,
            possibleRetry: false,
            retryPairUtr: '',
            matchedReversalId: '',
            matchedDebitId: '',
            rbiStatus: '',
            inferredReversal: false
          },
          t
        );
      })
      .sort(function (a, b) {
        return (a.timestampMs || 0) - (b.timestampMs || 0);
      });

    const debitsAndFailed = txns.filter(function (t) {
      return t.type === 'DEBIT' || t.type === 'FAILED';
    });

    // Promote plain CREDIT with exact same UTR + bank + amount >= debitDate into an inferred REVERSAL
    const debitByUtr = new Map();
    for (let i = 0; i < debitsAndFailed.length; i++) {
      if (debitsAndFailed[i].utr) {
        debitByUtr.set(debitsAndFailed[i].bankId + ':' + debitsAndFailed[i].utr, debitsAndFailed[i]);
      }
    }

    const reversals = [];
    for (let i = 0; i < txns.length; i++) {
      const t = txns[i];
      if (t.type === 'REVERSAL') {
        reversals.push(t);
      } else if (t.type === 'CREDIT' && t.utr) {
        const orig = debitByUtr.get(t.bankId + ':' + t.utr);
        if (
          orig &&
          Math.abs(orig.amount - t.amount) < 0.005 &&
          calendarDaysBetweenIST(orig.txnDateIST, t.txnDateIST) >= 0
        ) {
          t.inferredReversal = true;
          reversals.push(t);
        }
      }
    }

    const compCredits = txns.filter(function (t) {
      return t.type === 'COMPENSATION_CREDIT';
    });

    // 1. Match REVERSAL emails to original DEBIT / FAILED transactions
    const matchedDebitSet = new Set();
    const debitToReversal = new Map();

    for (let i = 0; i < reversals.length; i++) {
      const rev = reversals[i];
      let match = null;

      if (rev.utr) {
        for (let j = 0; j < debitsAndFailed.length; j++) {
          const d = debitsAndFailed[j];
          if (!matchedDebitSet.has(d._idx) && d.utr && d.utr === rev.utr) {
            match = d;
            break;
          }
        }
      }

      if (!match && !rev.inferredReversal) {
        let bestScore = -1;
        for (let j = 0; j < debitsAndFailed.length; j++) {
          const d = debitsAndFailed[j];
          if (matchedDebitSet.has(d._idx)) continue;
          if (d.bankId !== rev.bankId) continue;
          if (Math.abs(d.amount - rev.amount) > 0.005) continue;
          if (d.accountLast4 && rev.accountLast4 && d.accountLast4 !== rev.accountLast4) continue;
          const daysGap = calendarDaysBetweenIST(d.txnDateIST, rev.txnDateIST);
          if (daysGap < 0 || daysGap > 30) continue;

          let score = 100 - daysGap;
          if (d.type === 'FAILED' || d.userFlaggedFailed) score += 50;
          if (d.vpa && rev.vpa && d.vpa === rev.vpa) score += 40;
          if (score > bestScore) {
            bestScore = score;
            match = d;
          }
        }
      }

      if (match) {
        matchedDebitSet.add(match._idx);
        debitToReversal.set(match._idx, rev);
        match.matchedReversalId = rev.messageId || rev.utr || ('rev-' + rev._idx);
        rev.matchedDebitId = match.messageId || match.utr || ('deb-' + match._idx);
      }
    }

    // 2. Detect duplicate-debit failed-retry suspects (same bank, amount, counterparty/VPA within 5m, diff UTR)
    for (let i = 0; i < debitsAndFailed.length; i++) {
      const first = debitsAndFailed[i];
      if (first.type !== 'DEBIT') continue;
      if (debitToReversal.has(first._idx)) continue;

      for (let j = i + 1; j < debitsAndFailed.length; j++) {
        const second = debitsAndFailed[j];
        if (second.type !== 'DEBIT') continue;
        const dt = (second.timestampMs || 0) - (first.timestampMs || 0);
        if (dt > retryWindowMs) break;
        if (dt < 0) continue;

        const sameBank = first.bankId === second.bankId;
        const sameAmount = Math.abs(first.amount - second.amount) < 0.005;
        const sameParty =
          (first.vpa && second.vpa && first.vpa === second.vpa) ||
          (!first.vpa && !second.vpa && first.counterparty && first.counterparty === second.counterparty);
        const distinctTxn =
          (first.utr && second.utr && first.utr !== second.utr) ||
          (!first.utr && first.messageId !== second.messageId);

        if (sameBank && sameAmount && sameParty && distinctTxn) {
          first.possibleRetry = true;
          first.retryPairUtr = second.utr || second.messageId || 'retry';
          break;
        }
      }
    }

    // 3. Build RBI claims list (all reversed txns + explicit FAILED + userFlaggedFailed)
    const usedCompIdx = new Set();
    const claims = [];

    for (let i = 0; i < debitsAndFailed.length; i++) {
      const d = debitsAndFailed[i];
      const rev = debitToReversal.get(d._idx) || null;
      const shouldTrack = Boolean(rev || d.type === 'FAILED' || d.userFlaggedFailed);
      if (!shouldTrack) continue;

      const baseCalc = calculateRbiClaim({
        txnDateIST: d.txnDateIST,
        category: d.category,
        reversalDateIST: rev ? rev.txnDateIST : null,
        asOfDateIST: asOfDateIST,
        suoMotuPaid: false
      });

      let suoMotuCredit = null;
      if (baseCalc && baseCalc.compensationDue > 0) {
        for (let k = 0; k < compCredits.length; k++) {
          const c = compCredits[k];
          if (usedCompIdx.has(c._idx)) continue;
          if (c.bankId !== d.bankId) continue;
          const afterDeadline = calendarDaysBetweenIST(baseCalc.deadlineIST, c.txnDateIST) >= 0;
          const sameUtr = Boolean(d.utr && c.utr && d.utr === c.utr);
          const samePenalty = Math.abs(c.amount - baseCalc.compensationDue) < 0.01;
          if (afterDeadline && (sameUtr || samePenalty)) {
            suoMotuCredit = c;
            usedCompIdx.add(c._idx);
            break;
          }
        }
      }

      const finalCalc = calculateRbiClaim({
        txnDateIST: d.txnDateIST,
        category: d.category,
        reversalDateIST: rev ? rev.txnDateIST : null,
        asOfDateIST: asOfDateIST,
        suoMotuPaid: Boolean(suoMotuCredit)
      });

      d.rbiStatus = finalCalc.status;

      claims.push({
        claimKey: (d.utr || d.messageId || ('txn-' + d._idx)) + ':' + d.txnDateIST,
        messageId: d.messageId,
        bankId: d.bankId,
        bankName: d.bankName,
        accountLast4: d.accountLast4,
        amount: d.amount,
        counterparty: d.counterparty,
        vpa: d.vpa,
        utr: d.utr,
        txnDateIST: finalCalc.txnDateIST,
        category: finalCalc.category,
        tatDays: finalCalc.tatDays,
        tatLabel: finalCalc.tatLabel,
        deadlineIST: finalCalc.deadlineIST,
        reversalDateIST: finalCalc.reversalDateIST,
        reversalMessageId: rev ? rev.messageId : '',
        asOfDateIST: finalCalc.asOfDateIST,
        delayDays: finalCalc.delayDays,
        compensationDue: finalCalc.compensationDue,
        suoMotuPaid: finalCalc.suoMotuPaid,
        suoMotuAmount: suoMotuCredit ? suoMotuCredit.amount : 0,
        status: finalCalc.status,
        source: rev
          ? rev.inferredReversal
            ? 'UTR-matched reversal credit'
            : 'Auto-matched reversal'
          : d.type === 'FAILED'
            ? 'Bank failed-UPI alert'
            : 'User flagged failed'
      });
    }

    // 4. Compute concise rollup stats (especially sub-₹500 SMS-blind spend!)
    let totalDebitsAmount = 0;
    let totalDebitsCount = 0;
    let sub500DebitsAmount = 0;
    let sub500DebitsCount = 0;
    let todaySub500Amount = 0;
    let todaySub500Count = 0;
    let retrySuspectCount = 0;

    for (let i = 0; i < txns.length; i++) {
      const t = txns[i];
      if (t.type === 'DEBIT') {
        totalDebitsCount++;
        totalDebitsAmount += t.amount;
        if (t.amount <= subThreshold) {
          sub500DebitsCount++;
          sub500DebitsAmount += t.amount;
          if (t.txnDateIST === asOfDateIST) {
            todaySub500Count++;
            todaySub500Amount += t.amount;
          }
        }
        if (t.possibleRetry) retrySuspectCount++;
      }
    }

    const actionableClaims = claims.filter(function (c) {
      return c.status === 'CLAIM_DUE_LATE_REVERSAL' || c.status === 'OVERDUE_UNREVERSED';
    });
    const totalCompensationOwed = actionableClaims.reduce(function (sum, c) {
      return sum + c.compensationDue;
    }, 0);

    return {
      asOfDateIST: asOfDateIST,
      transactions: txns,
      claims: claims,
      actionableClaims: actionableClaims,
      summary: {
        totalTransactions: txns.length,
        totalDebitsCount: totalDebitsCount,
        totalDebitsAmount: Math.round(totalDebitsAmount * 100) / 100,
        sub500DebitsCount: sub500DebitsCount,
        sub500DebitsAmount: Math.round(sub500DebitsAmount * 100) / 100,
        todaySub500Count: todaySub500Count,
        todaySub500Amount: Math.round(todaySub500Amount * 100) / 100,
        retrySuspectCount: retrySuspectCount,
        pendingReversalsCount: claims.filter(function (c) {
          return c.status === 'OVERDUE_UNREVERSED' || c.status === 'WITHIN_TAT_WATCHING';
        }).length,
        actionableClaimsCount: actionableClaims.length,
        totalCompensationOwed: totalCompensationOwed
      }
    };
  }

  /* --------------------------------------------------------------------------
   * Formal RBI ₹100/Day Escalation Draft Generator
   * ------------------------------------------------------------------------*/

  function formatINR(amount) {
    const num = Number(amount) || 0;
    const parts = num.toFixed(num % 1 === 0 ? 0 : 2).split('.');
    let intPart = parts[0];
    if (intPart.length > 3) {
      const last3 = intPart.slice(-3);
      const rest = intPart.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
      intPart = rest + ',' + last3;
    }
    return '₹' + intPart + (parts[1] ? '.' + parts[1] : '');
  }

  function buildRbiClaimDraft(claim, userMeta) {
    const meta = userMeta || {};
    const bank = BANKS[claim.bankId] || BANKS.OTHER;
    const customerName = meta.customerName || '[Your Full Name]';
    const registeredMobile = meta.registeredMobile || '[Your Registered Mobile Number]';
    const priorTicketId = meta.priorTicketId || '[Optional: Level-1 Bank Ticket / SR Number]';
    const isUnreversed = !claim.reversalDateIST;

    const subject =
      'RBI TAT Compensation Claim (' +
      formatINR(claim.compensationDue) +
      ') — ' +
      (isUnreversed ? 'Unreversed' : 'Delayed') +
      ' Failed UPI Transaction | UTR ' +
      (claim.utr || 'Pending');

    const beneficiaryDisplay =
      claim.counterparty && claim.vpa && claim.counterparty.toLowerCase() !== claim.vpa.toLowerCase()
        ? claim.counterparty + ' (' + claim.vpa + ')'
        : claim.counterparty || claim.vpa || 'N/A';

    const lines = [
      'Dear ' + bank.name + ' Grievance Redressal / Nodal Officer Team,',
      '',
      isUnreversed
        ? 'I am writing regarding a failed UPI transaction from my account that has not yet been auto-reversed within the Reserve Bank of India (RBI) mandated Turn Around Time (TAT).'
        : 'I am writing regarding a failed UPI transaction from my account whose auto-reversal was delayed beyond the Reserve Bank of India (RBI) mandated Turn Around Time (TAT), without the mandatory suo motu compensation credit.',
      '',
      'Transaction & SLA Breach Details:',
      '- Bank: ' + bank.name,
      '- Account Ending: ' + (claim.accountLast4 ? 'XX' + claim.accountLast4 : '[Last 4 digits]'),
      '- Transaction Date (T): ' + claim.txnDateIST + ' (IST)',
      '- Transaction Amount: ' + formatINR(claim.amount),
      '- UPI Reference / UTR / RRN: ' + (claim.utr || '[12-digit UTR from UPI app]'),
      '- Beneficiary / VPA: ' + beneficiaryDisplay,
      '- Transaction Category: ' + (claim.category === 'P2M' ? 'UPI Merchant / PoS (P2M)' : 'UPI Person-to-Person (P2P)'),
      '- Applicable RBI TAT Deadline: ' + claim.deadlineIST + ' (' + claim.tatLabel + ')',
      '- Actual Reversal Date: ' + (claim.reversalDateIST || 'NOT YET REVERSED (as of ' + claim.asOfDateIST + ')'),
      '- Calendar Days Delayed Past TAT: ' + claim.delayDays + ' ' + (claim.delayDays === 1 ? 'day' : 'days'),
      '- Statutory RBI Compensation Due (@ ₹100/calendar day): ' + formatINR(claim.compensationDue),
      '- Prior Complaint / SR Reference (if any): ' + priorTicketId,
      '',
      'Regulatory Basis:',
      'Under the Reserve Bank of India (Digital Payments – Customer Protection) Directions, 2026 (Notification No. RBI/DPSS/2026-27/484 dated December 24, 2026), superseding and consolidating Circular DPSS.CO.PD No.629/02.01.014/2019-20, failed ' +
        (claim.category === 'P2M' ? 'UPI merchant (P2M)' : 'UPI person-to-person (P2P)') +
        ' transactions must be auto-reversed within ' +
        claim.tatLabel +
        '. Any delay beyond the stipulated TAT attracts mandatory suo motu compensation of ₹100 per calendar day of delay, credited directly to the customer without requiring a manual claim.',
      '',
      'Action Requested:',
      isUnreversed
        ? '1. Immediately reverse the debited principal amount of ' + formatINR(claim.amount) + ' to my account.'
        : '1. Confirm receipt of this grievance and verify the delayed reversal date (' + claim.reversalDateIST + ').',
      '2. Credit the statutory RBI TAT delay compensation of ' +
        formatINR(claim.compensationDue) +
        (isUnreversed ? ' (plus ₹100 for each additional calendar day until final reversal)' : '') +
        ' to my account ending ' +
        (claim.accountLast4 ? 'XX' + claim.accountLast4 : '[Last 4 digits]') +
        '.',
      '3. Share the formal complaint/service request tracking number for this ticket.',
      '',
      'Please treat this as a formal grievance. If this matter is not resolved satisfactorily within 30 days, I will escalate it with the UTR and email audit trail to the Reserve Bank – Integrated Ombudsman Scheme via https://cms.rbi.org.in/.',
      '',
      'Regards,',
      customerName,
      'Registered Mobile: ' + registeredMobile,
      '',
      '---',
      'Note before sending (delete this note): ' + bank.escalationNote
    ];

    return {
      to: bank.grievanceEmail,
      portalUrl: bank.grievancePortal,
      tollFree: bank.tollFree,
      subject: subject,
      body: lines.join('\n')
    };
  }

  /* --------------------------------------------------------------------------
   * Sample Demo Fixture Generator (for Safe Screen-Recording & Playground)
   * ------------------------------------------------------------------------*/

  function getDemoEmails(referenceDateIST) {
    const today = toISTDateString(referenceDateIST || new Date());
    const d0 = today;
    const d1 = addCalendarDaysIST(today, -1);
    const d2 = addCalendarDaysIST(today, -2);
    const d5 = addCalendarDaysIST(today, -5);
    const d7 = addCalendarDaysIST(today, -7);

    function toDdMmYy(iso) {
      const p = iso.split('-');
      return p[2] + '-' + p[1] + '-' + p[0].slice(2);
    }

    return [
      {
        messageId: 'demo-hdfc-chai-1',
        from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>',
        subject: 'You have done a UPI txn. Check details!',
        date: d0 + 'T09:14:00+05:30',
        body:
          'Dear Customer,\n\nRs.45.00 has been debited from account **4821 to VPA paytmqr28100505@paytm THIRD WAVE COFFEE on ' +
          toDdMmYy(d0) +
          '. Your UPI transaction reference number is 636210045001. Please call on 18002586161 to report if this transaction was not authorized by you.\n\nWarm Regards,\nHDFC Bank'
      },
      {
        messageId: 'demo-hdfc-zepto-2',
        from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.bank.in>',
        subject: 'Account update for your HDFC Bank A/c',
        date: d0 + 'T11:42:00+05:30',
        body:
          'Dear Customer,\n\nRs.289.00 is debited from your account ending 4821 towards VPA zepto.rzp@icici ZEPTO MARKETPLACE PVT LTD on ' +
          toDdMmYy(d0) +
          '. Your UPI transaction reference number is 636210045002.\n\nWarm Regards,\nHDFC Bank'
      },
      {
        messageId: 'demo-hdfc-retry-3a',
        from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>',
        subject: 'You have done a UPI txn. Check details!',
        date: d0 + 'T14:20:00+05:30',
        body:
          'Dear Customer,\n\nRs.350.00 has been debited from account **4821 to VPA rahul.sharma@oksbi RAHUL SHARMA on ' +
          toDdMmYy(d0) +
          '. Your UPI transaction reference number is 636210045003.\n\nWarm Regards,\nHDFC Bank'
      },
      {
        messageId: 'demo-hdfc-retry-3b',
        from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>',
        subject: 'You have done a UPI txn. Check details!',
        date: d0 + 'T14:22:00+05:30',
        body:
          'Dear Customer,\n\nRs.350.00 has been debited from account **4821 to VPA rahul.sharma@oksbi RAHUL SHARMA on ' +
          toDdMmYy(d0) +
          '. Your UPI transaction reference number is 636210045004.\n\nWarm Regards,\nHDFC Bank'
      },
      {
        messageId: 'demo-icici-auto-4',
        from: 'ICICI Bank Alerts <alerts@icici.bank.in>',
        subject: 'ICICI Bank Account Alert — UPI Debit',
        date: d0 + 'T18:05:00+05:30',
        body:
          'Dear Customer, Your ICICI Bank Account XX9012 is debited for INR 199.00 on ' +
          toDdMmYy(d0) +
          ' via UPI. Info: UPI/P2M/636210045005/SPOTIFY INDIA. Beneficiary VPA spotify@okicici. Reference No: 636210045005.'
      },
      {
        messageId: 'demo-hdfc-late-debit-5',
        from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>',
        subject: 'You have done a UPI txn. Check details!',
        date: d5 + 'T20:10:00+05:30',
        body:
          'Dear Customer,\n\nRs.480.00 has been debited from account **4821 to VPA ananya.m@okaxis ANANYA MEHTA on ' +
          toDdMmYy(d5) +
          '. Your UPI transaction reference number is 635710099111.\n\nWarm Regards,\nHDFC Bank'
      },
      {
        messageId: 'demo-hdfc-late-rev-5',
        from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.bank.in>',
        subject: 'Update on your UPI transaction — Reversal processed',
        date: d1 + 'T10:30:00+05:30',
        body:
          'Dear Customer,\n\nThe debited amount of Rs.480.00 for your failed UPI transaction has been reversed and credited to your account **4821 on ' +
          toDdMmYy(d1) +
          '. Reversal reference number: 635710099111. VPA: ananya.m@okaxis.\n\nWarm Regards,\nHDFC Bank'
      },
      {
        messageId: 'demo-hdfc-pending-p2m-6',
        from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>',
        subject: 'Failed UPI Transaction Alert — Reversal Under Process',
        date: d7 + 'T19:45:00+05:30',
        body:
          'Dear Customer,\n\nYour UPI transaction failed for Rs.1,250.00 debited from account **4821 to VPA swiggy@axisbank SWIGGY LIMITED on ' +
          toDdMmYy(d7) +
          '. Beneficiary account not credited. Your UPI transaction reference number is 635510088222. Reversal is under process.\n\nWarm Regards,\nHDFC Bank'
      },
      {
        messageId: 'demo-hdfc-ontime-debit-7',
        from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>',
        subject: 'You have done a UPI txn. Check details!',
        date: d2 + 'T13:15:00+05:30',
        body:
          'Dear Customer,\n\nRs.150.00 has been debited from account **4821 to VPA vikram.rao@ybl VIKRAM RAO on ' +
          toDdMmYy(d2) +
          '. Your UPI transaction reference number is 636010077333.\n\nWarm Regards,\nHDFC Bank'
      },
      {
        messageId: 'demo-hdfc-ontime-rev-7',
        from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>',
        subject: 'UPI Reversal Credited',
        date: d1 + 'T08:00:00+05:30',
        body:
          'Dear Customer,\n\nAuto-reversal of Rs.150.00 credited to your HDFC Bank account **4821 on ' +
          toDdMmYy(d1) +
          ' for failed UPI Ref 636010077333.\n\nWarm Regards,\nHDFC Bank'
      }
    ];
  }

  return {
    VERSION: VERSION,
    BANKS: BANKS,
    SUPPORTED_BANK_IDS: SUPPORTED_BANK_IDS,
    RBI_PENALTY_PER_DAY_INR: RBI_PENALTY_PER_DAY_INR,
    DEFAULT_SUB_SMS_THRESHOLD_INR: DEFAULT_SUB_SMS_THRESHOLD_INR,
    sanitizeSheetText: sanitizeSheetText,
    toISTDateString: toISTDateString,
    toISTTimestampString: toISTTimestampString,
    addCalendarDaysIST: addCalendarDaysIST,
    calendarDaysBetweenIST: calendarDaysBetweenIST,
    extractEmailAddress: extractEmailAddress,
    detectBank: detectBank,
    buildGmailSearchQuery: buildGmailSearchQuery,
    parseUpiEmail: parseUpiEmail,
    calculateRbiClaim: calculateRbiClaim,
    analyzeTransactions: analyzeTransactions,
    buildRbiClaimDraft: buildRbiClaimDraft,
    formatINR: formatINR,
    getDemoEmails: getDemoEmails
  };
})();
