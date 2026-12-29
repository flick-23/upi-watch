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
