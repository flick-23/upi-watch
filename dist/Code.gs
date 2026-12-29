// ============================================================================
// UPI WATCH — Single-File Google Apps Script (dist/Code.gs)
// Built by @flick__23 · MIT License · Runs 100% inside YOUR Google account
// Zero backend servers · Zero third-party access to your Gmail
//
// Quick Install (2 minutes on desktop browser):
//  1. Open https://sheets.new -> Extensions -> Apps Script
//  2. Delete default code, paste this ENTIRE file, press Ctrl+S (Cmd+S on Mac)
//  3. Pick "setup" in the top toolbar dropdown -> click Run -> Authorize
//  4. Done! Syncs every 5 min, logs every <=₹500 UPI, & drafts RBI ₹100/day claims.
// ============================================================================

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

  const VERSION = '1.2.0';
  const IST_OFFSET_MS = 330 * 60 * 1000; // UTC+05:30 (India Standard Time — no DST)
  const MS_PER_DAY = 24 * 60 * 60 * 1000;
  const RBI_PENALTY_PER_DAY_INR = 100;
  const DEFAULT_SUB_SMS_THRESHOLD_INR = 500;
  const MAX_RAW_BODY_CHARS = 40000;

  const BANKS = {
    HDFC: {
      id: 'HDFC',
      name: 'HDFC Bank',
      domains: ['hdfcbank.net', 'hdfcbank.com', 'hdfcbank.bank.in', 'hdfc.bank.in'],
      grievanceEmail: 'pnohdfcbank@hdfc.bank.in',
      grievancePortal: 'https://www.hdfc.bank.in',
      escalationNote:
        'HDFC Bank asks customers to log a Level-1 UPI dispute via HDFC NetBanking / MobileBanking / UPI app first, then escalate with the SR number to the Principal Nodal Officer (pnohdfcbank@hdfc.bank.in).'
    },
    ICICI: {
      id: 'ICICI',
      name: 'ICICI Bank',
      domains: ['icicibank.com', 'icici.bank.in', 'icicibank.bank.in'],
      grievanceEmail: 'pno@icicibank.com',
      grievancePortal: 'https://www.icici.bank.in/complaint',
      escalationNote:
        'Raise the initial ticket on https://www.icici.bank.in/complaint or iMobile, and escalate to pno@icicibank.com if unresolved.'
    },
    SBI: {
      id: 'SBI',
      name: 'State Bank of India',
      domains: ['sbi.co.in', 'sbi.bank.in'],
      grievanceEmail: 'customercare@sbi.co.in',
      grievancePortal: 'https://crcf.sbi.co.in/ccf/',
      escalationNote: 'Log the complaint at customercare@sbi.co.in or https://crcf.sbi.co.in/ccf/.'
    },
    AXIS: {
      id: 'AXIS',
      name: 'Axis Bank',
      domains: ['axisbank.com', 'axis.bank.in'],
      grievanceEmail: 'nodal.officer@axis.bank.in',
      grievancePortal: 'https://application.axis.bank.in/webforms/axis-support/index.aspx',
      escalationNote:
        'Log Level-1 ticket via Axis Support webform and escalate with ticket ID to nodal.officer@axis.bank.in or pno@axis.bank.in.'
    },
    KOTAK: {
      id: 'KOTAK',
      name: 'Kotak Mahindra Bank',
      domains: ['kotak.com', 'kotak.bank.in', 'kotak811.bank.in'],
      grievanceEmail: 'customersupport@kotak.bank.in',
      grievancePortal: 'https://www.kotak.bank.in',
      escalationNote:
        'Send to customersupport@kotak.bank.in; escalate with SR number to nodalofficer@kotak.com or pno@kotak.com.'
    },
    IDFC: {
      id: 'IDFC',
      name: 'IDFC FIRST Bank',
      domains: ['idfcfirstbank.com', 'idfcfirst.bank.in'],
      grievanceEmail: 'pno@idfcfirstbank.com',
      grievancePortal: 'https://www.idfcfirstbank.com',
      escalationNote:
        'Log the initial UPI complaint in the IDFC FIRST app or call 1800 10 888, then escalate with the SR number to pno@idfcfirstbank.com.'
    },
    FEDERAL: {
      id: 'FEDERAL',
      name: 'Federal Bank',
      domains: ['federalbank.co.in', 'federal.bank.in'],
      grievanceEmail: 'contact@federalbank.co.in',
      grievancePortal: 'https://www.federalbank.co.in',
      escalationNote:
        'Send to contact@federalbank.co.in with your 12-digit UPI Ref (UTR) and escalate via Federal Bank grievance portal if unresolved.'
    },
    YES: {
      id: 'YES',
      name: 'YES Bank',
      domains: ['yesbank.in', 'yes.bank.in'],
      grievanceEmail: 'yestouch@yesbank.in',
      grievancePortal: 'https://www.yesbank.in',
      escalationNote:
        'Send to yestouch@yesbank.in with your 12-digit UPI Ref (UTR) and escalate to YES Bank Principal Nodal Officer if unresolved.'
    },
    OTHER: {
      id: 'OTHER',
      name: 'Your Bank',
      domains: [],
      grievanceEmail: '',
      grievancePortal: 'https://cms.rbi.org.in/',
      escalationNote:
        'Replace the recipient with your bank’s official Nodal Officer email. If unresolved after 30 days, file on RBI Ombudsman CMS (https://cms.rbi.org.in/).'
    }
  };

  const SUPPORTED_BANK_IDS = ['HDFC', 'ICICI', 'SBI', 'AXIS', 'KOTAK', 'IDFC', 'FEDERAL', 'YES'];

  // Allowed transactional subdomain labels under official bank domains (blocks arbitrary wildcard subdomains)
  const ALLOWED_ALERT_SUBDOMAINS = new Set([
    'alerts',
    'alert',
    'mail',
    'email',
    'notify',
    'noreply',
    'no-reply',
    'upi',
    'netbanking',
    'ibanking',
    'transaction',
    'transactions',
    'txn',
    'info',
    'care',
    'service',
    'services',
    'support',
    'statement',
    'cbssbi',
    'fedmail',
    'instalerts',
    'instaalerts',
    'comms',
    'communication'
  ]);

  // Derived automatically from BANKS + common email providers so bank domains are never duplicated
  const NON_VPA_EMAIL_DOMAINS = (function () {
    const set = new Set([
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
    for (let i = 0; i < SUPPORTED_BANK_IDS.length; i++) {
      const doms = BANKS[SUPPORTED_BANK_IDS[i]].domains;
      for (let j = 0; j < doms.length; j++) {
        set.add(doms[j]);
        set.add('alerts.' + doms[j]);
      }
    }
    return set;
  })();

  // Structural Indian UPI merchant handles (GPay Business, Paytm QR, PhonePe Business, BharatPe, gateways)
  const MERCHANT_VPA_PATTERNS = [
    /@okbiz(?:axis|icici|hdfcbank|sbi)$/i,
    /^paytmqr/i,
    /^paytm[-.]/i,
    /^bharatpe[-.]/i,
    /^bharatpe\d/i,
    /^vyapar\./i,
    /^gpay[-.]/i,
    /^phonepemerchant/i,
    /^mswipe/i,
    /^pine(?:labs)?[-.]/i,
    /^q\d+@/i,
    /^bqr/i,
    /\.rzp@/i,
    /\.payu@/i,
    /\.cf@/i,
    /\.pos@/i,
    /razorpay/i,
    /billdesk/i,
    /cashfree/i,
    /juspay/i,
    /ccavenue/i,
    /pinelabs/i,
    /ezetap/i,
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
    /^jio(?:mart|fiber|pay|telecom|cinema)/i,
    /airtel/i,
    /bescom/i,
    /dmart/i,
    /starbucks/i,
    /thirdwave/i,
    /chaipoint/i,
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
    /\b(ENTERPRISES|TRADERS|STORES?|SUPERMARKET|MART|PHARMACY|MEDICALS?|RESTAURANT|CAFE|COFFEE|CHAI\s+POINT|BAKERY|HOTEL|HOSPITAL|CLINIC|DIAGNOSTICS|SERVICES|SOLUTIONS|TECHNOLOGIES|INFOTECH|RETAIL|MOTORS|PETROLEUM|FUEL|FILLING\s+STATION|CINEMAS?|THEATRE|COMMUNICATIONS|TELECOM|BROADBAND|ELECTRICITY|WATER\s+SUPPLY|AIRLINES|TRAVELS)\b/i,
    /\b(SWIGGY|ZOMATO|ZEPTO|BLINKIT|BIGBASKET|AMAZON|FLIPKART|MYNTRA|UBER|OLA|RAPIDO|IRCTC|DMART|RELIANCE|STARBUCKS|DOMINOS|MCDONALDS|KFC|NETFLIX|SPOTIFY|AIRTEL|JIOMART|BESCOM|BOOKMYSHOW)\b/i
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
   * Neutralize spreadsheet AND CSV/Excel formula injection (=, +, -, @, |, tab, CR).
   * Leading "'" prevents formula execution in Google Sheets (which eats "'");
   * immediately following "\u200B" remains in exported CSV/XLSX so Excel also treats it as text.
   */
  function sanitizeSheetText(val) {
    if (val === null || val === undefined) return '';
    const s = String(val).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim();
    if (!s) return '';
    if (/^[=+\-@|\t\r]/.test(s)) {
      return "'\u200B" + s;
    }
    return s;
  }

  function unsanitizeSheetText(val) {
    return String(val || '').replace(/^'\u200B?/, '').replace(/^\u200B/, '').trim();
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

  function toISTDateString(input) {
    if (typeof input === 'string') {
      const trimmed = unsanitizeSheetText(input);
      if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        return trimmed;
      }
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

  function parseDateKeyUTC(dateStr) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(unsanitizeSheetText(dateStr));
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (!isValidCalendarDate(y, mo, d)) return null;
    return Date.UTC(y, mo - 1, d);
  }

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

  function calendarDaysBetweenIST(startDateStr, endDateStr) {
    const s = parseDateKeyUTC(startDateStr);
    const e = parseDateKeyUTC(endDateStr);
    if (s === null || e === null) return 0;
    return Math.round((e - s) / MS_PER_DAY);
  }

  function parseSingleDateToken(rawToken) {
    const s = String(rawToken || '').trim();
    let m = /^(\d{1,2})[\s\-\/]?(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*[\s\-\/]?(\d{2,4})$/i.exec(s);
    if (m) {
      const day = Number(m[1]);
      const mon = MONTH_MAP[m[2].toLowerCase().slice(0, 3)];
      let year = Number(m[3]);
      if (year < 100) year += 2000;
      if (mon && isValidCalendarDate(year, mon, day)) {
        return year + '-' + pad2(mon) + '-' + pad2(day);
      }
      return null;
    }

    m = /^(\d{4})[\-\/](\d{1,2})[\-\/](\d{1,2})$/.exec(s);
    if (m) {
      const year = Number(m[1]);
      const mon = Number(m[2]);
      const day = Number(m[3]);
      if (isValidCalendarDate(year, mon, day)) {
        return year + '-' + pad2(mon) + '-' + pad2(day);
      }
      return null;
    }

    m = /^(\d{1,2})[\-\/](\d{1,2})[\-\/](\d{2,4})$/.exec(s);
    if (m) {
      const day = Number(m[1]);
      const mon = Number(m[2]);
      let year = Number(m[3]);
      if (year < 100) year += 2000;
      if (isValidCalendarDate(year, mon, day)) {
        return year + '-' + pad2(mon) + '-' + pad2(day);
      }
    }
    return null;
  }

  const DATE_TOKEN_SRC =
    '(?:\\d{1,2}[\\s\\-\\/]?(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*[\\s\\-\\/]?\\d{2,4}|\\d{4}[\\-\\/]\\d{1,2}[\\-\\/]\\d{1,2}|\\d{1,2}[\\-\\/]\\d{1,2}[\\-\\/]\\d{2,4})';

  /**
   * Extract the transaction date in IST from an email body without letting footer/policy
   * dates (e.g., "Effective 01 Jan 2027") or original debit dates on reversal emails leak in.
   */
  function parseBodyDateIST(text, emailDateIST, txnType) {
    const src = String(text || '');
    const isReversalOrComp = txnType === 'REVERSAL' || txnType === 'COMPENSATION_CREDIT' || txnType === 'REFUND';

    function withinWindow(iso) {
      if (!iso) return false;
      if (!emailDateIST) return true;
      const diff = calendarDaysBetweenIST(iso, emailDateIST);
      return diff >= -2 && diff <= 45;
    }

    // 1. For REVERSAL / REFUND / COMPENSATION_CREDIT: only accept a date explicitly anchored
    //    to the reversal/credit event itself; otherwise trust emailDateIST directly.
    if (isReversalOrComp) {
      const revAnchorRe = new RegExp(
        '(?:reversed(?:\\s+and\\s+credited)?|credited(?:\\s+back)?|refunded|processed)[^.\\n]{0,90}?\\bon\\s+(' +
          DATE_TOKEN_SRC +
          ')\\b',
        'gi'
      );
      let m;
      const revMatches = [];
      while ((m = revAnchorRe.exec(src)) !== null) {
        const before = src.slice(Math.max(0, m.index - 25), m.index);
        if (/\b(?:original|failed\s+on|dated|effective|circular)\b/i.test(before)) continue;
        const iso = parseSingleDateToken(m[1]);
        if (iso && withinWindow(iso)) revMatches.push(iso);
      }
      if (revMatches.length) {
        // If multiple credit dates exist, pick the latest date <= emailDateIST
        revMatches.sort();
        return revMatches[revMatches.length - 1];
      }
      return emailDateIST || null;
    }

    // 2. For DEBIT / FAILED / CREDIT: prefer dates anchored directly to transaction wording
    const txnAnchorRe = new RegExp(
      '(?:debited|debit\\s+by\\s+transfer|credited|transferred|paid|sent|failed|date(?:\\s*&\\s*time)?\\s*[:\\-])[^\\n]{0,120}?(?:\\bon\\s+|[:\\-]\\s*)?(' +
        DATE_TOKEN_SRC +
        ')\\b',
      'gi'
    );
    let m;
    while ((m = txnAnchorRe.exec(src)) !== null) {
      const prefix = src.slice(Math.max(0, m.index - 35), m.index + m[0].length - m[1].length);
      if (/\b(?:effective|w\.?\s*e\.?\s*f\.?|circular|policy|terms|notice)\b/i.test(prefix)) continue;
      const iso = parseSingleDateToken(m[1]);
      if (iso && withinWindow(iso)) {
        return iso;
      }
    }

    // 3. Fallback: scan remaining anchored dates in text order (skipping policy/effective context)
    const fallbackRe = new RegExp(
      '(?:\\bon\\b|\\bdate(?:\\s*&\\s*time)?\\b[:\\s-]*|\\bdated?\\b[:\\s-]*)\\s*(' +
        DATE_TOKEN_SRC +
        ')\\b|\\b(\\d{1,2}[\\s\\-\\/]?(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*[\\s\\-\\/]?\\d{2,4})\\b',
      'gi'
    );
    const candidates = [];
    while ((m = fallbackRe.exec(src)) !== null) {
      const token = m[1] || m[2];
      const before = src.slice(Math.max(0, m.index - 40), m.index);
      if (/\b(?:effective|w\.?\s*e\.?\s*f\.?|circular|policy|terms|notice|revised|notification)\b/i.test(before)) {
        continue;
      }
      const iso = parseSingleDateToken(token);
      if (iso && withinWindow(iso)) {
        candidates.push(iso);
      }
    }

    if (!candidates.length) return null;
    if (emailDateIST) {
      // Pick the valid candidate closest to emailDateIST
      candidates.sort(function (a, b) {
        return (
          Math.abs(calendarDaysBetweenIST(a, emailDateIST)) -
          Math.abs(calendarDaysBetweenIST(b, emailDateIST))
        );
      });
    }
    return candidates[0];
  }

  /* --------------------------------------------------------------------------
   * Bank Identification & Spoof Protection (RFC 5322 Strict)
   * ------------------------------------------------------------------------*/

  /**
   * Extract the true RFC 5322 sender address safely:
   * - Strips quoted display names ("...") and comments ((...)) first so
   *   `From: <attacker@evil.com> (<alerts@hdfcbank.net>)` and
   *   `"alerts@hdfcbank.net" <scammer@evil.com>` never spoof a verified bank.
   * - Rejects headers containing multiple `<...>` angle-bracket addresses.
   */
  function extractEmailAddress(fromHeader) {
    if (!fromHeader) return '';
    let str = String(fromHeader);

    // Strip escaped characters inside quotes, then quoted display strings
    str = str.replace(/"(?:\\.|[^"\\])*"/g, ' ');

    // Iteratively strip RFC 5322 parenthesized comments (handles nested comments)
    let prev = '';
    for (let guard = 0; guard < 6 && str !== prev; guard++) {
      prev = str;
      str = str.replace(/\([^()]*\)/g, ' ');
    }

    const angles = str.match(/<([^>\s]+@[^>\s]+)>/g);
    if (angles && angles.length) {
      if (angles.length > 1) {
        // Ambiguous/malformed multiple angle-addr header -> refuse
        return '';
      }
      return angles[0].slice(1, -1).toLowerCase().trim();
    }

    const bare = str.match(/\b([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/g);
    if (bare && bare.length === 1) {
      return bare[0].toLowerCase().trim();
    }
    return '';
  }

  function domainMatches(host, allowedDomain) {
    if (!host || !allowedDomain) return false;
    if (host === allowedDomain) return true;
    const suffix = '.' + allowedDomain;
    if (!host.endsWith(suffix)) return false;
    // Allow only known transactional bank subdomain prefixes (e.g. alerts.sbi.co.in, mail.hdfcbank.net)
    const sub = host.slice(0, host.length - suffix.length);
    return ALLOWED_ALERT_SUBDOMAINS.has(sub);
  }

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
      return { bankId: 'OTHER', bankName: 'Unknown Sender', senderVerified: false, senderEmail: email };
    }

    // If a non-empty From header existed but failed RFC 5322 extraction (e.g. spoofed multiple angles), reject!
    if (fromHeader && String(fromHeader).trim() && !allowTextFallback) {
      return { bankId: 'OTHER', bankName: 'Malformed Sender', senderVerified: false, senderEmail: '' };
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
   * Supports rolling epoch cursors (`afterEpochSec`, `beforeEpochSec`) so grouped bank threads
   * are NEVER dropped by thread-scoped `-label:` exclusions.
   */
  function buildGmailSearchQuery(bankIds, lookbackDays, optsOrExcludeLabel) {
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
    const keywordClause =
      '(UPI OR VPA OR "reference number" OR "Ref No" OR UTR OR RRN OR reversal OR reversed OR refund OR refunded OR "credited back" OR "RBI" OR "compensation")';

    let windowClauses = [];
    let excludeClause = '';

    if (optsOrExcludeLabel && typeof optsOrExcludeLabel === 'object') {
      if (optsOrExcludeLabel.afterEpochSec > 0) {
        windowClauses.push('after:' + Math.floor(optsOrExcludeLabel.afterEpochSec));
      }
      if (optsOrExcludeLabel.beforeEpochSec > 0) {
        windowClauses.push('before:' + Math.ceil(optsOrExcludeLabel.beforeEpochSec));
      }
      if (!windowClauses.length && lookbackDays > 0) {
        windowClauses.push('newer_than:' + Math.ceil(lookbackDays) + 'd');
      }
      if (optsOrExcludeLabel.excludeLabel) {
        excludeClause = '-label:"' + optsOrExcludeLabel.excludeLabel + '"';
      }
    } else {
      if (lookbackDays > 0) {
        windowClauses.push('newer_than:' + Math.ceil(lookbackDays) + 'd');
      }
      if (typeof optsOrExcludeLabel === 'string' && optsOrExcludeLabel) {
        excludeClause = '-label:"' + optsOrExcludeLabel + '"';
      }
    }

    return [fromClause, keywordClause].concat(windowClauses, excludeClause ? [excludeClause] : []).filter(Boolean).join(' ');
  }

  /* --------------------------------------------------------------------------
   * Text Cleaning & UPI Email Parser
   * ------------------------------------------------------------------------*/

  function normalizeText(raw) {
    if (!raw) return '';
    // Bound input size to prevent catastrophic regex backtracking on 2MB HTML newsletters
    let text = String(raw);
    if (text.length > MAX_RAW_BODY_CHARS) {
      text = text.slice(0, MAX_RAW_BODY_CHARS);
    }

    const looksHtml = /<\/?(?:html|head|body|table|tr|td|th|div|p|br|span|style|script)\b/i.test(text);
    if (looksHtml) {
      text = text
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
        // Preserve table key/value cell pairs (`<td>Amount</td><td>Rs. 250</td>` -> `Amount: Rs. 250`)
        .replace(/<\/t[hd]>\s*<t[hd]\b[^>]*>/gi, ': ')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|tr|li|h\d|table)>/gi, '\n')
        // Strip ONLY actual HTML tags — never plain-text `<= Rs. 500 ... ->` spans!
        .replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]{0,400})?\/?>/g, ' ');
    }

    return text
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&#8377;|&#x20B9;/gi, '₹')
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /**
   * Remove standard bank disclaimer/footer sentences so phrases like
   * "In case of a failed UPI transaction..." or "P2P (T+1) / P2M (T+5)"
   * do not poison transaction type or P2P/P2M classification.
   */
  function stripBoilerplateFooters(text) {
    const lines = String(text || '').split('\n');
    const kept = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      // Always keep lines that directly report an account debit, credit, reversal, or transaction info
      const isTxnLine =
        /\b(has\s+been\s+debited|is\s+debited|was\s+debited|debited\s+(?:from|via|by|for|on)|amount\s+debited|has\s+been\s+(?:successfully\s+)?credited|is\s+(?:successfully\s+)?credited|credited\s+to\s+your|auto[\s-]?reversal|reversed\s+and\s+credited|transaction\s+info|info\s*[:\-]\s*UPI|your\s+UPI\s+transaction\s+failed|beneficiary\s+(?:account\s+)?not\s+credited)\b/i.test(
          line
        );
      if (
        !isTxnLine &&
        /^(?:Disclaimer|Important\s+Notice|Please\s+note|Note:|In\s+case\s+of\s+(?:a\s+)?failed|If\s+(?:this\s+transaction\s+was\s+not|not\s+done\s+by|you\s+have\s+not\s+authorized)|Effective\s+\d{1,2}[\s\-]|This\s+is\s+a\s+system[\s-]generated|For\s+any\s+(?:queries|dispute|assistance)|Warm\s+Regards|Best\s+Regards|Regards,)/i.test(
          line
        )
      ) {
        continue;
      }
      kept.push(line);
    }
    return kept.join('\n');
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
        /\.(com|net|org|in|co\.in|edu|gov|io|co|ai|dev|app|me|xyz|info|biz|bank\.in)$/i.test(domain) &&
        !/(paytm|okaxis|okhdfcbank|okicici|oksbi|okbizaxis|okbizicici|okbizhdfcbank|okbizsbi|ybl|ibl|axl|upi|apl|ikwik|pingpay|fbl|jupiteraxis|waaxis|wahdfcbank|waicici|wasbi|sbi|hdfcbank|icici|axisbank|kotak|indus|federal|barodampay|aubank|yesbank|hsbc|slice|cred\.club)$/i.test(
          domain
        )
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
            '\\s+([A-Za-z0-9&.,\'\\-\\/ ]{2,60}?)(?=\\s+(?:on\\s+\\d|Your\\s+UPI|Ref|UTR|RRN|via\\s+UPI|is\\s+credited|has\\s+been|\\.|\\n|$))',
          'i'
        )
      );
      if (afterVpa && afterVpa[1]) {
        const cleaned = afterVpa[1].trim().replace(/\s+/g, ' ');
        if (
          cleaned.length >= 2 &&
          !/^(?:on|from|to|via|at|for|in|by|is|was|is\s+credited|has\s+been\s+credited|was\s+credited|credited|debited|reversed|failed)$/i.test(
            cleaned
          )
        ) {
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

    // Pattern 4: Explicit label "Beneficiary Name: ..." / "Merchant: ..." (bounded before trailing fields)
    const namedField = text.match(
      /(?:Beneficiary(?:\s+Name)?|Merchant(?:\s+Name)?|Payee)\s*[:\-]\s*([A-Za-z0-9 .&'-]{2,55}?)(?=\s*(?:\.|,|\n|Ref(?:erence)?|UTR|RRN|VPA|on\s+\d|$))/i
    );
    if (namedField && namedField[1]) {
      return namedField[1].trim();
    }

    // Pattern 5: "paid to <Name>"
    const paidTo = text.match(
      /(?:paid|transferred|sent)\s+to\s+([A-Za-z0-9 .&'-]{2,45}?)(?=\s+(?:via|on|Ref|UTR|is\s+successful|\.|,|\n|$))/i
    );
    if (paidTo && paidTo[1] && !/^VPA\b/i.test(paidTo[1])) {
      return paidTo[1].trim();
    }

    if (vpa) {
      return vpa.split('@')[0].replace(/[._-]+/g, ' ').trim();
    }

    return 'Unknown';
  }

  function extractAccountLast4(text) {
    const patterns = [
      /\b(?:account|a\/c|acct\.?|ac)\b\s*(?:no\.?|number|ending(?:\s+with|\s+in)?)?[\s:*xX#\-]*?(\d{3,4})\b/i,
      /\*\*(\d{3,4})\b/,
      /\bX{1,8}(\d{3,4})\b/i
    ];
    for (let i = 0; i < patterns.length; i++) {
      const m = text.match(patterns[i]);
      if (m && m[1]) return m[1];
    }
    return '';
  }

  /**
   * Extract ALL 12-digit UPI UTR / RRN reference numbers in text order.
   * Reversal emails often print a new reversal RRN first and the original debit UTR second.
   */
  function extractAllUtrs(text) {
    const seen = new Set();
    const out = [];
    const patterns = [
      /(?:original\s+(?:UPI\s+)?(?:Ref(?:erence)?\.?|UTR|RRN)|UPI\s+(?:transaction\s+)?reference\s+(?:number|no\.?)|transaction\s+reference\s+(?:number|no\.?)|reversal\s+reference\s+(?:number|no\.?)|UPI\s+Ref\.?(?:erence)?\s*(?:No\.?|Number|#)?|Ref\.?(?:erence)?\s*(?:No\.?|Number|#)|UTR(?:\s*(?:No\.?|Number))?|RRN)\s*(?:is|:|-)?\s*(\d{12})\b/gi,
      /UPI\/(?:(?:P2[AM]|REV|CR|DR)\/)?(\d{12})\b/gi,
      /REV[\-\/]UPI[\-\/](\d{12})\b/gi,
      /\bRef\.?\s+(\d{12})\b/gi
    ];
    for (let i = 0; i < patterns.length; i++) {
      let m;
      while ((m = patterns[i].exec(text)) !== null) {
        if (m[1] && !seen.has(m[1])) {
          seen.add(m[1]);
          out.push(m[1]);
        }
      }
    }
    return out;
  }

  function extractUtr(text) {
    const all = extractAllUtrs(text);
    return all.length ? all[0] : '';
  }

  function classifyCategoryDetailed(vpa, counterparty, nonFooterText) {
    const combined = (vpa || '') + ' ' + (counterparty || '');
    const text = nonFooterText || '';

    // Check explicit UPI rail codes first (`UPI/P2M/...` or `UPI/P2P/...` / `UPI/P2A/...`)
    if (/UPI\/P2M\b/i.test(text)) {
      return { category: 'P2M', confidence: 'EXPLICIT' };
    }
    if (/UPI\/(?:P2P|P2A)\b/i.test(text)) {
      return { category: 'P2P', confidence: 'EXPLICIT' };
    }

    // Check non-footer explicit wording only if it does NOT mention both P2P and P2M (TAT notice)
    const mentionsP2M = /\bP2M\b|merchant\s+payment|POS\s+transaction/i.test(text);
    const mentionsP2P = /\b(?:P2P|P2A)\b/i.test(text);
    if (mentionsP2M && !mentionsP2P) {
      return { category: 'P2M', confidence: 'EXPLICIT' };
    }
    if (mentionsP2P && !mentionsP2M) {
      return { category: 'P2P', confidence: 'EXPLICIT' };
    }

    for (let i = 0; i < MERCHANT_VPA_PATTERNS.length; i++) {
      if (MERCHANT_VPA_PATTERNS[i].test(vpa || '')) {
        return { category: 'P2M', confidence: 'MERCHANT_RULE' };
      }
    }
    for (let i = 0; i < MERCHANT_NAME_PATTERNS.length; i++) {
      if (MERCHANT_NAME_PATTERNS[i].test(combined)) {
        return { category: 'P2M', confidence: 'MERCHANT_RULE' };
      }
    }
    return { category: 'P2P', confidence: 'INFERRED' };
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

    const coreText = stripBoilerplateFooters(fullText) || fullText;
    const utrs = extractAllUtrs(fullText);

    // UPI / VPA / Reversal-with-12-digit-UTR / RBI compensation signal
    const hasUpiSignal =
      /\b(UPI|VPA|Unified\s+Payments)\b/i.test(fullText) ||
      Boolean(extractVpa(fullText)) ||
      (/\b(transfer\s+to|trf\s+to|reversal|auto[\s-]?reversal|REV[\-\/])\b/i.test(fullText) && utrs.length > 0);
    const hasRbiCompSignal =
      /\b(?:RBI|TAT|harmonisation|suo[\s-]?motu)\b/i.test(coreText) &&
      /\b(?:compensation|penalty)\b/i.test(coreText) &&
      /\b(?:delayed|failed\s+(?:UPI|transaction)|auto[\s-]?reversal|TAT)\b/i.test(coreText);

    if (!hasUpiSignal && !hasRbiCompSignal) {
      return null;
    }

    // Remove balance figures & "Rs. 100/day" rule citations when extracting fallback amounts
    const amountSafeText = coreText
      .replace(/(?:available|avail\.?|closing|clear(?:ed)?)\s+bal(?:ance)?\s*(?:is|:|-)?\s*(?:Rs\.?|INR|₹)?\s*[\d,]+(?:\.\d{1,2})?/gi, ' ')
      .replace(/(?:Rs\.?|INR|₹)\s*100(?:\.00)?\s*(?:\/|per\s+)calendar\s*day/gi, ' ')
      .replace(/(?:Rs\.?|INR|₹)\s*100(?:\.00)?\s*(?:\/|per\s+)day/gi, ' ');

    let type = null;
    let amount = null;

    const CURR = '(?:Rs\\.?|INR|₹)\\s*([\\d,]+(?:\\.\\d{1,2})?)';

    // 1. RBI suo-motu ₹100/day compensation credit (must NOT be principal auto-reversal)
    const isPrincipalReversal =
      /\b(?:auto[\s-]?reversal\s+(?:of|credited|processed|for)|reversed\s+and\s+credited|reversal\s+of\s+(?:Rs\.?|INR|₹)|amount\s+has\s+been\s+reversed|REV[\-\/]UPI|UPI[\-\/]REV)\b/i.test(
        coreText
      );
    if (hasRbiCompSignal && !isPrincipalReversal && /\bcredited\b/i.test(coreText)) {
      const compPatterns = [
        new RegExp(CURR + '\\s+(?:has\\s+been|is|was)?\\s*(?:successfully\\s+)?credited', 'i'),
        new RegExp('(?:compensation|penalty)\\s+(?:of|amount|credit)?\\s*[:\\-]?\\s*' + CURR, 'i'),
        new RegExp('credited[^\\n]{0,40}?' + CURR, 'i')
      ];
      for (let i = 0; i < compPatterns.length; i++) {
        const m = amountSafeText.match(compPatterns[i]);
        if (m && m[1]) {
          type = 'COMPENSATION_CREDIT';
          amount = parseAmountNumber(m[1]);
          break;
        }
      }
    }

    // 2. Explicit Failed-UPI Auto-Reversal (strictly distinct from generic merchant order refunds!)
    if (!type) {
      const reversalPatterns = [
        new RegExp(CURR + '\\s+(?:has\\s+been|is|was)?\\s*(?:auto[\\s-]?)?(?:reversed|credited\\s+back)', 'i'),
        new RegExp('(?:auto[\\s-]?reversal|reversal)\\s+(?:of\\s+)?(?:UPI\\s+(?:txn|transaction)\\s+(?:debited[^\\n]{0,60}?of\\s+)?)?' + CURR, 'i'),
        new RegExp('(?:REV[\\-\\/]UPI|UPI[\\-\\/]REV)[\\s\\S]{0,140}?' + CURR, 'i'),
        new RegExp(CURR + '[\\s\\S]{0,140}?(?:REV[\\-\\/]UPI|UPI[\\-\\/]REV)', 'i'),
        new RegExp('(?:failed\\s+UPI|UPI\\s+reversal|transaction\\s+reversal)[\\s\\S]{0,160}?' + CURR + '[\\s\\S]{0,80}?credited', 'i'),
        new RegExp(CURR + '[\\s\\S]{0,100}?(?:credited\\s+(?:back\\s+)?to\\s+(?:your\\s+)?(?:[A-Za-z0-9 ]{0,35})?(?:account|a\\/c)|credited\\s+towards\\s+reversal)[\\s\\S]{0,120}?(?:reversal|failed\\s+(?:UPI|transaction)|unsuccessful)', 'i'),
        new RegExp('(?:reversal|failed\\s+(?:UPI|transaction))[\\s\\S]{0,120}?(?:credited\\s+to\\s+(?:your\\s+)?(?:[A-Za-z0-9 ]{0,35})?(?:account|a\\/c))[\\s\\S]{0,80}?' + CURR, 'i'),
        new RegExp(CURR + '\\s+(?:has\\s+been|is|was)?\\s*credited\\s+towards\\s+(?:auto[\\s-]?)?reversal', 'i')
      ];
      for (let i = 0; i < reversalPatterns.length; i++) {
        const m = amountSafeText.match(reversalPatterns[i]);
        if (m && m[1]) {
          type = 'REVERSAL';
          amount = parseAmountNumber(m[1]);
          break;
        }
      }
    }

    // 3. Generic Merchant Order Refund / Return (NOT an automatic failed-UPI RBI penalty trigger)
    if (!type) {
      const refundPatterns = [
        new RegExp(CURR + '\\s+(?:has\\s+been|is|was)?\\s*refunded', 'i'),
        new RegExp('refund\\s+(?:of\\s+)?' + CURR, 'i'),
        new RegExp(CURR + '[\\s\\S]{0,100}?credited\\s+to\\s+(?:your\\s+)?(?:[A-Za-z0-9 ]{0,35})?(?:account|a\\/c)[\\s\\S]{0,100}?refund', 'i'),
        new RegExp('refund[\\s\\S]{0,100}?credited\\s+to\\s+(?:your\\s+)?(?:[A-Za-z0-9 ]{0,35})?(?:account|a\\/c)[\\s\\S]{0,80}?' + CURR, 'i')
      ];
      for (let i = 0; i < refundPatterns.length; i++) {
        const m = amountSafeText.match(refundPatterns[i]);
        if (m && m[1]) {
          // Only promote to REVERSAL if the email also explicitly mentions failed/unsuccessful UPI
          type = /\b(?:failed\s+(?:UPI|transaction)|unsuccessful\s+UPI|auto[\s-]?reversal)\b/i.test(coreText)
            ? 'REVERSAL'
            : 'REFUND';
          amount = parseAmountNumber(m[1]);
          break;
        }
      }
    }

    // 4. Explicit failed UPI debit (MUST verify account was debited & exclude wrong PIN / low balance!)
    if (!type) {
      const nonDebitFailure =
        /\b(not\s+debited|no\s+amount\s+(?:has\s+been\s+)?(?:debited|deducted)|account\s+(?:was|is|has)\s+not\s+(?:been\s+)?debited|insufficient\s+(?:funds|balance)|(?:wrong|incorrect|invalid)\s+(?:UPI\s+)?PIN|PIN\s+attempts?\s+exceeded)\b/i.test(
          coreText
        );
      const looksFailed =
        !nonDebitFailure &&
        /\b(UPI\s+transaction\s+failed|failed\s+UPI|transaction\s+(?:has\s+)?failed|unsuccessful\s+UPI|could\s+not\s+be\s+completed|beneficiary\s+(?:account\s+)?not\s+credited)\b/i.test(
          coreText
        ) &&
        /\b(debited|deducted|reversal\s+(?:is\s+)?(?:under\s+process|pending|initiated)|will\s+be\s+reversed|beneficiary\s+(?:account\s+)?not\s+credited)\b/i.test(
          coreText
        ) &&
        !/\b(successfully\s+reversed|has\s+been\s+credited\s+back|amount\s+has\s+been\s+reversed|successfully\s+credited\s+to\s+your\s+account)\b/i.test(
          coreText
        );

      if (looksFailed) {
        const failedAmtPatterns = [
          new RegExp('(?:failed|unsuccessful)[^\\n]{0,40}?' + CURR, 'i'),
          new RegExp(CURR + '[^\\n]{0,40}?(?:debited|deducted|failed|could\\s+not\\s+be\\s+completed)', 'i'),
          new RegExp('(?:debited|deducted)[^\\n]{0,40}?' + CURR, 'i'),
          new RegExp(CURR, 'i')
        ];
        for (let i = 0; i < failedAmtPatterns.length; i++) {
          const m = amountSafeText.match(failedAmtPatterns[i]);
          if (m && m[1]) {
            type = 'FAILED';
            amount = parseAmountNumber(m[1]);
            break;
          }
        }
      }
    }

    // 5. Directional DEBIT (anchored to user's account; never matches reversal wording)
    if (!type && !isPrincipalReversal) {
      const debitPatterns = [
        new RegExp(
          CURR + '\\s+(?:has\\s+been|is|was)?\\s*debited\\s+(?:via\\s+UPI\\s+)?from\\s+(?:your\\s+)?(?:[A-Za-z0-9 ]{0,45})?(?:account|a\\/c|ac\\b)',
          'i'
        ),
        new RegExp(
          '(?:your\\s+)?(?:[A-Za-z0-9 ]{0,45})?(?:account|a\\/c|ac\\b)\\s*(?:no\\.?|number|ending(?:\\s+with|\\s+in)?)?\\s*[*xX#\\d]{2,}\\s*(?:[-–—]\\s*)?(?:has\\s+been|is|was|has\\s+a)?\\s*(?:debited|debit\\s+by\\s+transfer)\\s*(?:on\\s+' +
            DATE_TOKEN_SRC +
            '\\s*)?(?:by|for|with|of)?\\s*' +
            CURR,
          'i'
        ),
        new RegExp('Amount\\s+Debited\\s*[:\\-]\\s*' + CURR, 'i'),
        new RegExp('debited\\s+(?:from|via\\s+UPI\\s+from|by|for|with)\\s+(?:your\\s+)?(?:[A-Za-z0-9 ]{0,40})?(?:account|a\\/c)?[^\\n]{0,45}?' + CURR, 'i'),
        new RegExp('(?:UPI\\s+payment\\s+of|Sent|Paid)\\s+' + CURR + '\\s+(?:from|via|to)', 'i'),
        new RegExp(CURR + '\\s+(?:has\\s+been\\s+)?(?:sent|paid|deducted)\\s+(?:from|via|to)', 'i')
      ];
      for (let i = 0; i < debitPatterns.length; i++) {
        const m = amountSafeText.match(debitPatterns[i]);
        if (m && m[1]) {
          type = 'DEBIT';
          amount = parseAmountNumber(m[1]);
          break;
        }
      }
    }

    // 6. Directional CREDIT (anchored to user's account)
    if (!type) {
      const creditPatterns = [
        new RegExp(
          CURR + '\\s+(?:has\\s+been|is|was)?\\s*(?:successfully\\s+)?credited\\s+(?:via\\s+UPI\\s+)?to\\s+(?:your\\s+)?(?:[A-Za-z0-9 ]{0,45})?(?:account|a\\/c|ac\\b)',
          'i'
        ),
        new RegExp(
          '(?:your\\s+)?(?:[A-Za-z0-9 ]{0,45})?(?:account|a\\/c|ac\\b)\\s*(?:no\\.?|number|ending(?:\\s+with|\\s+in)?)?\\s*[*xX#\\d]{2,}\\s*(?:[-–—]\\s*)?(?:has\\s+been|is|was)?\\s*(?:successfully\\s+)?credited\\s*(?:on\\s+' +
            DATE_TOKEN_SRC +
            '\\s*)?(?:by|for|with)?\\s*' +
            CURR,
          'i'
        ),
        new RegExp('Amount\\s+Credited\\s*[:\\-]\\s*' + CURR, 'i'),
        new RegExp('Received\\s+' + CURR + '\\s+(?:in|into|from)', 'i')
      ];
      for (let i = 0; i < creditPatterns.length; i++) {
        const m = amountSafeText.match(creditPatterns[i]);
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
    const utr = utrs.length ? utrs[0] : '';
    const catInfo = classifyCategoryDetailed(vpa, counterparty, coreText);

    const emailDateObj = input.date ? new Date(input.date) : new Date();
    const emailTimestampMs = isNaN(emailDateObj.getTime()) ? Date.now() : emailDateObj.getTime();
    const emailDateIST = toISTDateString(emailTimestampMs);
    const bodyDateIST = parseBodyDateIST(coreText, emailDateIST, type);
    const txnDateIST = bodyDateIST || emailDateIST;

    return {
      messageId: input.messageId || '',
      threadId: input.threadId || '',
      bankId: bankInfo.bankId,
      bankName: bankInfo.bankName,
      senderVerified: bankInfo.senderVerified,
      senderEmail: bankInfo.senderEmail,
      type: type, // 'DEBIT' | 'CREDIT' | 'REVERSAL' | 'REFUND' | 'FAILED' | 'COMPENSATION_CREDIT'
      amount: amount,
      isSub500: amount <= subThreshold,
      accountLast4: accountLast4,
      vpa: vpa,
      counterparty: counterparty,
      category: catInfo.category, // 'P2P' (T+1) | 'P2M' (T+5)
      categoryConfidence: catInfo.confidence, // 'EXPLICIT' | 'MERCHANT_RULE' | 'INFERRED'
      utr: utr,
      utrs: utrs,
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
   * Returns null if dates are invalid or if reversalDateIST is earlier than txnDateIST.
   */
  function calculateRbiClaim(params) {
    const category = params.category === 'P2M' ? 'P2M' : 'P2P';
    const tatDays = category === 'P2M' ? 5 : 1;
    const txnDateIST = toISTDateString(params.txnDateIST);
    const asOfDateIST = toISTDateString(params.asOfDateIST || new Date());
    const reversalDateIST = params.reversalDateIST ? toISTDateString(params.reversalDateIST) : null;
    const deadlineIST = addCalendarDaysIST(txnDateIST, tatDays);

    if (!txnDateIST || !deadlineIST || !asOfDateIST) {
      return null;
    }

    if (reversalDateIST && calendarDaysBetweenIST(txnDateIST, reversalDateIST) < 0) {
      return null;
    }

    const compareDateIST = reversalDateIST || asOfDateIST;
    const delayDays = Math.max(0, calendarDaysBetweenIST(deadlineIST, compareDateIST));
    const grossCompensationDue = delayDays * RBI_PENALTY_PER_DAY_INR;
    const suoMotuAmount =
      typeof params.suoMotuAmount === 'number' && params.suoMotuAmount > 0
        ? Math.round(params.suoMotuAmount * 100) / 100
        : params.suoMotuPaid
          ? grossCompensationDue
          : 0;
    const netCompensationDue = Math.max(0, Math.round((grossCompensationDue - suoMotuAmount) * 100) / 100);
    const suoMotuPaid = grossCompensationDue > 0 && netCompensationDue === 0;

    let status;
    if (reversalDateIST) {
      if (delayDays === 0) {
        status = 'REVERSED_ON_TIME';
      } else if (suoMotuPaid) {
        status = 'COMPENSATION_PAID';
      } else if (suoMotuAmount > 0 && netCompensationDue > 0) {
        status = 'PARTIAL_COMPENSATION_SHORTFALL';
      } else {
        status = 'CLAIM_DUE_LATE_REVERSAL';
      }
    } else {
      if (delayDays > 0) {
        status = suoMotuPaid
          ? 'COMPENSATION_PAID'
          : suoMotuAmount > 0
            ? 'PARTIAL_COMPENSATION_SHORTFALL'
            : 'OVERDUE_UNREVERSED';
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
      grossCompensationDue: grossCompensationDue,
      compensationDue: netCompensationDue,
      suoMotuPaid: suoMotuPaid,
      suoMotuAmount: suoMotuAmount,
      status: status
    };
  }

  /**
   * Reconcile parsed UPI transactions:
   *  1. Coalesce duplicate DEBIT + FAILED alerts sharing the same (bankId, utr, amount)
   *  2. Promote plain CREDIT sharing exact (bankId, utr, amount) with an earlier debit into REVERSAL
   *  3. Match REVERSAL (and explicit-failure REFUND) emails across all extracted UTRs, supporting
   *     partial/split reversals and flagging ambiguous non-UTR fallback collisions
   *  4. Detect possible failed-retry pairs (ignoring already reversed or already flagged pairs)
   *  5. Match RBI suo-motu COMPENSATION_CREDIT emails (detecting underpayment shortfalls)
   */
  function analyzeTransactions(transactions, options) {
    const opts = options || {};
    const asOfDateIST = toISTDateString(opts.asOfDateIST || new Date());
    const retryWindowMs = (typeof opts.retryWindowMinutes === 'number' ? opts.retryWindowMinutes : 5) * 60 * 1000;
    const subThreshold =
      typeof opts.subSmsThreshold === 'number' ? opts.subSmsThreshold : DEFAULT_SUB_SMS_THRESHOLD_INR;

    const txns = (transactions || [])
      .map(function (t, idx) {
        const utrs = Array.isArray(t.utrs) && t.utrs.length ? t.utrs.slice() : t.utr ? [t.utr] : [];
        return Object.assign(
          {
            _idx: idx,
            utrs: utrs,
            possibleRetry: false,
            retryPairUtr: '',
            matchedReversalId: '',
            matchedDebitId: '',
            rbiStatus: '',
            inferredReversal: false,
            coalescedInto: '',
            ambiguousReversalMatch: false
          },
          t
        );
      })
      .sort(function (a, b) {
        return (a.timestampMs || 0) - (b.timestampMs || 0);
      });

    // 0. Coalesce DEBIT + FAILED emails sharing exact (bankId, utr, amount) into one logical FAILED debit
    const rawDebitsAndFailed = txns.filter(function (t) {
      return t.type === 'DEBIT' || t.type === 'FAILED';
    });
    const logicalByKey = new Map();
    const debitsAndFailed = [];
    const coalescedChildren = new Map(); // primary._idx -> [childTxns]

    for (let i = 0; i < rawDebitsAndFailed.length; i++) {
      const d = rawDebitsAndFailed[i];
      const key = d.utr ? d.bankId + ':' + d.utr + ':' + d.amount.toFixed(2) : '';
      if (key && logicalByKey.has(key)) {
        const primary = logicalByKey.get(key);
        if (d.type === 'FAILED') primary._coalescedFailed = true;
        if (d.userFlaggedFailed) primary.userFlaggedFailed = true;
        if (d.categoryConfidence === 'EXPLICIT' && primary.categoryConfidence !== 'EXPLICIT') {
          primary.category = d.category;
          primary.categoryConfidence = d.categoryConfidence;
        }
        d.coalescedInto = primary.messageId || primary.utr || ('txn-' + primary._idx);
        const list = coalescedChildren.get(primary._idx) || [];
        list.push(d);
        coalescedChildren.set(primary._idx, list);
      } else {
        if (key) logicalByKey.set(key, d);
        d._reversedAmount = 0;
        d._reversalList = [];
        debitsAndFailed.push(d);
      }
    }

    // Build UTR -> logical debit lookup
    const debitByBankUtr = new Map();
    for (let i = 0; i < debitsAndFailed.length; i++) {
      const d = debitsAndFailed[i];
      const allUtrs = d.utrs && d.utrs.length ? d.utrs : d.utr ? [d.utr] : [];
      for (let u = 0; u < allUtrs.length; u++) {
        debitByBankUtr.set(d.bankId + ':' + allUtrs[u], d);
      }
    }

    // Collect reversals: explicit REVERSAL, UTR-matched plain CREDIT, and REFUND only for failed debits
    const reversals = [];
    for (let i = 0; i < txns.length; i++) {
      const t = txns[i];
      if (t.type === 'REVERSAL') {
        reversals.push(t);
      } else if (t.type === 'CREDIT' || t.type === 'REFUND') {
        const revUtrs = t.utrs && t.utrs.length ? t.utrs : t.utr ? [t.utr] : [];
        let orig = null;
        for (let u = 0; u < revUtrs.length; u++) {
          const hit = debitByBankUtr.get(t.bankId + ':' + revUtrs[u]);
          if (hit) {
            orig = hit;
            break;
          }
        }
        if (
          orig &&
          calendarDaysBetweenIST(orig.txnDateIST, t.txnDateIST) >= 0 &&
          t.amount <= orig.amount + 0.01
        ) {
          // Generic REFUND only triggers reversal tracking if the debit was explicitly FAILED / userFlaggedFailed;
          // plain CREDIT with exact same 12-digit UTR + full amount is promoted as a bank auto-reversal.
          const isExplicitFailure = orig.type === 'FAILED' || orig._coalescedFailed || orig.userFlaggedFailed;
          if (
            (t.type === 'CREDIT' && Math.abs(orig.amount - t.amount) < 0.005) ||
            (t.type === 'REFUND' && isExplicitFailure)
          ) {
            t.inferredReversal = true;
            reversals.push(t);
          }
        }
      }
    }

    const compCredits = txns.filter(function (t) {
      return t.type === 'COMPENSATION_CREDIT';
    });

    // 1. Match REVERSAL emails to logical DEBIT / FAILED transactions (with partial/split support)
    for (let i = 0; i < reversals.length; i++) {
      const rev = reversals[i];
      let match = null;
      const revUtrs = rev.utrs && rev.utrs.length ? rev.utrs : rev.utr ? [rev.utr] : [];

      // 1a. Exact (bankId, UTR) match checking remaining unreversed amount
      for (let u = 0; u < revUtrs.length && !match; u++) {
        const candidate = debitByBankUtr.get(rev.bankId + ':' + revUtrs[u]);
        if (
          candidate &&
          candidate._reversedAmount < candidate.amount - 0.01 &&
          calendarDaysBetweenIST(candidate.txnDateIST, rev.txnDateIST) >= 0
        ) {
          match = candidate;
        }
      }

      // 1b. Non-UTR fallback (only for explicit REVERSAL; guards against daily-repeat collisions)
      if (!match && !rev.inferredReversal) {
        const candidates = [];
        for (let j = 0; j < debitsAndFailed.length; j++) {
          const d = debitsAndFailed[j];
          if (d._reversedAmount >= d.amount - 0.01) continue;
          if (d.bankId !== rev.bankId) continue;
          const remaining = d.amount - d._reversedAmount;
          if (rev.amount > remaining + 0.01) continue;
          const exactAmount = Math.abs(remaining - rev.amount) <= 0.01;
          if (!exactAmount && !(d.type === 'FAILED' || d._coalescedFailed || d.userFlaggedFailed)) continue;
          if (d.accountLast4 && rev.accountLast4 && d.accountLast4 !== rev.accountLast4) continue;
          const daysGap = calendarDaysBetweenIST(d.txnDateIST, rev.txnDateIST);
          if (daysGap < 0 || daysGap > 30) continue;

          let score = 100 - daysGap;
          const isExplicitFail = d.type === 'FAILED' || d._coalescedFailed || d.userFlaggedFailed;
          const sameVpa = Boolean(d.vpa && rev.vpa && d.vpa === rev.vpa);
          if (isExplicitFail) score += 80;
          if (sameVpa) score += 50;
          if (exactAmount) score += 20;
          candidates.push({ debit: d, score: score, isExplicitFail: isExplicitFail, sameVpa: sameVpa });
        }

        if (candidates.length === 1) {
          match = candidates[0].debit;
        } else if (candidates.length > 1) {
          candidates.sort(function (a, b) {
            return b.score - a.score;
          });
          // Only auto-match across multiple same-amount debits if the top candidate is clearly
          // disambiguated by explicit failure status or matching VPA; otherwise mark ambiguous.
          const top = candidates[0];
          const second = candidates[1];
          if ((top.isExplicitFail && !second.isExplicitFail) || (top.sameVpa && !second.sameVpa)) {
            match = top.debit;
          } else {
            rev.ambiguousReversalMatch = true;
          }
        }
      }

      if (match) {
        match._reversedAmount = Math.round((match._reversedAmount + rev.amount) * 100) / 100;
        match._reversalList.push(rev);
        match.matchedReversalId = rev.messageId || rev.utr || ('rev-' + rev._idx);
        rev.matchedDebitId = match.messageId || match.utr || ('deb-' + match._idx);
      }
    }

    // 2. Detect duplicate-debit failed-retry suspects (same bank, amount, party within 5m, diff UTR)
    for (let i = 0; i < debitsAndFailed.length; i++) {
      const first = debitsAndFailed[i];
      if (first.type !== 'DEBIT' || first._coalescedFailed || first.userFlaggedFailed) continue;
      if (first._reversalList.length > 0) continue;

      for (let j = i + 1; j < debitsAndFailed.length; j++) {
        const second = debitsAndFailed[j];
        if (second.type !== 'DEBIT' || second._coalescedFailed) continue;
        if (second._reversalList.length > 0) continue;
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

    // 3. Build RBI claims list (reversed txns + explicit/coalesced FAILED + userFlaggedFailed)
    const usedCompIdx = new Set();
    const claims = [];

    for (let i = 0; i < debitsAndFailed.length; i++) {
      const d = debitsAndFailed[i];
      const revList = d._reversalList || [];
      const isFullyReversed = revList.length > 0 && d._reversedAmount >= d.amount - 0.01;
      const isPartialReversal = revList.length > 0 && !isFullyReversed;
      const shouldTrack = Boolean(
        revList.length > 0 || d.type === 'FAILED' || d._coalescedFailed || d.userFlaggedFailed
      );
      if (!shouldTrack) continue;

      let finalReversalDate = null;
      let latestRev = null;
      if (revList.length > 0) {
        const sortedRevs = revList.slice().sort(function (a, b) {
          return calendarDaysBetweenIST(a.txnDateIST, b.txnDateIST);
        });
        latestRev = sortedRevs[sortedRevs.length - 1];
        if (isFullyReversed) {
          finalReversalDate = latestRev.txnDateIST;
        }
      }

      const baseCalc = calculateRbiClaim({
        txnDateIST: d.txnDateIST,
        category: d.category,
        reversalDateIST: finalReversalDate,
        asOfDateIST: asOfDateIST,
        suoMotuAmount: 0
      });
      if (!baseCalc) continue;

      // Match suo-motu compensation credits (supports detecting partial underpayments!)
      let suoMotuAmount = 0;
      if (baseCalc.grossCompensationDue > 0) {
        for (let k = 0; k < compCredits.length; k++) {
          const c = compCredits[k];
          if (usedCompIdx.has(c._idx)) continue;
          if (c.bankId !== d.bankId) continue;
          const afterDeadline = calendarDaysBetweenIST(baseCalc.deadlineIST, c.txnDateIST) >= 0;
          if (!afterDeadline) continue;

          const cUtrs = c.utrs && c.utrs.length ? c.utrs : c.utr ? [c.utr] : [];
          const sameUtr = Boolean(d.utr && cUtrs.indexOf(d.utr) !== -1);
          const sameExactPenalty = !cUtrs.length && Math.abs(c.amount - baseCalc.grossCompensationDue) < 0.01;
          if (sameUtr || sameExactPenalty) {
            suoMotuAmount = Math.round((suoMotuAmount + c.amount) * 100) / 100;
            usedCompIdx.add(c._idx);
          }
        }
      }

      const finalCalc = calculateRbiClaim({
        txnDateIST: d.txnDateIST,
        category: d.category,
        reversalDateIST: finalReversalDate,
        asOfDateIST: asOfDateIST,
        suoMotuAmount: suoMotuAmount
      });

      d.rbiStatus = finalCalc.status;
      const children = coalescedChildren.get(d._idx) || [];
      for (let ch = 0; ch < children.length; ch++) {
        children[ch].rbiStatus = finalCalc.status;
      }

      const needsCategoryReview =
        d.category === 'P2P' &&
        d.categoryConfidence === 'INFERRED' &&
        finalCalc.delayDays > 0 &&
        finalCalc.delayDays <= 4;

      claims.push({
        claimKey: (d.utr || d.messageId || ('txn-' + d._idx)) + ':' + d.txnDateIST,
        messageId: d.messageId,
        bankId: d.bankId,
        bankName: d.bankName,
        accountLast4: d.accountLast4,
        amount: d.amount,
        reversedAmount: d._reversedAmount,
        partialReversal: isPartialReversal,
        counterparty: d.counterparty,
        vpa: d.vpa,
        utr: d.utr,
        txnDateIST: finalCalc.txnDateIST,
        category: finalCalc.category,
        categoryConfidence: d.categoryConfidence || 'EXPLICIT',
        needsCategoryReview: needsCategoryReview,
        tatDays: finalCalc.tatDays,
        tatLabel: finalCalc.tatLabel,
        deadlineIST: finalCalc.deadlineIST,
        reversalDateIST: finalCalc.reversalDateIST,
        reversalMessageId: latestRev ? latestRev.messageId : '',
        asOfDateIST: finalCalc.asOfDateIST,
        delayDays: finalCalc.delayDays,
        grossCompensationDue: finalCalc.grossCompensationDue,
        compensationDue: finalCalc.compensationDue,
        suoMotuPaid: finalCalc.suoMotuPaid,
        suoMotuAmount: finalCalc.suoMotuAmount,
        status: finalCalc.status,
        source:
          (isPartialReversal
            ? 'Partial reversal (' + formatINR(d._reversedAmount) + ' of ' + formatINR(d.amount) + ')'
            : latestRev
              ? latestRev.inferredReversal
                ? 'UTR-matched reversal credit'
                : 'Auto-matched reversal'
              : d.type === 'FAILED' || d._coalescedFailed
                ? 'Bank failed-UPI alert'
                : 'User flagged failed') +
          (needsCategoryReview ? ' · Verify P2P vs P2M' : '')
      });
    }

    // 4. Compute concise rollup stats
    let totalDebitsAmount = 0;
    let totalDebitsCount = 0;
    let sub500DebitsAmount = 0;
    let sub500DebitsCount = 0;
    let todaySub500Amount = 0;
    let todaySub500Count = 0;
    let retrySuspectCount = 0;

    for (let i = 0; i < txns.length; i++) {
      const t = txns[i];
      if (t.type === 'DEBIT' && !t.coalescedInto) {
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
        if (t.possibleRetry && !t.userFlaggedFailed) retrySuspectCount++;
      }
    }

    const actionableClaims = claims.filter(function (c) {
      return (
        c.status === 'CLAIM_DUE_LATE_REVERSAL' ||
        c.status === 'OVERDUE_UNREVERSED' ||
        c.status === 'PARTIAL_COMPENSATION_SHORTFALL'
      );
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
        totalCompensationOwed: Math.round(totalCompensationOwed * 100) / 100
      }
    };
  }

  /* --------------------------------------------------------------------------
   * Formal RBI ₹100/Day Escalation Draft Generator
   * ------------------------------------------------------------------------*/

  function formatINR(amount) {
    const num = Number(amount) || 0;
    const sign = num < 0 ? '-' : '';
    const abs = Math.abs(num);
    const parts = abs.toFixed(abs % 1 === 0 ? 0 : 2).split('.');
    let intPart = parts[0];
    if (intPart.length > 3) {
      const last3 = intPart.slice(-3);
      const rest = intPart.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
      intPart = rest + ',' + last3;
    }
    return sign + '₹' + intPart + (parts[1] ? '.' + parts[1] : '');
  }

  function buildRbiClaimDraft(claim, userMeta) {
    const meta = userMeta || {};
    const bank = BANKS[claim.bankId] || BANKS.OTHER;
    const customerName = meta.customerName || '[Your Full Name]';
    const registeredMobile = meta.registeredMobile || '[Your Registered Mobile Number]';
    const priorTicketId = meta.priorTicketId || '[Optional: Level-1 Bank Ticket / SR Number]';
    const isUnreversed = !claim.reversalDateIST;
    const isShortfall = claim.status === 'PARTIAL_COMPENSATION_SHORTFALL';

    const subject =
      'RBI TAT Compensation Claim (' +
      formatINR(claim.compensationDue) +
      (isShortfall ? ' Shortfall' : '') +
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
      isShortfall
        ? 'I am writing regarding a shortfall in the Reserve Bank of India (RBI) Turn Around Time (TAT) compensation credited for a failed UPI transaction from my account.'
        : isUnreversed
          ? 'I am writing regarding a failed UPI transaction from my account that has not yet been auto-reversed within the Reserve Bank of India (RBI) mandated Turn Around Time (TAT).'
          : 'I am writing regarding a failed UPI transaction from my account whose auto-reversal was delayed beyond the Reserve Bank of India (RBI) mandated Turn Around Time (TAT), without the mandatory suo motu (automatic) compensation credit.',
      '',
      'Transaction & SLA Breach Details:',
      '- Bank: ' + bank.name,
      '- Account Ending: ' + (claim.accountLast4 ? 'XX' + claim.accountLast4 : '[Last 4 digits]'),
      '- Transaction Date (T): ' + claim.txnDateIST + ' (IST)',
      '- Transaction Amount: ' + formatINR(claim.amount),
      '- UPI Reference / UTR / RRN: ' + (claim.utr || '[Enter your 12-digit UPI Ref / UTR from GPay/PhonePe/bank email]'),
      '- Beneficiary / UPI ID (VPA): ' + beneficiaryDisplay,
      '- Transaction Category: ' + (claim.category === 'P2M' ? 'UPI Merchant / PoS (P2M)' : 'UPI Person-to-Person (P2P)'),
      '- Applicable RBI TAT Deadline: ' + claim.deadlineIST + ' (' + claim.tatLabel + ')',
      '- Actual Reversal Date: ' + (claim.reversalDateIST || 'NOT YET REVERSED (as of ' + claim.asOfDateIST + ')'),
      '- Calendar Days Delayed Past TAT: ' + claim.delayDays + ' ' + (claim.delayDays === 1 ? 'day' : 'days'),
      '- Statutory RBI Compensation Due (@ ₹100/calendar day): ' +
        formatINR(claim.compensationDue) +
        (isShortfall
          ? ' (balance shortfall after ' + formatINR(claim.suoMotuAmount) + ' already credited against ' + formatINR(claim.grossCompensationDue) + ' owed)'
          : ''),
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
      'Note before sending (delete this note): ' +
        (claim.needsCategoryReview
          ? 'VERIFY CATEGORY FIRST: This payment was inferred as Person-to-Person (T+1 day). If you paid a local shop or merchant (P2M), RBI allows T+5 days before ₹100/day applies — change Category to P2M in your Sheet if it was a merchant. '
          : '') +
        bank.escalationNote
    ];

    return {
      to: bank.grievanceEmail,
      portalUrl: bank.grievancePortal,
      subject: subject,
      body: lines.join('\n')
    };
  }

  /**
   * Locally scrub PII (12-digit UTRs, account digits, UPI IDs, amounts, personal emails/phones)
   * from a bank alert sample so a user can safely share broken templates in a GitHub Issue.
   */
  function redactSampleEmail(rawText) {
    return String(rawText || '')
      .replace(/\b\d{12}\b/g, 'XXXXXXXXXXXX')
      .replace(/\b(\+?91[\s-]?)?[6-9]\d{9}\b/g, '98XXXXXXXX')
      .replace(/(\*{2}|X{2,}|ending\s+(?:with\s+|in\s+)?|A\/c\s*(?:No\.?|Number)?\s*[:\-]?\s*[*xX#]*)(\d{3,4})\b/gi, '$11234')
      .replace(/\b([a-zA-Z0-9._-]{2,})@([a-zA-Z0-9.-]+)\b/g, function (m, user, dom) {
        if (NON_VPA_EMAIL_DOMAINS.has(dom.toLowerCase()) || /bank/i.test(dom)) {
          return m;
        }
        return 'user@' + dom;
      })
      .replace(/(Rs\.?|INR|₹)\s*[\d,]+(?:\.\d{1,2})?/gi, '$1 100.00');
  }

  return {
    VERSION: VERSION,
    BANKS: BANKS,
    SUPPORTED_BANK_IDS: SUPPORTED_BANK_IDS,
    sanitizeSheetText: sanitizeSheetText,
    unsanitizeSheetText: unsanitizeSheetText,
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
    redactSampleEmail: redactSampleEmail
  };
})();
