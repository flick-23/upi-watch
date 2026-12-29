import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import core from '../src/core.js';
import demoFixtures from '../src/demoFixtures.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CODE_GS_PATH = path.resolve(__dirname, '..', 'dist', 'Code.gs');

function toDdMmYy(iso) {
  const p = iso.split('-');
  return p[2] + '-' + p[1] + '-' + p[0].slice(2);
}

/**
 * Realistic Google Apps Script VM Mock:
 * - Enforces Google Sheets' default 1,000-row sheet dimension limit on fixed A1 ranges
 * - Strips leading "'" text prefix on setValues() AND coerces unquoted YYYY-MM-DD into a
 *   non-IST (UTC+8 Singapore) JS Date object so date-coercion bugs cannot hide!
 * - Supports multi-message grouped Gmail conversation threads & Authentication-Results headers
 * - Supports empty Session.getActiveUser().getEmail() on triggers (requiring getEffectiveUser)
 * - Enforces RFC 7230 ASCII-only HTTP headers on UrlFetchApp.fetch() and returns HTTP status codes
 */
function createRealisticAppsScriptEnv(initialThreadSpecs, options = {}) {
  const opts = options || {};
  const state = {
    props: new Map(),
    labels: new Map(),
    drafts: [],
    sentEmails: [],
    triggers: [],
    urlFetchCalls: [],
    sheets: new Map(),
    sheetCreationOrder: [],
    logs: [],
    gmailMessageReads: 0,
    searchQueries: [],
    spreadsheetTimeZone: opts.initialTimeZone || 'Asia/Singapore',
    flushes: 0
  };

  function makeRange(sheetObj, r, c, numRows = 1, numCols = 1) {
    return {
      setValue(val) {
        this.setValues([[val]]);
        return this;
      },
      setFormula(val) {
        return this.setValue(val);
      },
      setValues(matrix) {
        for (let i = 0; i < matrix.length; i++) {
          const rowIdx = r - 1 + i;
          while (sheetObj.grid.length <= rowIdx) sheetObj.grid.push([]);
          while (sheetObj.displayGrid.length <= rowIdx) sheetObj.displayGrid.push([]);
          for (let j = 0; j < matrix[i].length; j++) {
            const colIdx = c - 1 + j;
            const raw = matrix[i][j];
            if (typeof raw === 'string' && raw.startsWith("'")) {
              // Real Sheets consumes leading "'" and stores literal plain text
              const text = raw.slice(1);
              sheetObj.grid[rowIdx][colIdx] = text;
              sheetObj.displayGrid[rowIdx][colIdx] = text;
            } else if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw)) {
              // Real Sheets auto-coerces unquoted YYYY-MM-DD into midnight in spreadsheet TZ!
              const tzOffset = state.spreadsheetTimeZone === 'Asia/Kolkata' ? '+05:30' : '+08:00';
              sheetObj.grid[rowIdx][colIdx] = new Date(raw + 'T00:00:00' + tzOffset);
              sheetObj.displayGrid[rowIdx][colIdx] = raw;
            } else {
              sheetObj.grid[rowIdx][colIdx] = raw;
              sheetObj.displayGrid[rowIdx][colIdx] = raw === null || raw === undefined ? '' : String(raw);
            }
          }
        }
        return this;
      },
      getValues() {
        const out = [];
        for (let i = 0; i < numRows; i++) {
          const row = [];
          const gridRow = sheetObj.grid[r - 1 + i] || [];
          for (let j = 0; j < numCols; j++) {
            row.push(gridRow[c - 1 + j] !== undefined ? gridRow[c - 1 + j] : '');
          }
          out.push(row);
        }
        return out;
      },
      getDisplayValues() {
        const out = [];
        for (let i = 0; i < numRows; i++) {
          const row = [];
          const gridRow = sheetObj.displayGrid[r - 1 + i] || [];
          for (let j = 0; j < numCols; j++) {
            row.push(gridRow[c - 1 + j] !== undefined ? gridRow[c - 1 + j] : '');
          }
          out.push(row);
        }
        return out;
      },
      clearContent() {
        for (let i = 0; i < numRows; i++) {
          const gridRow = sheetObj.grid[r - 1 + i];
          const dispRow = sheetObj.displayGrid[r - 1 + i];
          if (gridRow) {
            for (let j = 0; j < numCols; j++) gridRow[c - 1 + j] = '';
          }
          if (dispRow) {
            for (let j = 0; j < numCols; j++) dispRow[c - 1 + j] = '';
          }
        }
        return this;
      },
      merge() { return this; },
      setFontFamily() { return this; },
      setFontSize() { return this; },
      setFontWeight() { return this; },
      setFontColor() { return this; },
      setBackground() { return this; },
      setNumberFormat() { return this; },
      setWrap() { return this; },
      setVerticalAlignment() { return this; },
      insertCheckboxes() { return this; },
      setDataValidation() { return this; }
    };
  }

  function makeSheet(name) {
    const sheetObj = {
      name,
      maxRows: 1000, // Google Sheets default!
      grid: [],
      displayGrid: [],
      conditionalRules: [],
      getName() { return this.name; },
      setName(newName) {
        state.sheets.delete(this.name);
        this.name = newName;
        state.sheets.set(newName, this);
        state.sheetCreationOrder.push(newName);
        return this;
      },
      getMaxRows() { return this.maxRows; },
      getLastRow() {
        for (let i = this.grid.length - 1; i >= 0; i--) {
          if (this.grid[i] && this.grid[i].some((v) => v !== '' && v !== undefined && v !== null)) {
            return i + 1;
          }
        }
        return 0;
      },
      getRange(r, c, nr, nc) {
        if (typeof r === 'string') {
          const colNum = (letters) => letters.split('').reduce((acc, ch) => acc * 26 + (ch.charCodeAt(0) - 64), 0);
          const openCol = /^([A-Z]+)(\d+):([A-Z]+)$/.exec(r);
          if (openCol) {
            const r1 = Number(openCol[2]);
            const c1 = colNum(openCol[1]);
            const c2 = colNum(openCol[3]);
            return makeRange(this, r1, c1, this.maxRows - r1 + 1, c2 - c1 + 1);
          }
          const m = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(r);
          const r1 = Number(m[2]);
          const c1 = colNum(m[1]);
          const r2 = m[4] ? Number(m[4]) : r1;
          const c2 = m[3] ? colNum(m[3]) : c1;
          if (r2 > this.maxRows) {
            throw new Error('The coordinates of the range are outside the dimensions of the sheet.');
          }
          return makeRange(this, r1, c1, r2 - r1 + 1, c2 - c1 + 1);
        }
        return makeRange(this, r, c, nr || 1, nc || 1);
      },
      deleteRow(rowNum) {
        this.grid.splice(rowNum - 1, 1);
        this.displayGrid.splice(rowNum - 1, 1);
      },
      setHiddenGridlines() {},
      setFrozenRows() {},
      setColumnWidth() {},
      setColumnWidths() {},
      setRowHeight() {},
      hideColumns() {},
      setConditionalFormatRules(rules) {
        this.conditionalRules = rules;
      }
    };
    state.sheets.set(name, sheetObj);
    if (name !== 'Sheet1') state.sheetCreationOrder.push(name);
    return sheetObj;
  }

  makeSheet('Sheet1');
  const spreadsheet = {
    id: 'mock-ss-1',
    getId() { return this.id; },
    getUrl() { return 'https://docs.google.com/spreadsheets/d/mock-ss-1/edit'; },
    getSheets() { return Array.from(state.sheets.values()); },
    getSheetByName(n) { return state.sheets.get(n) || null; },
    insertSheet(n) { return makeSheet(n); },
    setSpreadsheetTimeZone(tz) { state.spreadsheetTimeZone = tz; }
  };

  function wrapMsg(em, fallbackId) {
    const id = em.messageId || fallbackId;
    return {
      getId: () => id,
      getFrom: () => em.from,
      getSubject: () => em.subject,
      getPlainBody: () => em.body,
      getBody: () => em.body,
      getDate: () => new Date(em.date),
      getHeader: (name) => (em.headers && em.headers[name]) || ''
    };
  }

  const threads = initialThreadSpecs.map((spec, idx) => {
    const labelSet = new Set(spec.labels || []);
    const threadId = spec.threadId || ('thr-' + idx);
    const msgs = (spec.messages || [spec]).map((m, mi) => wrapMsg(m, 'real-msg-' + idx + '-' + mi));
    return {
      _msgs: msgs,
      _labels: labelSet,
      getId: () => threadId,
      getMessages: () => {
        state.gmailMessageReads++;
        return msgs.slice();
      },
      getLabels: () => Array.from(labelSet).map((name) => ({ getName: () => name })),
      addLabel: (lbl) => labelSet.add(lbl.getName())
    };
  });

  function makeLabelObj(name) {
    return {
      getName: () => name,
      addToThreads: (thrList) => {
        for (const t of thrList) t._labels.add(name);
      }
    };
  }

  const env = {
    console,
    Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Map,
    Set,
    Error,
    parseFloat,
    isFinite,
    isNaN,
    encodeURIComponent,
    Logger: { log: (m) => state.logs.push(String(m)) },
    Session: {
      // Simulate real trigger behavior where getActiveUser().getEmail() is empty!
      getActiveUser: () => ({ getEmail: () => (opts.emptyActiveUser ? '' : 'venki@example.com') }),
      getEffectiveUser: () => ({ getEmail: () => 'venki@example.com' })
    },
    LockService: {
      getUserLock: () => ({ tryLock: () => true, releaseLock: () => {} })
    },
    PropertiesService: {
      getUserProperties: () => ({
        getProperty: (k) => (state.props.has(k) ? state.props.get(k) : null),
        setProperty: (k, v) => {
          const str = String(v);
          if (Buffer.byteLength(str, 'utf8') > 9216) {
            throw new Error('Argument too large: value');
          }
          state.props.set(k, str);
        }
      })
    },
    ScriptApp: {
      getProjectTriggers: () => state.triggers.slice(),
      deleteTrigger: (t) => {
        const i = state.triggers.indexOf(t);
        if (i >= 0) state.triggers.splice(i, 1);
      },
      newTrigger: (fnName) => ({
        timeBased() { return this; },
        everyMinutes() { return this; },
        inTimezone() { return this; },
        atHour() { return this; },
        everyDays() { return this; },
        create() {
          state.triggers.push({ getHandlerFunction: () => fnName });
        }
      })
    },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => spreadsheet,
      openById: () => spreadsheet,
      create: () => spreadsheet,
      flush: () => { state.flushes++; },
      newDataValidation: () => ({
        requireValueInList() { return this; },
        setAllowInvalid() { return this; },
        build() { return {}; }
      }),
      newConditionalFormatRule: () => ({
        whenTextContains() { return this; },
        whenTextEqualTo() { return this; },
        setBackground() { return this; },
        setFontColor() { return this; },
        setBold() { return this; },
        setRanges() { return this; },
        build() { return { rule: true }; }
      }),
      getUi: () => {
        if (opts.throwOnUi) throw new Error('Cannot call SpreadsheetApp.getUi() from this context.');
        return {
          ButtonSet: { OK: 'OK' },
          alert() {},
          createMenu: () => ({
            addItem() { return this; },
            addSeparator() { return this; },
            addToUi() {}
          })
        };
      }
    },
    GmailApp: {
      getUserLabels: () => Array.from(state.labels.values()),
      getUserLabelByName: (name) => state.labels.get(name) || null,
      createLabel: (name) => {
        const lbl = makeLabelObj(name);
        state.labels.set(name, lbl);
        return lbl;
      },
      getMessagesForThreads: (batch) => {
        state.gmailMessageReads++;
        return batch.map((t) => t._msgs.slice());
      },
      search: (query, start = 0, max = 100) => {
        state.searchQueries.push(query);
        let matched = threads;
        if (String(query).includes('label:"UPI-Watch/Flag-Failed"')) {
          matched = threads.filter((t) => t._labels.has('UPI-Watch/Flag-Failed'));
        } else {
          const afterM = /after:(\d+)/.exec(query);
          const beforeM = /before:(\d+)/.exec(query);
          const afterSec = afterM ? Number(afterM[1]) : 0;
          const beforeSec = beforeM ? Number(beforeM[1]) : Infinity;
          matched = threads.filter((t) =>
            t._msgs.some((m) => {
              const sec = Math.floor(m.getDate().getTime() / 1000);
              return sec >= afterSec && sec <= beforeSec;
            })
          );
        }
        return matched.slice(start, start + max);
      },
      createDraft: (to, subject, body) => {
        const id = 'draft-' + (state.drafts.length + 1);
        const rec = { id, to, subject, body, updates: 0 };
        state.drafts.push(rec);
        return {
          getId: () => id,
          update: (newTo, newSubj, newBody) => {
            rec.to = newTo;
            rec.subject = newSubj;
            rec.body = newBody;
            rec.updates++;
          }
        };
      },
      getDraft: (id) => {
        const rec = state.drafts.find((d) => d.id === id);
        if (!rec) return null;
        return {
          getId: () => rec.id,
          update: (newTo, newSubj, newBody) => {
            rec.to = newTo;
            rec.subject = newSubj;
            rec.body = newBody;
            rec.updates++;
          }
        };
      },
      sendEmail: (to, subject, body, opts) => {
        state.sentEmails.push({ to, subject, body, opts });
      }
    },
    UrlFetchApp: {
      fetch: (url, fetchOpts) => {
        // Enforce RFC 7230 ASCII-only HTTP headers just like real Apps Script!
        const headers = (fetchOpts && fetchOpts.headers) || {};
        for (const [k, v] of Object.entries(headers)) {
          if (/[^\x00-\x7F]/.test(String(v))) {
            throw new Error('Non-ASCII character in HTTP header ' + k);
          }
        }
        state.urlFetchCalls.push({ url, opts: fetchOpts });
        return { getResponseCode: () => (opts.mockHttpStatus || 200) };
      }
    }
  };

  return { env, state, threads, wrapMsg };
}

test('dist/Code.gs: setup() first, multi-message thread captures new alerts, sheet order & 1000-row CF pass, DMARC reject & Unparsed tab work', () => {
  assert.ok(fs.existsSync(CODE_GS_PATH), 'dist/Code.gs must exist after build');
  const codeGs = fs.readFileSync(CODE_GS_PATH, 'utf8');

  // UX guard: setup() MUST be the very first top-level function
  const firstFn = codeGs.match(/^function\s+([A-Za-z0-9_]+)\s*\(/m);
  assert.equal(firstFn && firstFn[1], 'setup', 'setup() must be the first function in dist/Code.gs');

  // M15: Production Code.gs must NOT ship author demo fixtures
  assert.doesNotMatch(codeGs, /function\s+seedDemoData/, 'Production Code.gs should not contain seedDemoData');

  const todayIST = core.toISTDateString(new Date());
  const demoEmails = demoFixtures.getDemoEmails(core, todayIST);

  // Group multiple HDFC alerts into ONE single conversation thread (real Gmail behavior!)
  const groupedHdfc = demoEmails.filter((e) => e.subject === 'You have done a UPI txn. Check details!');
  const others = demoEmails.filter((e) => e.subject !== 'You have done a UPI txn. Check details!');

  const threadSpecs = [
    { threadId: 'thr-hdfc-grouped', messages: groupedHdfc, labels: ['UPI-Watch/Flag-Failed'] }, // B2: multi-msg Flag-Failed must NOT flag all!
    ...others.map((m, i) => ({ threadId: 'thr-other-' + i, messages: [m] })),
    {
      threadId: 'thr-formula-inj',
      messages: [
        {
          messageId: 'inj-1',
          from: 'alerts@hdfcbank.net',
          subject: 'Account update for your HDFC Bank A/c',
          date: todayIST + 'T16:00:00+05:30',
          body:
            'Rs.10.00 has been debited from account **4821 to VPA evil@ybl -100 EVIL CORP on ' +
            toDdMmYy(todayIST) +
            '. Your UPI transaction reference number is 636219999999.'
        }
      ]
    },
    {
      threadId: 'thr-dmarc-fail',
      messages: [
        {
          messageId: 'dmarc-spoof-1',
          from: 'alerts@hdfcbank.net',
          subject: 'Account update',
          date: todayIST + 'T16:10:00+05:30',
          headers: { 'Authentication-Results': 'mx.google.com; dmarc=fail (p=NONE)' },
          body: 'Rs.499.00 has been debited from account **4821 to VPA spoof@ybl on ' + toDdMmYy(todayIST) + '. Ref 636218888888.'
        }
      ]
    },
    {
      threadId: 'thr-unparsed',
      messages: [
        {
          messageId: 'unparsed-1',
          from: 'alerts@hdfcbank.bank.in',
          subject: 'New UPI Layout Alert',
          date: todayIST + 'T16:20:00+05:30',
          body: 'Dear customer, UPI mandate summary Rs. 199.00 Ref 636217777777 noticed.'
        }
      ]
    }
  ];

  const { env, state, threads, wrapMsg } = createRealisticAppsScriptEnv(threadSpecs, {
    initialTimeZone: 'Asia/Singapore',
    emptyActiveUser: true,
    throwOnUi: true
  });
  const ctx = vm.createContext(env);
  vm.runInContext(codeGs, ctx);

  // 1. Run setup() (even with throwOnUi: true -> falls back to confirmation email!)
  ctx.setup();

  assert.equal(state.triggers.length, 2, 'Should install sync + daily digest triggers');
  assert.equal(state.spreadsheetTimeZone, 'Asia/Kolkata', 'Should lock Sheet timezone to IST');
  assert.ok(state.flushes >= 1, 'Should flush Sheets before advancing cursors');

  // M11: Data tabs MUST be created BEFORE Dashboard!
  assert.ok(
    state.sheetCreationOrder.indexOf('Transactions') < state.sheetCreationOrder.indexOf('Dashboard'),
    'Transactions must exist before Dashboard formulas are written'
  );
  assert.ok(
    state.sheetCreationOrder.indexOf('RBI Claims') < state.sheetCreationOrder.indexOf('Dashboard'),
    'RBI Claims must exist before Dashboard formulas are written'
  );

  // B5: Conditional formatting must attach cleanly on a default 1,000-row sheet!
  const txnSheet = state.sheets.get('Transactions');
  const claimSheet = state.sheets.get('RBI Claims');
  const unparsedSheet = state.sheets.get('Unparsed');
  assert.ok(txnSheet.conditionalRules.length >= 4, 'Transactions conditional formatting must attach on 1000-row sheet');
  assert.ok(claimSheet.conditionalRules.length >= 4, 'RBI Claims conditional formatting must attach on 1000-row sheet');

  // B2: Multi-message grouped HDFC thread with Flag-Failed must NOT mark unrelated rows failed -> still exactly 2 actionable drafts!
  assert.equal(state.drafts.length, 2, 'Must create exactly 2 actionable RBI drafts (not mass-flagged from grouped thread)');
  assert.equal(txnSheet.getLastRow(), 12, 'Header + 11 parsed UPI rows (DMARC-fail skipped, Unparsed quarantined)');
  assert.equal(unparsedSheet.getLastRow(), 2, 'Unparsed verified bank alert must be quarantined in Unparsed tab');

  // M10: Formula injection stays protected even AFTER Sheets strips leading "'"!
  const injectedRow = txnSheet.grid.find((r) => String(r[10] || '').includes('636219999999'));
  assert.ok(injectedRow, 'Row for UTR 636219999999 must exist');
  assert.ok(String(injectedRow[7]).startsWith('\u200B-'), 'Counterparty must keep zero-width guard after Sheets strips quote');

  // M9: setup() fell back to sending confirmation email when getUi().alert() threw
  assert.equal(state.sentEmails.length, 1, 'setup() must email confirmation when UI alert is unavailable');

  // B1 REGRESSION TEST: Append a brand-new HDFC alert to the ALREADY-SYNCED grouped HDFC thread!
  const hdfcThread = threads.find((t) => t.getId() === 'thr-hdfc-grouped');
  hdfcThread._msgs.push(
    wrapMsg(
      {
        messageId: 'new-in-grouped-thread-1',
        from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>',
        subject: 'You have done a UPI txn. Check details!',
        date: new Date().toISOString(),
        body:
          'Rs.99.00 has been debited from account **4821 to VPA coffee@ybl FILTER COFFEE on ' +
          toDdMmYy(todayIST) +
          '. Your UPI transaction reference number is 636219990001.'
      },
      'new-in-grouped-thread-1'
    )
  );

  // Run incremental sync -> MUST capture the new message inside the existing grouped thread!
  const syncRes = ctx.syncUpiAlerts();
  assert.equal(syncRes.newCount, 1, 'Timestamp cursor MUST capture new email inside already-synced grouped Gmail thread');
  assert.equal(txnSheet.getLastRow(), 13, 'Transactions sheet must now include the new grouped-thread debit');

  // B7 & M7: Daily digest works even when Session.getActiveUser().getEmail() is empty!
  ctx.sendDailyDigest();
  assert.equal(state.sentEmails.length, 2, 'Daily digest must succeed via getEffectiveUser() when getActiveUser() is empty');
  assert.match(state.sentEmails[1].opts.htmlBody, /RBI\/DPSS\/2026-27\/484/);

  // B15: ntfy.sh push sends UTF-8 JSON (with ₹ safely in JSON body, NOT HTTP header!)
  ctx.CONFIG.NTFY_TOPIC = 'upi-watch-test-random-9f8a2c';
  const pushOk = ctx.sendTestPush();
  assert.equal(pushOk, true);
  assert.equal(state.urlFetchCalls.length, 1);
  const sentPayload = JSON.parse(state.urlFetchCalls[0].opts.payload);
  assert.equal(sentPayload.topic, 'upi-watch-test-random-9f8a2c');
  assert.match(sentPayload.title, /₹500/);
});

test('web/app.js: $-pattern safe config injection, zero-UrlFetchApp default strip, strict gate author check, & zero inline styles', () => {
  const bundleCode = fs.readFileSync(path.resolve(__dirname, '..', 'web', 'upi-watch-bundle.js'), 'utf8');
  const appCode = fs.readFileSync(path.resolve(__dirname, '..', 'web', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.resolve(__dirname, '..', 'web', 'index.html'), 'utf8');

  // Strict CSP regression guard
  assert.doesNotMatch(html, /\sstyle\s*=/i, 'web/index.html must not contain inline style attributes');

  // Load bundle + app helpers in a lightweight browser shim to test real functions directly
  const noopEl = () => ({
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {},
    setAttribute() {},
    removeAttribute() {},
    focus() {},
    dataset: {},
    value: '',
    checked: false,
    textContent: '',
    innerHTML: '',
    style: {}
  });
  const domMap = new Map();
  const mockWin = {
    location: { search: '?unlock=demo', hash: '', origin: 'https://flick-23.github.io', pathname: '/upi-watch/' },
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0)', platform: 'Win32' },
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: {
      body: noopEl(),
      getElementById: (id) => {
        if (!domMap.has(id)) domMap.set(id, noopEl());
        return domMap.get(id);
      },
      querySelectorAll: () => []
    },
    URL,
    URLSearchParams,
    Uint8Array,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Map,
    Set,
    isFinite,
    isNaN,
    parseFloat,
    encodeURIComponent
  };
  mockWin.window = mockWin;
  const ctx = vm.createContext(mockWin);
  vm.runInContext(bundleCode, ctx);
  vm.runInContext(appCode, ctx);

  const helpers = mockWin.UpiWatchAppHelpers;
  assert.ok(helpers, 'UpiWatchAppHelpers must be exported');

  // 1. Tweet-Link URL parser + author enforcement (B18)
  assert.deepEqual(
    Object.assign({}, helpers.parseTweetUrl('https://x.com/flick__23/status/2137538573377360314?M5=1SdnLqoXgjWPimjm7DY&s=20')),
    {
      author: 'flick__23',
      statusId: '2137538573377360314',
      canonicalUrl: 'https://x.com/flick__23/status/2137538573377360314'
    }
  );
  assert.equal(helpers.isAllowedGateAuthor('flick__23'), true);
  assert.equal(helpers.isAllowedGateAuthor('randomuser'), false);
  assert.equal(helpers.parseTweetUrl('https://google.com/flick__23/status/2137538573377360314'), null);

  // 2. B13: Special `$`-patterns in user inputs MUST NOT inject JS or mangle secrets!
  const tricky = helpers.applyConfigToTemplate(mockWin.UPI_WATCH_CODE_GS_TEMPLATE, {
    banks: ['HDFC', 'ICICI'],
    threshold: 500,
    lookback: 90,
    digestHour: 21,
    poll: 5,
    ntfy: "topic$$with$'special$&chars",
    ntfyToken: 'tok$$`123',
    tgToken: '',
    tgChat: '',
    pushSubOnly: true,
    autoDrafts: true,
    name: "Venki $' $$ Test",
    phone: '+91-9800000000'
  });
  // Must parse cleanly as valid JS!
  new Function(tricky.code);
  assert.ok(tricky.code.includes(JSON.stringify("topic$$with$'special$&chars")), 'ntfy topic must preserve exact $ chars');
  assert.ok(tricky.code.includes(JSON.stringify("Venki $' $$ Test")), 'name must preserve exact $ chars');
  assert.match(tricky.code, /UrlFetchApp\.fetch/, 'Push enabled should keep UrlFetchApp.fetch');

  // 3. M3: Default zero-push config MUST strip UrlFetchApp.fetch completely!
  const zeroPush = helpers.applyConfigToTemplate(mockWin.UPI_WATCH_CODE_GS_TEMPLATE, {
    banks: ['HDFC'],
    threshold: 500,
    lookback: 90,
    digestHour: 21,
    poll: 5,
    ntfy: '',
    ntfyToken: '',
    tgToken: '',
    tgChat: '',
    pushSubOnly: true,
    autoDrafts: true,
    name: '',
    phone: ''
  });
  new Function(zeroPush.code);
  assert.doesNotMatch(zeroPush.code, /UrlFetchApp\.fetch/, 'Default no-push Code.gs must contain 0 UrlFetchApp.fetch calls');
});
