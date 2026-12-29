/**
 * ============================================================================
 * UPI WATCH — Production Gmail & Google Sheets Automation (Google Apps Script V8)
 * ============================================================================
 * Solves two problems in one self-hosted script inside YOUR Google account:
 *  1. Sub-₹500 UPI Alert Replacement: HDFC (Jan 1, 2027) & ICICI (Jan 7, 2027)
 *     stop SMS alerts for UPI <= ₹500, while bank email alerts remain mandatory.
 *     Parses verified bank emails (including .bank.in), logs every rupee into
 *     Google Sheets, labels Gmail (`UPI-Watch/Sub-500` for native Gmail mobile
 *     notifications), sends optional phone push (ntfy/Telegram), and emails a
 *     rolling 9 PM IST daily digest.
 *  2. RBI ₹100/Day Failed-UPI Reversal Tracker (RBI/DPSS/2026-27/484, Dec 24, 2026):
 *     Reconciles reversals (including UTR-matched credits and split/partial
 *     reversals), coalesces duplicate DEBIT + FAILED alerts, tracks T+1 (P2P)
 *     and T+5 (P2M) calendar-day SLAs in IST, detects suo-motu underpayments,
 *     and creates/updates ready-to-review Gmail Drafts (NEVER auto-sends!).
 *
 * Production Hardening:
 *  - Timestamp-cursor polling (`after:<epoch - 600>`) + message-ID dedup so
 *    grouped Gmail bank threads NEVER lose new UPI alerts
 *  - Chunked Sheets writes + `SpreadsheetApp.flush()` before cursor advance
 *  - Resumable 90-day backfill (`BACKFILL_STATE`) with 4-minute runtime budget
 *  - `Unparsed` quarantine tab so verified bank alerts that fail parsing stay visible
 *  - Idle-tick reconcile skip + single-RPC label lookup (stays well under 90m/day quota)
 *  - Unified LockService guard, UTF-8 byte-bounded PropertiesService (< 7.5 KB),
 *    plain-text IST date storage, DKIM/DMARC rejection, and CSV formula sanitization
 * ============================================================================
 */

/* global GmailApp, SpreadsheetApp, PropertiesService, ScriptApp, LockService, UrlFetchApp, Session, Logger, UpiWatchCore */

var CONFIG = {
  // Banks to monitor (covers legacy domains AND official RBI .bank.in domains)
  BANKS: ['HDFC', 'ICICI', 'SBI', 'AXIS', 'KOTAK', 'IDFC', 'FEDERAL', 'YES'],

  // Amount threshold (₹) where bank SMS alerts stop (HDFC & ICICI = ₹500)
  SUB_SMS_THRESHOLD_INR: 500,

  // Days of past bank emails to scan on initial setup (catches retroactive late reversals)
  INITIAL_LOOKBACK_DAYS: 90,

  // Safety lookback (days) if cursor is missing
  INCREMENTAL_LOOKBACK_DAYS: 14,

  // Background poll frequency in minutes (valid GAS values: 1, 5, 10, 15, 30)
  POLL_INTERVAL_MINUTES: 5,

  // Daily sub-₹500 spend + RBI claims summary email hour in IST (0–23, or -1 to disable)
  DAILY_DIGEST_HOUR_IST: 21,

  // Auto-create ready-to-review Gmail Drafts for overdue/late failed UPI claims (NEVER auto-sends)
  AUTO_CREATE_RBI_GMAIL_DRAFTS: true,

  // Minutes window to flag identical amount + VPA debits as a "Possible Failed Retry"
  RETRY_SUSPECT_WINDOW_MINUTES: 5,

  // OPTIONAL: Instant phone push via free https://ntfy.sh app (use a long random topic!)
  NTFY_TOPIC: '',
  NTFY_SERVER: 'https://ntfy.sh',
  NTFY_AUTH_TOKEN: '',
  PUSH_ONLY_SUB_500: true,

  // OPTIONAL: Instant Telegram push alerts (leave blank to disable)
  TELEGRAM_BOT_TOKEN: '',
  TELEGRAM_CHAT_ID: '',

  // OPTIONAL: Pre-fill your name & phone inside generated RBI claim Gmail Drafts
  CUSTOMER_NAME: '',
  REGISTERED_MOBILE: ''
};

var RUNTIME_LIMITS = {
  PAGE_SIZE: 100,
  MAX_PAGES_PER_RUN: 5,
  FLUSH_BATCH_SIZE: 25,
  MAX_RUNTIME_MS: 240000, // 4-minute soft budget (GAS hard limit is 6 minutes)
  CURSOR_OVERLAP_SEC: 600, // 10-minute overlap for Gmail indexing jitter
  MAX_PROP_BYTES: 7500 // well under Google Apps Script's 9,216-byte property cap
};

var LABELS = {
  ROOT: 'UPI-Watch',
  SUB_500: 'UPI-Watch/Sub-500',
  RBI_CLAIM_DUE: 'UPI-Watch/RBI-Claim-Due',
  UNPARSED: 'UPI-Watch/Unparsed',
  FLAG_FAILED: 'UPI-Watch/Flag-Failed'
};

var PROP_KEYS = {
  SPREADSHEET_ID: 'UPI_WATCH_SPREADSHEET_ID',
  OWNER_EMAIL: 'UPI_WATCH_OWNER_EMAIL',
  DRAFTED_CLAIMS: 'UPI_WATCH_DRAFTED_CLAIMS_JSON',
  PUSHED_MSG_IDS: 'UPI_WATCH_PUSHED_MSG_IDS_JSON',
  LAST_SYNC_EPOCH_SEC: 'UPI_WATCH_LAST_SYNC_EPOCH_SEC',
  LAST_DAILY_SWEEP_DATE: 'UPI_WATCH_LAST_DAILY_SWEEP_DATE',
  LAST_RECONCILE_DATE: 'UPI_WATCH_LAST_RECONCILE_DATE',
  LAST_DIGEST_EPOCH_MS: 'UPI_WATCH_LAST_DIGEST_EPOCH_MS',
  BACKFILL_STATE: 'UPI_WATCH_BACKFILL_STATE_JSON',
  DIRTY_RECONCILE: 'UPI_WATCH_DIRTY_RECONCILE',
  INITIALIZED: 'UPI_WATCH_INITIALIZED',
  LAST_SYNC_STATUS: 'UPI_WATCH_LAST_SYNC_STATUS'
};

var SHEETS = {
  DASHBOARD: 'Dashboard',
  TRANSACTIONS: 'Transactions',
  CLAIMS: 'RBI Claims',
  UNPARSED: 'Unparsed'
};

var TXN_HEADERS = [
  'Timestamp (IST)',
  'Date (IST)',
  'Bank',
  'Type',
  'Amount (₹)',
  'Sub-SMS?',
  'Account',
  'Counterparty',
  'UPI ID (VPA)',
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
  'UPI ID (VPA)',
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

var UNPARSED_HEADERS = [
  'Date (IST)',
  'Bank',
  'Subject',
  'Email Link',
  'Message ID'
];

var LOCK_DEPTH_ = 0;

/* ============================================================================
 * ONE-CLICK SETUP (First function so Apps Script defaults the Run dropdown to `setup`)
 * ==========================================================================*/

/**
 * Run this ONCE after pasting Code.gs into Apps Script.
 * Creates Gmail labels, sets up the Google Sheet, initializes a resumable 90-day
 * backfill, and installs the background sync + daily digest triggers.
 */
function setup() {
  return withUserLock_(function () {
    ensureGmailLabels_();
    var ss = getOrCreateSpreadsheet_();
    ensureSheetStructure_(ss);
    installTriggers_();

    var props = PropertiesService.getUserProperties();
    var ownerEmail = getOwnerEmail_(props);
    if (ownerEmail) {
      props.setProperty(PROP_KEYS.OWNER_EMAIL, ownerEmail);
    }

    var nowEpochSec = Math.floor(Date.now() / 1000);
    var isFirstRun = !props.getProperty(PROP_KEYS.INITIALIZED);

    if (isFirstRun) {
      var lookbackDays = Math.max(1, Number(CONFIG.INITIAL_LOOKBACK_DAYS) || 90);
      var backfillState = {
        active: true,
        beforeEpochSec: nowEpochSec + 60,
        targetEpochSec: nowEpochSec - lookbackDays * 86400
      };
      props.setProperty(PROP_KEYS.BACKFILL_STATE, JSON.stringify(backfillState));
      props.setProperty(PROP_KEYS.LAST_SYNC_EPOCH_SEC, String(nowEpochSec));
    }

    var summary = syncUpiAlertsInternal_(true); // suppress push alerts during setup/backfill
    props.setProperty(PROP_KEYS.INITIALIZED, new Date().toISOString());

    var bfAfter = safeJsonParse_(props.getProperty(PROP_KEYS.BACKFILL_STATE), null);
    var stillBackfilling = Boolean(bfAfter && bfAfter.active);

    var msg =
      'UPI Watch v' + UpiWatchCore.VERSION + ' is live!\n\n' +
      'Google Sheet: ' + ss.getUrl() + '\n' +
      'Scanned: ' + summary.newCount + ' new UPI emails (' + summary.totalTransactions + ' total tracked)\n' +
      'Sub-₹' + CONFIG.SUB_SMS_THRESHOLD_INR + ' debits tracked: ' + summary.sub500DebitsCount +
      ' (' + UpiWatchCore.formatINR(summary.sub500DebitsAmount) + ')\n' +
      'Actionable RBI ₹100/day claims: ' + summary.actionableClaimsCount +
      ' (' + UpiWatchCore.formatINR(summary.totalCompensationOwed) + ' owed)\n' +
      (summary.unparsedCount > 0
        ? 'Unparsed verified bank emails quarantined: ' + summary.unparsedCount + ' (see Unparsed tab)\n'
        : '') +
      (stillBackfilling
        ? '\nNote: Your ' + CONFIG.INITIAL_LOOKBACK_DAYS + '-day backfill paused safely within Apps Script limits and will resume automatically on the next ' + CONFIG.POLL_INTERVAL_MINUTES + '-min sync (push alerts stay muted until backfill finishes).\n'
        : '') +
      '\nBackground triggers installed: Sync every ' + CONFIG.POLL_INTERVAL_MINUTES + ' min' +
      (CONFIG.DAILY_DIGEST_HOUR_IST >= 0 ? ' + Daily Digest at ' + CONFIG.DAILY_DIGEST_HOUR_IST + ':00 IST.' : '.') +
      '\nTip: Refresh your Google Sheet tab to see the "UPI Watch" menu.';

    Logger.log(msg);

    var shownDialog = false;
    if (SpreadsheetApp.getActiveSpreadsheet()) {
      try {
        SpreadsheetApp.getUi().alert('UPI Watch Setup Complete', msg, SpreadsheetApp.getUi().ButtonSet.OK);
        shownDialog = true;
      } catch (e) {
        // Apps Script editor toolbar run cannot call getUi().alert() — fall back to email confirmation
      }
    }
    if (!shownDialog && ownerEmail) {
      try {
        GmailApp.sendEmail(ownerEmail, 'UPI Watch is ready — Your Ledger & RBI Tracker link', msg);
      } catch (mailErr) {
        Logger.log('Setup confirmation email skipped: ' + mailErr);
      }
    }
    return summary;
  });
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
      try {
        PropertiesService.getUserProperties().setProperty(PROP_KEYS.DIRTY_RECONCILE, '1');
      } catch (propErr) {
        // Simple trigger may lack property scope in rare cases; daily reconcile still catches it
      }
      e.source.toast(
        'Saved! Click "UPI Watch → Recalculate RBI Claims & Draft Emails" now, or wait for the next auto-sync.',
        'UPI Watch',
        5
      );
    }
  } catch (err) {
    // Best-effort UI toast only
  }
}

function runDiagnostics() {
  var triggers = ScriptApp.getProjectTriggers().map(function (t) {
    return t.getHandlerFunction();
  });
  var props = PropertiesService.getUserProperties();
  var ss = getOrCreateSpreadsheet_();
  var lastEpoch = Number(props.getProperty(PROP_KEYS.LAST_SYNC_EPOCH_SEC)) || 0;
  var bf = safeJsonParse_(props.getProperty(PROP_KEYS.BACKFILL_STATE), null);
  var query = UpiWatchCore.buildGmailSearchQuery(
    CONFIG.BANKS,
    CONFIG.INCREMENTAL_LOOKBACK_DAYS,
    lastEpoch > 0 ? { afterEpochSec: Math.max(0, lastEpoch - RUNTIME_LIMITS.CURSOR_OVERLAP_SEC) } : undefined
  );
  var unparsedSheet = ss.getSheetByName(SHEETS.UNPARSED);
  var unparsedRows = unparsedSheet && unparsedSheet.getLastRow() > 1 ? unparsedSheet.getLastRow() - 1 : 0;

  var report = [
    'UPI Watch v' + UpiWatchCore.VERSION + ' Diagnostics',
    '----------------------------------------',
    'Spreadsheet: ' + ss.getUrl(),
    'Active Triggers: ' + (triggers.length ? triggers.join(', ') : 'NONE — run Setup!'),
    'Banks Monitored: ' + CONFIG.BANKS.join(', '),
    'Sub-SMS Threshold: ₹' + CONFIG.SUB_SMS_THRESHOLD_INR,
    'Push Channel: ' + (CONFIG.NTFY_TOPIC ? 'ntfy.sh (configured)' : (CONFIG.TELEGRAM_BOT_TOKEN && CONFIG.TELEGRAM_CHAT_ID ? 'Telegram (configured)' : 'Disabled (Gmail Label / Email Digest + Sheet)')),
    'Backfill Status: ' + (bf && bf.active ? 'In progress (auto-resuming)' : 'Complete'),
    'Unparsed Bank Alerts: ' + unparsedRows,
    'Last Sync Status: ' + (props.getProperty(PROP_KEYS.LAST_SYNC_STATUS) || 'Not run yet'),
    'Next Incremental Gmail Query:\n' + query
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
    var noCfg = 'No external push channel configured. Use Gmail mobile label notifications on "UPI-Watch/Sub-500", or set NTFY_TOPIC / TELEGRAM_BOT_TOKEN in CONFIG.';
    Logger.log(noCfg);
    try {
      SpreadsheetApp.getUi().alert('UPI Watch Push Test', noCfg, SpreadsheetApp.getUi().ButtonSet.OK);
    } catch (e) {}
    return false;
  }
  var ok = sendPushMessage_(
    'UPI Watch Test Alert (₹' + CONFIG.SUB_SMS_THRESHOLD_INR + ')',
    'Push alerts are working! Sub-₹' + CONFIG.SUB_SMS_THRESHOLD_INR + ' UPI debits & RBI ₹100/day claims will land here.'
  );
  var feedback = ok
    ? 'Test push sent successfully (HTTP 2xx).'
    : 'Test push failed — check Apps Script Execution Log for the HTTP status code and verify your topic/token.';
  Logger.log(feedback);
  try {
    SpreadsheetApp.getUi().alert('UPI Watch Push Test', feedback, SpreadsheetApp.getUi().ButtonSet.OK);
  } catch (e) {}
  return ok;
}

function uninstallTriggers() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    var fn = triggers[i].getHandlerFunction();
    if (fn === 'syncUpiAlerts' || fn === 'sendDailyDigest') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  Logger.log('Removed UPI Watch background triggers.');
}

function installTriggers_() {
  uninstallTriggers();

  var mins = Number(CONFIG.POLL_INTERVAL_MINUTES) || 5;
  if ([1, 5, 10, 15, 30].indexOf(mins) === -1) mins = 5;

  ScriptApp.newTrigger('syncUpiAlerts')
    .timeBased()
    .everyMinutes(mins)
    .create();

  var digestHour = Number(CONFIG.DAILY_DIGEST_HOUR_IST);
  if (
    isFinite(digestHour) &&
    Math.floor(digestHour) === digestHour &&
    digestHour >= 0 &&
    digestHour <= 23
  ) {
    ScriptApp.newTrigger('sendDailyDigest')
      .timeBased()
      .inTimezone('Asia/Kolkata')
      .atHour(digestHour)
      .everyDays(1)
      .create();
  }
}

/* ============================================================================
 * MAIN TIMESTAMP-CURSOR SYNC & RECONCILIATION LOOP
 * ==========================================================================*/

function syncUpiAlerts() {
  return withUserLock_(function () {
    return syncUpiAlertsInternal_(false);
  });
}

function syncUpiAlertsInternal_(suppressPush) {
  var startedMs = Date.now();
  var props = PropertiesService.getUserProperties();
  var labels = ensureGmailLabels_();
  var ss = getOrCreateSpreadsheet_();
  ensureSheetStructure_(ss);

  var txnSheet = ss.getSheetByName(SHEETS.TRANSACTIONS);
  var unparsedSheet = ss.getSheetByName(SHEETS.UNPARSED);
  var existingMap = readExistingTransactionsMap_(txnSheet);
  var existingUnparsedMap = readExistingUnparsedMap_(unparsedSheet);
  var ownerEmail = getOwnerEmail_(props);
  var todayIST = UpiWatchCore.toISTDateString(new Date());
  var nowEpochSec = Math.floor(Date.now() / 1000);

  var bfState = safeJsonParse_(props.getProperty(PROP_KEYS.BACKFILL_STATE), null);
  var isBackfilling = Boolean(bfState && bfState.active);
  var effectiveSuppressPush = Boolean(suppressPush || isBackfilling);

  var lastSyncEpochSec = Number(props.getProperty(PROP_KEYS.LAST_SYNC_EPOCH_SEC)) || 0;
  var lastDailySweepDate = props.getProperty(PROP_KEYS.LAST_DAILY_SWEEP_DATE) || '';
  var needDailySafetySweep = lastDailySweepDate !== todayIST && !isBackfilling;

  // Build search plan:
  //  - Incremental cursor query (`after:<lastSync - 600>`, or 48h once/day safety sweep)
  //  - If 90-day backfill is active, backward slice (`after:<target> before:<before>`)
  //  - Single-message `UPI-Watch/Flag-Failed` threads
  var searchPlans = [];
  if (isBackfilling) {
    searchPlans.push({
      mode: 'backfill',
      query: UpiWatchCore.buildGmailSearchQuery(CONFIG.BANKS, 0, {
        afterEpochSec: bfState.targetEpochSec,
        beforeEpochSec: bfState.beforeEpochSec
      })
    });
  } else if (lastSyncEpochSec > 0) {
    var cursorAfter = needDailySafetySweep
      ? Math.max(0, nowEpochSec - 48 * 3600)
      : Math.max(0, lastSyncEpochSec - RUNTIME_LIMITS.CURSOR_OVERLAP_SEC);
    searchPlans.push({
      mode: 'incremental',
      query: UpiWatchCore.buildGmailSearchQuery(CONFIG.BANKS, 0, { afterEpochSec: cursorAfter })
    });
  } else {
    searchPlans.push({
      mode: 'incremental',
      query: UpiWatchCore.buildGmailSearchQuery(CONFIG.BANKS, CONFIG.INCREMENTAL_LOOKBACK_DAYS)
    });
  }

  var pausedAtBudget = false;
  var totalNewCount = 0;
  var totalUnparsedCount = 0;
  var flagUpdated = false;
  var newlyParsed = [];
  var messageIdToThread = {};
  var seenThreadIds = {};
  var oldestBackfillEpochSec = isBackfilling ? bfState.beforeEpochSec : 0;
  var backfillCompletedAllPages = isBackfilling;

  var pendingRows = [];
  var pendingUnparsedRows = [];

  function flushPending_() {
    if (pendingRows.length > 0) {
      var startRow = txnSheet.getLastRow() + 1;
      txnSheet.getRange(startRow, 1, pendingRows.length, TXN_HEADERS.length).setValues(pendingRows);
      formatTransactionRows_(txnSheet, startRow, pendingRows.length);
      totalNewCount += pendingRows.length;
      pendingRows = [];
    }
    if (pendingUnparsedRows.length > 0 && unparsedSheet) {
      var uStart = unparsedSheet.getLastRow() + 1;
      unparsedSheet.getRange(uStart, 1, pendingUnparsedRows.length, UNPARSED_HEADERS.length).setValues(pendingUnparsedRows);
      totalUnparsedCount += pendingUnparsedRows.length;
      pendingUnparsedRows = [];
    }
    if (typeof SpreadsheetApp.flush === 'function') {
      SpreadsheetApp.flush();
    }
  }

  function processThreadBatch_(batch, mode) {
    if (!batch || !batch.length) return;
    var messagesPerThread =
      typeof GmailApp.getMessagesForThreads === 'function'
        ? GmailApp.getMessagesForThreads(batch)
        : batch.map(function (t) {
            return t.getMessages();
          });

    var sub500Threads = [];
    var rootThreads = [];
    var unparsedThreads = [];

    for (var i = 0; i < batch.length; i++) {
      if (Date.now() - startedMs > RUNTIME_LIMITS.MAX_RUNTIME_MS) {
        pausedAtBudget = true;
        if (mode === 'backfill') backfillCompletedAllPages = false;
        break;
      }

      var thread = batch[i];
      var tid = thread.getId();
      if (seenThreadIds[tid]) continue;
      seenThreadIds[tid] = true;

      var messages = messagesPerThread[i] || [];
      var threadLabels = thread.getLabels().map(function (l) {
        return l.getName();
      });
      var hasFlagLabel = threadLabels.indexOf(LABELS.FLAG_FAILED) !== -1;
      // B2 guard: NEVER apply a thread-level Flag-Failed label to multi-message grouped bank threads!
      var safeThreadFlagFailed = hasFlagLabel && messages.length === 1;
      if (hasFlagLabel && messages.length > 1) {
        Logger.log(
          'Skipped thread-level Flag-Failed on multi-message thread ' +
            tid +
            ' (' + messages.length + ' messages). Use per-row "Mark Failed" checkbox in Transactions instead.'
        );
      }

      var threadHadParsed = false;
      var threadHadSub500 = false;
      var threadHadUnparsed = false;

      // Walk messages newest-first so incremental polling sees fresh arrivals immediately
      for (var j = messages.length - 1; j >= 0; j--) {
        var msg = messages[j];
        var msgId = msg.getId();
        var msgDateObj = msg.getDate();
        var msgEpochSec = msgDateObj ? Math.floor(msgDateObj.getTime() / 1000) : nowEpochSec;
        if (mode === 'backfill' && msgEpochSec > 0 && msgEpochSec < oldestBackfillEpochSec) {
          oldestBackfillEpochSec = msgEpochSec;
        }

        messageIdToThread[msgId] = thread;

        if (existingMap[msgId]) {
          if (safeThreadFlagFailed && !existingMap[msgId].userFlaggedFailed && existingMap[msgId].rowIndex >= 2) {
            txnSheet.getRange(existingMap[msgId].rowIndex, 13).setValue(true);
            existingMap[msgId].userFlaggedFailed = true;
            flagUpdated = true;
          }
          continue;
        }

        // B14 guard: Reject emails that explicitly failed DMARC/DKIM authentication
        if (!passesEmailAuthHeader_(msg)) {
          Logger.log('Skipped message ' + msgId + ' due to failed DMARC/DKIM Authentication-Results header.');
          continue;
        }

        var fromStr = msg.getFrom();
        var subjStr = msg.getSubject();
        var bodyStr = msg.getPlainBody() || msg.getBody();

        var parsed = UpiWatchCore.parseUpiEmail(
          {
            messageId: msgId,
            threadId: tid,
            from: fromStr,
            subject: subjStr,
            body: bodyStr,
            date: msgDateObj,
            userFlaggedFailed: safeThreadFlagFailed
          },
          {
            subSmsThreshold: CONFIG.SUB_SMS_THRESHOLD_INR,
            allowUnverifiedSender: false
          }
        );

        if (!parsed) {
          // TRIZ #1 / B1: Quarantine unparsed verified bank alerts mentioning a rupee amount or 12-digit ref
          if (!existingUnparsedMap[msgId] && shouldQuarantineUnparsed_(fromStr, subjStr, bodyStr)) {
            var bankCheck = UpiWatchCore.detectBank(fromStr, subjStr, bodyStr, false);
            var uLink = buildGmailMessageUrl_(ownerEmail, msgId);
            pendingUnparsedRows.push([
              "'" + (UpiWatchCore.toISTDateString(msgDateObj) || todayIST),
              UpiWatchCore.sanitizeSheetText(bankCheck.bankId),
              UpiWatchCore.sanitizeSheetText(subjStr || '(No Subject)'),
              '=HYPERLINK("' + uLink + '", "Open")',
              msgId
            ]);
            existingUnparsedMap[msgId] = true;
            threadHadUnparsed = true;
          }
          continue;
        }

        threadHadParsed = true;
        if ((parsed.type === 'DEBIT' || parsed.type === 'FAILED') && parsed.isSub500) {
          threadHadSub500 = true;
        }

        var gmailLink = buildGmailMessageUrl_(ownerEmail, msgId);
        pendingRows.push([
          "'" + parsed.timestampIST,
          "'" + parsed.txnDateIST,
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

        if (pendingRows.length >= RUNTIME_LIMITS.FLUSH_BATCH_SIZE) {
          flushPending_();
        }
      }

      if (threadHadParsed) rootThreads.push(thread);
      if (threadHadSub500) sub500Threads.push(thread);
      if (threadHadUnparsed) unparsedThreads.push(thread);
    }

    // Flush rows to Sheets BEFORE applying labels or advancing cursors (B3)
    flushPending_();

    applyLabelToThreads_(labels.ROOT, rootThreads);
    applyLabelToThreads_(labels.SUB_500, sub500Threads);
    applyLabelToThreads_(labels.UNPARSED, unparsedThreads);
  }

  // Execute primary search plan (incremental or backfill)
  for (var p = 0; p < searchPlans.length; p++) {
    var plan = searchPlans[p];
    for (var page = 0; page < RUNTIME_LIMITS.MAX_PAGES_PER_RUN; page++) {
      if (Date.now() - startedMs > RUNTIME_LIMITS.MAX_RUNTIME_MS) {
        pausedAtBudget = true;
        if (plan.mode === 'backfill') backfillCompletedAllPages = false;
        break;
      }
      var batch = GmailApp.search(plan.query, page * RUNTIME_LIMITS.PAGE_SIZE, RUNTIME_LIMITS.PAGE_SIZE);
      if (!batch || !batch.length) break;
      processThreadBatch_(batch, plan.mode);
      if (pausedAtBudget) break;
      if (batch.length < RUNTIME_LIMITS.PAGE_SIZE) break;
      // Hit MAX_PAGES_PER_RUN with a full page -> more backfill pages remain
      if (plan.mode === 'backfill' && page === RUNTIME_LIMITS.MAX_PAGES_PER_RUN - 1) {
        backfillCompletedAllPages = false;
        pausedAtBudget = true;
      }
    }
  }

  // Also check single-message user-flagged threads (`label:"UPI-Watch/Flag-Failed"`)
  if (!pausedAtBudget && Date.now() - startedMs < RUNTIME_LIMITS.MAX_RUNTIME_MS) {
    var flaggedBatch = GmailApp.search('label:"' + LABELS.FLAG_FAILED + '"', 0, 50);
    if (flaggedBatch && flaggedBatch.length) {
      processThreadBatch_(flaggedBatch, 'flagged');
    }
  }

  // Persist cursor state ONLY AFTER confirmed flush (B3, B4)
  if (isBackfilling) {
    if (backfillCompletedAllPages && !pausedAtBudget) {
      props.setProperty(PROP_KEYS.BACKFILL_STATE, JSON.stringify({ active: false, completedAt: new Date().toISOString() }));
    } else if (oldestBackfillEpochSec > bfState.targetEpochSec && oldestBackfillEpochSec < bfState.beforeEpochSec) {
      bfState.beforeEpochSec = oldestBackfillEpochSec;
      props.setProperty(PROP_KEYS.BACKFILL_STATE, JSON.stringify(bfState));
    }
  } else if (!pausedAtBudget) {
    props.setProperty(PROP_KEYS.LAST_SYNC_EPOCH_SEC, String(nowEpochSec));
    if (needDailySafetySweep) {
      props.setProperty(PROP_KEYS.LAST_DAILY_SWEEP_DATE, todayIST);
    }
  }

  // Skip full-sheet reconcile on idle 5-min ticks when nothing changed today (M2 quota protection)
  var isDirty = props.getProperty(PROP_KEYS.DIRTY_RECONCILE) === '1';
  var lastReconcileDate = props.getProperty(PROP_KEYS.LAST_RECONCILE_DATE) || '';
  var shouldReconcile =
    totalNewCount > 0 ||
    flagUpdated ||
    isDirty ||
    lastReconcileDate !== todayIST ||
    suppressPush;

  var analysis;
  if (shouldReconcile) {
    analysis = reconcileAndDraftClaimsInternal_(ss, labels, messageIdToThread, effectiveSuppressPush, startedMs);
    props.setProperty(PROP_KEYS.DIRTY_RECONCILE, '0');
    props.setProperty(PROP_KEYS.LAST_RECONCILE_DATE, todayIST);
  } else {
    var existingRowCount = Math.max(0, txnSheet.getLastRow() - 1);
    updateDashboardMeta_(ss);
    analysis = {
      summary: {
        totalTransactions: existingRowCount,
        sub500DebitsCount: 0,
        sub500DebitsAmount: 0,
        actionableClaimsCount: 0,
        totalCompensationOwed: 0
      },
      claims: []
    };
  }

  // Optional push alerts (strictly bounded by runtime budget & muted during backfill)
  if (!effectiveSuppressPush && newlyParsed.length > 0 && Date.now() - startedMs < RUNTIME_LIMITS.MAX_RUNTIME_MS + 45000) {
    dispatchPushAlerts_(newlyParsed, startedMs);
  }

  var statusLine =
    UpiWatchCore.toISTTimestampString(new Date()) +
    ' · +' + totalNewCount + ' new' +
    (totalUnparsedCount > 0 ? ' · +' + totalUnparsedCount + ' unparsed' : '') +
    ' · ' + analysis.summary.totalTransactions + ' total' +
    (pausedAtBudget ? ' (paused at budget, resumes next tick)' : shouldReconcile ? ' (OK)' : ' (idle)');
  props.setProperty(PROP_KEYS.LAST_SYNC_STATUS, statusLine);

  return Object.assign(
    { newCount: totalNewCount, unparsedCount: totalUnparsedCount, pausedAtBudget: pausedAtBudget },
    analysis.summary
  );
}

/**
 * Re-reads Transactions tab (respecting any manual `Mark Failed` checkbox ticks or `P2P`/`P2M` edits),
 * recomputes RBI ₹100/day deadlines & penalties, updates `RBI Claims` tab, and creates/updates Gmail Drafts.
 */
function reconcileAndDraftClaims() {
  return withUserLock_(function () {
    var labels = ensureGmailLabels_();
    var ss = getOrCreateSpreadsheet_();
    ensureSheetStructure_(ss);
    var props = PropertiesService.getUserProperties();
    var res = reconcileAndDraftClaimsInternal_(ss, labels, {}, false, Date.now());
    props.setProperty(PROP_KEYS.DIRTY_RECONCILE, '0');
    props.setProperty(PROP_KEYS.LAST_RECONCILE_DATE, UpiWatchCore.toISTDateString(new Date()));
    return res;
  });
}

function reconcileAndDraftClaimsInternal_(ss, labels, messageIdToThread, suppressPush, startedMs) {
  var txnSheet = ss.getSheetByName(SHEETS.TRANSACTIONS);
  var claimSheet = ss.getSheetByName(SHEETS.CLAIMS);
  var lastRow = txnSheet.getLastRow();

  if (lastRow < 2) {
    // M11: Always clear stale RBI Claims rows when Transactions is empty
    if (claimSheet && claimSheet.getLastRow() > 1) {
      claimSheet.getRange(2, 1, claimSheet.getLastRow() - 1, CLAIM_HEADERS.length).clearContent();
    }
    updateDashboardMeta_(ss);
    return {
      summary: {
        totalTransactions: 0,
        sub500DebitsCount: 0,
        sub500DebitsAmount: 0,
        actionableClaimsCount: 0,
        totalCompensationOwed: 0
      },
      claims: [],
      transactions: [],
      actionableClaims: []
    };
  }

  var range = txnSheet.getRange(2, 1, lastRow - 1, TXN_HEADERS.length);
  var values = range.getValues();
  // Read plain-text display strings for cols 1–2 so Sheets locale Date coercion can never shift IST dates (B6)
  var displayDateCols =
    typeof range.getDisplayValues === 'function'
      ? txnSheet.getRange(2, 1, lastRow - 1, 2).getDisplayValues()
      : null;

  var txns = [];
  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    if (!row[1] && !row[4]) continue;

    var rawTs = displayDateCols ? displayDateCols[i][0] : row[0];
    var rawDate = displayDateCols ? displayDateCols[i][1] : row[1];
    var tsStr = UpiWatchCore.unsanitizeSheetText(rawTs);
    var dateStr = UpiWatchCore.toISTDateString(rawDate) || UpiWatchCore.toISTDateString(row[1]);

    var isoGuess = tsStr.replace(' IST', '').replace(' ', 'T') + '+05:30';
    var tsMs = Date.parse(isoGuess);
    if (isNaN(tsMs)) {
      tsMs = dateStr ? Date.parse(dateStr + 'T12:00:00+05:30') : Date.now();
    }

    var cleanBankId = UpiWatchCore.unsanitizeSheetText(row[2]) || 'OTHER';
    txns.push({
      _sheetRow: i + 2,
      timestampIST: tsStr,
      timestampMs: tsMs,
      txnDateIST: dateStr,
      bankId: cleanBankId,
      bankName: (UpiWatchCore.BANKS[cleanBankId] || UpiWatchCore.BANKS.OTHER).name,
      type: String(row[3] || 'DEBIT'),
      amount: Number(row[4]) || 0,
      isSub500: Number(row[4]) <= CONFIG.SUB_SMS_THRESHOLD_INR,
      accountLast4: String(row[6] || '').replace(/^XX/i, ''),
      counterparty: UpiWatchCore.unsanitizeSheetText(row[7]),
      vpa: UpiWatchCore.unsanitizeSheetText(row[8]),
      category: String(row[9] || 'P2P') === 'P2M' ? 'P2M' : 'P2P',
      utr: UpiWatchCore.unsanitizeSheetText(row[10]),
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
    } else if (t.rbiStatus === 'PARTIAL_COMPENSATION_SHORTFALL') {
      flagText = 'RBI PENALTY SHORTFALL DUE';
    } else if (t.rbiStatus === 'WITHIN_TAT_WATCHING') {
      flagText = 'FAILED — WATCHING RBI TAT';
    } else if (t.rbiStatus === 'REVERSED_ON_TIME') {
      flagText = 'Reversed within TAT';
    } else if (t.rbiStatus === 'COMPENSATION_PAID') {
      flagText = 'RBI Penalty Paid';
    } else if (t.inferredReversal) {
      flagText = 'Auto-matched as UTR reversal';
    } else if (t.ambiguousReversalMatch) {
      flagText = 'Ambiguous reversal (verify manually)';
    } else if (t.possibleRetry && !t.userFlaggedFailed) {
      flagText = 'Possible Failed Retry (check!)';
    }
    if (t._sheetRow && t._sheetRow - 2 >= 0 && t._sheetRow - 2 < flagUpdates.length) {
      flagUpdates[t._sheetRow - 2] = [flagText];
    }
  }
  txnSheet.getRange(2, 12, flagUpdates.length, 1).setValues(flagUpdates);

  // Sync RBI Claims tab + create/update Gmail Drafts idempotently
  var props = PropertiesService.getUserProperties();
  var draftedMap = safeJsonParse_(props.getProperty(PROP_KEYS.DRAFTED_CLAIMS), {});
  var existingSheetDrafts = readExistingDraftedClaimsFromSheet_(claimSheet);
  var claimRows = [];
  var rbiDueThreads = [];

  for (var c = 0; c < analysis.claims.length; c++) {
    var claim = analysis.claims[c];
    var isActionable =
      claim.status === 'CLAIM_DUE_LATE_REVERSAL' ||
      claim.status === 'OVERDUE_UNREVERSED' ||
      claim.status === 'PARTIAL_COMPENSATION_SHORTFALL';

    var existingEntry = draftedMap[claim.claimKey];
    var alreadyDrafted = Boolean(existingEntry || existingSheetDrafts[claim.claimKey]);
    var needsDraftUpdate = Boolean(
      existingEntry &&
        typeof existingEntry === 'object' &&
        (existingEntry.due !== claim.compensationDue || existingEntry.status !== claim.status)
    );

    if (
      isActionable &&
      CONFIG.AUTO_CREATE_RBI_GMAIL_DRAFTS &&
      (!startedMs || Date.now() - startedMs < RUNTIME_LIMITS.MAX_RUNTIME_MS + 45000)
    ) {
      if (!alreadyDrafted || needsDraftUpdate) {
        var draftSpec = UpiWatchCore.buildRbiClaimDraft(claim, {
          customerName: CONFIG.CUSTOMER_NAME,
          registeredMobile: CONFIG.REGISTERED_MOBILE
        });

        var draftId = '';
        if (needsDraftUpdate && existingEntry && existingEntry.id && typeof GmailApp.getDraft === 'function') {
          try {
            var oldDraft = GmailApp.getDraft(existingEntry.id);
            if (oldDraft) {
              oldDraft.update(draftSpec.to || '', draftSpec.subject, draftSpec.body);
              draftId = oldDraft.getId();
            }
          } catch (updErr) {
            draftId = '';
          }
        }

        if (!draftId) {
          var created = GmailApp.createDraft(draftSpec.to || '', draftSpec.subject, draftSpec.body);
          draftId = created && typeof created.getId === 'function' ? created.getId() : '';
        }

        draftedMap[claim.claimKey] = {
          id: draftId,
          due: claim.compensationDue,
          status: claim.status,
          ts: Math.floor(Date.now() / 1000)
        };
        alreadyDrafted = true;

        if (claim.messageId && messageIdToThread[claim.messageId]) {
          rbiDueThreads.push(messageIdToThread[claim.messageId]);
        }
        if (!suppressPush) {
          sendPushMessage_(
            'RBI Claim Ready: ' + UpiWatchCore.formatINR(claim.compensationDue),
            claim.bankName +
              ' delayed failed UPI (' + UpiWatchCore.formatINR(claim.amount) +
              ', UTR ' + (claim.utr || 'N/A') + ') by ' + claim.delayDays + 'd past ' + claim.tatLabel +
              '. Gmail Draft ready for review.'
          );
        }
      }
    }

    claimRows.push([
      UpiWatchCore.sanitizeSheetText(claim.claimKey),
      "'" + claim.txnDateIST,
      UpiWatchCore.sanitizeSheetText(claim.bankId),
      claim.amount,
      UpiWatchCore.sanitizeSheetText(claim.counterparty),
      UpiWatchCore.sanitizeSheetText(claim.vpa),
      claim.utr ? "'" + claim.utr : '',
      claim.category,
      claim.tatLabel,
      "'" + claim.deadlineIST,
      claim.reversalDateIST ? "'" + claim.reversalDateIST : 'PENDING',
      claim.delayDays,
      claim.compensationDue,
      claim.suoMotuPaid ? 'YES' : claim.suoMotuAmount > 0 ? 'PARTIAL (' + UpiWatchCore.formatINR(claim.suoMotuAmount) + ')' : 'NO',
      claim.status,
      alreadyDrafted ? 'Draft in Gmail' : '—',
      UpiWatchCore.sanitizeSheetText(claim.source)
    ]);
  }

  applyLabelToThreads_(labels.RBI_CLAIM_DUE, rbiDueThreads);
  props.setProperty(PROP_KEYS.DRAFTED_CLAIMS, JSON.stringify(pruneMapByBytes_(draftedMap, RUNTIME_LIMITS.MAX_PROP_BYTES)));

  // M8: Atomic overwrite of RBI Claims rows — write new rows first, then clear only trailing leftovers
  var prevLastRow = claimSheet.getLastRow();
  if (claimRows.length > 0) {
    claimSheet.getRange(2, 1, claimRows.length, CLAIM_HEADERS.length).setValues(claimRows);
    claimSheet.getRange(2, 4, claimRows.length, 1).setNumberFormat('₹#,##0.00');
    claimSheet.getRange(2, 13, claimRows.length, 1).setNumberFormat('₹#,##0');
  }
  var newLastRow = claimRows.length + 1;
  if (prevLastRow > newLastRow) {
    claimSheet.getRange(newLastRow + 1, 1, prevLastRow - newLastRow, CLAIM_HEADERS.length).clearContent();
  }

  updateDashboardMeta_(ss);
  return analysis;
}

/* ============================================================================
 * DAILY ROLLING SUMMARY EMAIL & OPTIONAL PUSH ALERTS (ntfy.sh / Telegram)
 * ==========================================================================*/

function sendDailyDigest() {
  return withUserLock_(function () {
    var props = PropertiesService.getUserProperties();
    var labels = ensureGmailLabels_();
    var ss = getOrCreateSpreadsheet_();
    ensureSheetStructure_(ss);
    var analysis = reconcileAndDraftClaimsInternal_(ss, labels, {}, true, Date.now());
    var todayIST = UpiWatchCore.toISTDateString(new Date());
    var nowMs = Date.now();
    // M7: Rolling watermark ensures 9 PM–midnight transactions are never permanently missed
    var lastDigestMs = Number(props.getProperty(PROP_KEYS.LAST_DIGEST_EPOCH_MS)) || (nowMs - 24 * 3600 * 1000);

    var recentSub500 = analysis.transactions.filter(function (t) {
      return (
        t.type === 'DEBIT' &&
        !t.coalescedInto &&
        t.isSub500 &&
        (t.timestampMs > lastDigestMs || t.txnDateIST === todayIST)
      );
    });
    var recentFailedWatching = analysis.transactions.filter(function (t) {
      return (
        (t.type === 'FAILED' || t.userFlaggedFailed) &&
        !t.coalescedInto &&
        t.rbiStatus === 'WITHIN_TAT_WATCHING' &&
        (t.timestampMs > lastDigestMs || t.txnDateIST === todayIST)
      );
    });
    var retrySuspects = analysis.transactions.filter(function (t) {
      return t.possibleRetry && !t.userFlaggedFailed && (t.timestampMs > lastDigestMs || t.txnDateIST === todayIST);
    });
    var actionable = analysis.actionableClaims || [];

    if (
      recentSub500.length === 0 &&
      recentFailedWatching.length === 0 &&
      retrySuspects.length === 0 &&
      actionable.length === 0
    ) {
      props.setProperty(PROP_KEYS.LAST_DIGEST_EPOCH_MS, String(nowMs));
      Logger.log('Daily digest skipped: ₹0 sub-threshold debits, 0 failed alerts, and 0 RBI claims due.');
      return;
    }

    var me = getOwnerEmail_(props);
    if (!me) {
      Logger.log('Daily digest aborted: owner email unavailable.');
      return;
    }

    var draftedMap = safeJsonParse_(props.getProperty(PROP_KEYS.DRAFTED_CLAIMS), {});
    var recentTotal = recentSub500.reduce(function (s, t) {
      return s + t.amount;
    }, 0);

    var subject =
      'UPI Watch (' + todayIST + '): ' +
      recentSub500.length + ' sub-₹' + CONFIG.SUB_SMS_THRESHOLD_INR + ' txns (' +
      UpiWatchCore.formatINR(recentTotal) + ')' +
      (actionable.length > 0
        ? ' · ' + UpiWatchCore.formatINR(analysis.summary.totalCompensationOwed) + ' RBI claim due'
        : recentFailedWatching.length > 0
          ? ' · ' + recentFailedWatching.length + ' failed UPI watching'
          : '');

    var rowsHtml = recentSub500
      .map(function (t) {
        return (
          '<tr>' +
          '<td style="padding:6px 10px;border-bottom:1px solid #e6e0d4;">' + escapeHtml_(t.timestampIST.slice(5, 16)) + '</td>' +
          '<td style="padding:6px 10px;border-bottom:1px solid #e6e0d4;">' + escapeHtml_(t.bankId) + '</td>' +
          '<td style="padding:6px 10px;border-bottom:1px solid #e6e0d4;">' + escapeHtml_(t.counterparty) + '</td>' +
          '<td style="padding:6px 10px;border-bottom:1px solid #e6e0d4;font-weight:700;text-align:right;">' + escapeHtml_(UpiWatchCore.formatINR(t.amount)) + '</td>' +
          '</tr>'
        );
      })
      .join('');

    var failedHtml = recentFailedWatching.length
      ? '<p style="background:#fef2f2;border-left:3px solid #991b1b;padding:10px 12px;"><strong>Failed UPI Alerts Watching RBI Deadline (' +
        recentFailedWatching.length +
        '):</strong> ' +
        recentFailedWatching
          .map(function (f) {
            return escapeHtml_(f.bankId + ' ' + UpiWatchCore.formatINR(f.amount) + ' (' + f.counterparty + ')');
          })
          .join(', ') +
        '. Tracking automatic reversal deadline.</p>'
      : '';

    var claimsHtml = actionable
      .map(function (c) {
        var hasDraft = Boolean(draftedMap[c.claimKey]);
        return (
          '<li style="margin-bottom:6px;"><strong>' + escapeHtml_(c.bankName) + '</strong> — ' +
          escapeHtml_(UpiWatchCore.formatINR(c.amount)) + ' (' + escapeHtml_(c.counterparty) + ', UTR ' +
          escapeHtml_(c.utr || 'N/A') + ') delayed <strong>' + c.delayDays + ' days</strong> past ' +
          escapeHtml_(c.tatLabel) + ' &rarr; <strong style="color:#b42318;">' +
          escapeHtml_(UpiWatchCore.formatINR(c.compensationDue)) + ' owed</strong>' +
          (hasDraft ? ' (Draft ready in Gmail Drafts)' : '') +
          '</li>'
        );
      })
      .join('');

    var retryHtml = retrySuspects.length
      ? '<p style="background:#fff7ed;border-left:3px solid #d97706;padding:10px 12px;"><strong>Possible Failed-Retry Detected (' +
        retrySuspects.length +
        '):</strong> You paid the exact same amount to the same UPI ID within ' +
        CONFIG.RETRY_SUSPECT_WINDOW_MINUTES +
        ' minutes. Check the Transactions sheet and tick <code>Mark Failed</code> if the first payment failed.</p>'
      : '';

    var htmlBody =
      '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;max-width:600px;color:#18181b;line-height:1.5;">' +
      '<h2 style="margin:0 0 6px;">UPI Watch · Daily Sub-₹' + CONFIG.SUB_SMS_THRESHOLD_INR + ' Digest</h2>' +
      '<p style="margin:0 0 16px;color:#52525b;">' + todayIST + ' (IST) — Catching every rupee bank SMS no longer sends.</p>' +
      '<div style="background:#f6f2ea;padding:14px 16px;border-radius:8px;margin-bottom:16px;">' +
      '<strong>Since last digest (&le; ₹' + CONFIG.SUB_SMS_THRESHOLD_INR + '):</strong> ' + recentSub500.length + ' payments totaling <strong>' + UpiWatchCore.formatINR(recentTotal) + '</strong><br>' +
      '<strong>Actionable RBI ₹100/day Claims:</strong> ' + actionable.length + ' (' + UpiWatchCore.formatINR(analysis.summary.totalCompensationOwed) + ' owed)' +
      '</div>' +
      failedHtml +
      retryHtml +
      (recentSub500.length
        ? '<table style="width:100%;border-collapse:collapse;font-size:14px;margin-bottom:16px;">' +
          '<thead><tr style="text-align:left;background:#18181b;color:#fff;">' +
          '<th style="padding:7px 10px;">Date / Time</th><th style="padding:7px 10px;">Bank</th><th style="padding:7px 10px;">Paid To</th><th style="padding:7px 10px;text-align:right;">Amount</th>' +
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
    props.setProperty(PROP_KEYS.LAST_DIGEST_EPOCH_MS, String(nowMs));
  });
}

function dispatchPushAlerts_(newlyParsed, startedMs) {
  if (!CONFIG.NTFY_TOPIC && !(CONFIG.TELEGRAM_BOT_TOKEN && CONFIG.TELEGRAM_CHAT_ID)) {
    return;
  }
  var props = PropertiesService.getUserProperties();
  var pushed = safeJsonParse_(props.getProperty(PROP_KEYS.PUSHED_MSG_IDS), {});

  for (var i = 0; i < newlyParsed.length; i++) {
    if (startedMs && Date.now() - startedMs > RUNTIME_LIMITS.MAX_RUNTIME_MS + 45000) break;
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

    if (sendPushMessage_(title, body)) {
      pushed[t.messageId] = Math.floor(Date.now() / 1000);
    }
  }

  props.setProperty(PROP_KEYS.PUSHED_MSG_IDS, JSON.stringify(pruneMapByBytes_(pushed, RUNTIME_LIMITS.MAX_PROP_BYTES)));
}

function sendPushMessage_(title, body) {
  /* __UPI_WATCH_PUSH_START__ */
  var anySent = false;
  if (CONFIG.NTFY_TOPIC) {
    try {
      // B15: POST UTF-8 JSON to ntfy server root so ₹ in titles never breaks RFC 7230 HTTP headers
      var baseUrl = String(CONFIG.NTFY_SERVER || 'https://ntfy.sh').replace(/\/+$/, '');
      var ntfyHeaders = {};
      if (CONFIG.NTFY_AUTH_TOKEN) {
        ntfyHeaders.Authorization = 'Bearer ' + String(CONFIG.NTFY_AUTH_TOKEN).trim();
      }
      var resp = UrlFetchApp.fetch(baseUrl, {
        method: 'post',
        contentType: 'application/json',
        headers: ntfyHeaders,
        payload: JSON.stringify({
          topic: String(CONFIG.NTFY_TOPIC).trim(),
          title: String(title || ''),
          message: String(body || ''),
          tags: ['money_with_wings']
        }),
        muteHttpExceptions: true
      });
      var code = resp && typeof resp.getResponseCode === 'function' ? resp.getResponseCode() : 200;
      if (code >= 200 && code < 300) {
        anySent = true;
      } else {
        Logger.log('ntfy push failed with HTTP ' + code);
      }
    } catch (e) {
      Logger.log('ntfy push failed: ' + e);
    }
  }

  if (CONFIG.TELEGRAM_BOT_TOKEN && CONFIG.TELEGRAM_CHAT_ID) {
    try {
      var tgUrl = 'https://api.telegram.org/bot' + CONFIG.TELEGRAM_BOT_TOKEN + '/sendMessage';
      var tgResp = UrlFetchApp.fetch(tgUrl, {
        method: 'post',
        contentType: 'application/json',
        payload: JSON.stringify({
          chat_id: CONFIG.TELEGRAM_CHAT_ID,
          text: title + '\n' + body
        }),
        muteHttpExceptions: true
      });
      var tgCode = tgResp && typeof tgResp.getResponseCode === 'function' ? tgResp.getResponseCode() : 200;
      if (tgCode >= 200 && tgCode < 300) {
        anySent = true;
      } else {
        Logger.log('Telegram push failed with HTTP ' + tgCode);
      }
    } catch (e) {
      Logger.log('Telegram push failed: ' + e);
    }
  }
  return anySent;
  /* __UPI_WATCH_PUSH_END__ */
}

/* ============================================================================
 * LOCK, AUTH, GMAIL & SPREADSHEET HELPERS
 * ==========================================================================*/

function withUserLock_(fn) {
  if (LOCK_DEPTH_ > 0) {
    return fn();
  }
  var lock = LockService.getUserLock();
  if (!lock.tryLock(25000)) {
    Logger.log('Another UPI Watch run is already active; skipping.');
    return {
      newCount: 0,
      unparsedCount: 0,
      totalTransactions: 0,
      sub500DebitsCount: 0,
      sub500DebitsAmount: 0,
      actionableClaimsCount: 0,
      totalCompensationOwed: 0,
      pausedAtBudget: false
    };
  }
  LOCK_DEPTH_++;
  try {
    return fn();
  } finally {
    LOCK_DEPTH_--;
    lock.releaseLock();
  }
}

function getOwnerEmail_(props) {
  var email = '';
  try {
    if (Session && typeof Session.getEffectiveUser === 'function') {
      email = Session.getEffectiveUser().getEmail() || '';
    }
  } catch (e) {}
  if (!email) {
    try {
      if (Session && typeof Session.getActiveUser === 'function') {
        email = Session.getActiveUser().getEmail() || '';
      }
    } catch (e) {}
  }
  if (!email && props) {
    email = props.getProperty(PROP_KEYS.OWNER_EMAIL) || '';
  }
  return email;
}

function passesEmailAuthHeader_(msg) {
  if (!msg || typeof msg.getHeader !== 'function') return true;
  try {
    var auth = String(msg.getHeader('Authentication-Results') || '').toLowerCase();
    if (!auth) return true;
    if (/\bdmarc=fail\b/.test(auth)) return false;
    if (/\bdkim=fail\b/.test(auth) && !/\bdmarc=pass\b/.test(auth)) return false;
    return true;
  } catch (e) {
    return true;
  }
}

function shouldQuarantineUnparsed_(fromStr, subjStr, bodyStr) {
  var bank = UpiWatchCore.detectBank(fromStr, subjStr, bodyStr, false);
  if (!bank || !bank.senderVerified) return false;
  var text = String(subjStr || '') + '\n' + String(bodyStr || '').slice(0, 4000);
  if (/\b(one[\s-]time\s+password|OTP\s+is|e-?statement|monthly\s+statement|credit\s+card\s+statement|pre-approved\s+loan)\b/i.test(text)) {
    return false;
  }
  var hasMoneyOrRef = /(?:Rs\.?|INR|₹)\s*[\d,]+|\b\d{12}\b/i.test(text);
  var hasTxnCue = /\b(UPI|VPA|debited|credited|reversal|reversed|refund|failed|transaction|Ref)\b/i.test(text);
  return hasMoneyOrRef && hasTxnCue;
}

function buildGmailMessageUrl_(ownerEmail, msgId) {
  if (ownerEmail) {
    return 'https://mail.google.com/mail/?authuser=' + encodeURIComponent(ownerEmail) + '#all/' + msgId;
  }
  return 'https://mail.google.com/mail/u/0/#all/' + msgId;
}

function ensureGmailLabels_() {
  var existingByName = {};
  if (typeof GmailApp.getUserLabels === 'function') {
    var all = GmailApp.getUserLabels() || [];
    for (var i = 0; i < all.length; i++) {
      existingByName[all[i].getName()] = all[i];
    }
  }
  var out = {};
  var keys = Object.keys(LABELS);
  for (var k = 0; k < keys.length; k++) {
    var name = LABELS[keys[k]];
    out[keys[k]] = existingByName[name] || GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
  }
  return out;
}

function applyLabelToThreads_(label, threads) {
  if (!label || !threads || !threads.length) return;
  if (typeof label.addToThreads === 'function') {
    for (var i = 0; i < threads.length; i += 100) {
      label.addToThreads(threads.slice(i, i + 100));
    }
    return;
  }
  for (var j = 0; j < threads.length; j++) {
    threads[j].addLabel(label);
  }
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
  // B6: Lock spreadsheet timezone to IST so date formatting never drifts
  if (typeof ss.setSpreadsheetTimeZone === 'function') {
    try {
      ss.setSpreadsheetTimeZone('Asia/Kolkata');
    } catch (tzErr) {}
  }

  // M11: Create data tabs BEFORE Dashboard so Dashboard formulas never lock into #REF!
  var txns = ss.getSheetByName(SHEETS.TRANSACTIONS);
  if (!txns) {
    txns = ss.insertSheet(SHEETS.TRANSACTIONS);
    txns.getRange(1, 1, 1, TXN_HEADERS.length).setValues([TXN_HEADERS]);
    styleHeaderRow_(txns, TXN_HEADERS.length, '#18181b');
    txns.setFrozenRows(1);
    txns.setColumnWidths(1, 15, 130);
    txns.setColumnWidth(8, 200);
    txns.setColumnWidth(9, 200);
    txns.setColumnWidth(12, 240);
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
    claims.setColumnWidth(15, 210);
    claims.hideColumns(1);
    applyClaimsConditionalFormatting_(claims);
  }

  var unparsed = ss.getSheetByName(SHEETS.UNPARSED);
  if (!unparsed) {
    unparsed = ss.insertSheet(SHEETS.UNPARSED);
    unparsed.getRange(1, 1, 1, UNPARSED_HEADERS.length).setValues([UNPARSED_HEADERS]);
    styleHeaderRow_(unparsed, UNPARSED_HEADERS.length, '#78716c');
    unparsed.setFrozenRows(1);
    unparsed.setColumnWidths(1, 5, 150);
    unparsed.setColumnWidth(3, 320);
    unparsed.hideColumns(5);
  }

  var dash = ss.getSheetByName(SHEETS.DASHBOARD);
  if (!dash) {
    var first = ss.getSheets()[0];
    var canReuseFirst =
      first &&
      first.getName() !== SHEETS.TRANSACTIONS &&
      first.getName() !== SHEETS.CLAIMS &&
      first.getName() !== SHEETS.UNPARSED &&
      first.getLastRow() === 0;
    dash = canReuseFirst ? first.setName(SHEETS.DASHBOARD) : ss.insertSheet(SHEETS.DASHBOARD, 0);
    buildDashboardSheet_(dash);
  }
}

function applyTransactionsConditionalFormatting_(sheet) {
  try {
    if (typeof SpreadsheetApp.newConditionalFormatRule !== 'function') return;
    // B5: Open-ended column ranges (`L2:L`, `F2:F`) work on fresh 1,000-row sheets AND >2,000-row sheets
    var flagRange = sheet.getRange('L2:L');
    var subRange = sheet.getRange('F2:F');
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
    Logger.log('Transactions conditional formatting skipped: ' + e);
  }
}

function applyClaimsConditionalFormatting_(sheet) {
  try {
    if (typeof SpreadsheetApp.newConditionalFormatRule !== 'function') return;
    var statusRange = sheet.getRange('O2:O');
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
        .whenTextContains('SHORTFALL')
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
    Logger.log('Claims conditional formatting skipped: ' + e);
  }
}

function buildDashboardSheet_(dash) {
  dash.setHiddenGridlines(true);
  dash.setColumnWidth(1, 30);
  dash.setColumnWidth(2, 270);
  dash.setColumnWidth(3, 190);
  dash.setColumnWidth(4, 240);
  dash.setColumnWidth(5, 190);

  var threshold = Number(CONFIG.SUB_SMS_THRESHOLD_INR) || 500;

  dash.getRange('B2:E2').merge()
    .setValue('UPI WATCH — Sub-₹' + threshold + ' Ledger & RBI ₹100/Day Tracker')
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
      'Sub-₹' + threshold + ' Spend (All Tracked)',
      '=SUMIFS(Transactions!E:E, Transactions!D:D, "DEBIT", Transactions!E:E, "<=' + threshold + '")',
      'Sub-₹' + threshold + ' Txn Count',
      '=COUNTIFS(Transactions!D:D, "DEBIT", Transactions!E:E, "<=' + threshold + '")'
    ],
    [
      'Total Gross UPI Debits',
      '=SUMIFS(Transactions!E:E, Transactions!D:D, "DEBIT")',
      'Possible Failed Retries',
      '=COUNTIF(Transactions!L:L, "*Retry*")'
    ],
    [
      'RBI ₹100/Day Compensation Owed',
      '=SUMIFS(\'RBI Claims\'!M:M, \'RBI Claims\'!O:O, "CLAIM_DUE_LATE_REVERSAL") + SUMIFS(\'RBI Claims\'!M:M, \'RBI Claims\'!O:O, "OVERDUE_UNREVERSED") + SUMIFS(\'RBI Claims\'!M:M, \'RBI Claims\'!O:O, "PARTIAL_COMPENSATION_SHORTFALL")',
      'Actionable RBI Claims',
      '=COUNTIF(\'RBI Claims\'!O:O, "CLAIM_DUE_LATE_REVERSAL") + COUNTIF(\'RBI Claims\'!O:O, "OVERDUE_UNREVERSED") + COUNTIF(\'RBI Claims\'!O:O, "PARTIAL_COMPENSATION_SHORTFALL")'
    ]
  ];

  var rowPtr = 5;
  for (var i = 0; i < cards.length; i++) {
    dash.getRange(rowPtr, 2).setValue(cards[i][0]).setFontWeight('bold').setBackground('#f6f2ea').setFontColor('#3f3f46');
    dash.getRange(rowPtr, 3).setFormula(cards[i][1]).setFontSize(14).setFontWeight('bold').setBackground('#f6f2ea').setNumberFormat('₹#,##0.00');
    dash.getRange(rowPtr, 4).setValue(cards[i][2]).setFontWeight('bold').setBackground('#f6f2ea').setFontColor('#3f3f46');
    dash.getRange(rowPtr, 5).setFormula(cards[i][3]).setFontSize(14).setFontWeight('bold').setBackground('#f6f2ea').setNumberFormat('#,##0');
    dash.setRowHeight(rowPtr, 34);
    rowPtr += 2;
  }

  dash.getRange('B9:C9').setBackground('#fef2f2').setFontColor('#991b1b');
  dash.getRange('D9:E9').setBackground('#fef2f2').setFontColor('#991b1b');

  dash.getRange('B11').setValue('Unparsed Bank Alerts:').setFontWeight('bold').setFontColor('#52525b');
  dash.getRange('C11').setFormula('=COUNTA(Unparsed!E2:E)').setFontWeight('bold').setFontColor('#52525b').setNumberFormat('#,##0');

  dash.getRange('B13:E13').merge()
    .setValue('HOW TO CATCH A SILENT FAILED UPI DEBIT')
    .setFontWeight('bold').setFontSize(11).setFontColor('#141413');
  dash.getRange('B14:E16').merge()
    .setWrap(true)
    .setVerticalAlignment('top')
    .setValue(
      '1. Automatic: If your bank sends a late reversal email (or a credit matching the same 12-digit UTR past 1 day for person / 5 days for merchant), UPI Watch computes ₹100/day and saves a ready-to-review Draft in Gmail.\n' +
      '2. Silent failure (money left your account, receiver never got it): Tick "Mark Failed" in the Transactions tab.\n' +
      '3. Native phone alerts (zero third-party apps): Open Gmail app -> Settings -> Manage labels -> UPI-Watch/Sub-500 -> turn on label notifications.'
    )
    .setFontColor('#3f3f46')
    .setFontSize(10);

  dash.getRange('B18').setValue('Last Synced (IST):').setFontWeight('bold').setFontColor('#52525b');
  dash.getRange('C18').setValue('Not synced yet').setFontColor('#52525b');
  dash.getRange('D18').setValue('Script Version:').setFontWeight('bold').setFontColor('#52525b');
  dash.getRange('E18').setValue('v' + UpiWatchCore.VERSION).setFontColor('#52525b');
}

function updateDashboardMeta_(ss) {
  var dash = ss.getSheetByName(SHEETS.DASHBOARD);
  if (!dash) return;
  dash.getRange('C18').setValue("'" + UpiWatchCore.toISTTimestampString(new Date()));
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
  sheet.getRange(startRow, 1, count, 2).setNumberFormat('@');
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

function readExistingUnparsedMap_(unparsedSheet) {
  var map = {};
  if (!unparsedSheet || unparsedSheet.getLastRow() < 2) return map;
  var ids = unparsedSheet.getRange(2, 5, unparsedSheet.getLastRow() - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    var id = String(ids[i][0] || '').trim();
    if (id) map[id] = true;
  }
  return map;
}

function readExistingDraftedClaimsFromSheet_(claimSheet) {
  var map = {};
  if (!claimSheet || claimSheet.getLastRow() < 2) return map;
  var keys = claimSheet.getRange(2, 1, claimSheet.getLastRow() - 1, 1).getValues();
  var statuses = claimSheet.getRange(2, 16, claimSheet.getLastRow() - 1, 1).getValues();
  for (var i = 0; i < keys.length; i++) {
    var k = UpiWatchCore.unsanitizeSheetText(keys[i][0]);
    if (k && String(statuses[i][0] || '').indexOf('Draft') !== -1) {
      map[k] = true;
    }
  }
  return map;
}

function utf8ByteLength_(str) {
  var bytes = 0;
  for (var i = 0; i < str.length; i++) {
    var code = str.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * M8 / N6: Prune property maps by UTF-8 byte length (<= 7,500 bytes), dropping the
 * oldest timestamps first rather than relying on V8 Object.keys() integer ordering.
 */
function pruneMapByBytes_(obj, maxBytes) {
  var src = obj || {};
  if (utf8ByteLength_(JSON.stringify(src)) <= maxBytes) return src;

  var entries = Object.keys(src).map(function (k) {
    var v = src[k];
    var ts = typeof v === 'number' ? v : v && typeof v.ts === 'number' ? v.ts : 0;
    return { key: k, val: v, ts: ts };
  });
  entries.sort(function (a, b) {
    return b.ts - a.ts; // newest first
  });

  var kept = {};
  for (var i = 0; i < entries.length; i++) {
    kept[entries[i].key] = entries[i].val;
    if (utf8ByteLength_(JSON.stringify(kept)) > maxBytes) {
      delete kept[entries[i].key];
      break;
    }
  }
  return kept;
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
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
