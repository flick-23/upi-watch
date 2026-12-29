import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import core from '../src/core.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CODE_GS_PATH = path.resolve(__dirname, '..', 'dist', 'Code.gs');

function createMockAppsScriptEnv(gmailSeedEmails) {
  const state = {
    props: new Map(),
    labels: new Map(),
    drafts: [],
    sentEmails: [],
    triggers: [],
    urlFetchCalls: [],
    sheets: new Map(),
    logs: [],
    gmailMessageReads: 0,
    searchQueries: []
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
          for (let j = 0; j < matrix[i].length; j++) {
            const colIdx = c - 1 + j;
            sheetObj.grid[rowIdx][colIdx] = matrix[i][j];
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
      clearContent() {
        for (let i = 0; i < numRows; i++) {
          const gridRow = sheetObj.grid[r - 1 + i];
          if (!gridRow) continue;
          for (let j = 0; j < numCols; j++) {
            gridRow[c - 1 + j] = '';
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
      grid: [],
      conditionalRules: [],
      getName() { return this.name; },
      setName(newName) {
        state.sheets.delete(this.name);
        this.name = newName;
        state.sheets.set(newName, this);
        return this;
      },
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
          const m = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(r);
          const colNum = (letters) => letters.split('').reduce((acc, ch) => acc * 26 + (ch.charCodeAt(0) - 64), 0);
          const r1 = Number(m[2]);
          const c1 = colNum(m[1]);
          const r2 = m[4] ? Number(m[4]) : r1;
          const c2 = m[3] ? colNum(m[3]) : c1;
          return makeRange(this, r1, c1, r2 - r1 + 1, c2 - c1 + 1);
        }
        return makeRange(this, r, c, nr || 1, nc || 1);
      },
      deleteRow(rowNum) {
        this.grid.splice(rowNum - 1, 1);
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
    return sheetObj;
  }

  makeSheet('Sheet1');
  const spreadsheet = {
    id: 'mock-ss-1',
    getId() { return this.id; },
    getUrl() { return 'https://docs.google.com/spreadsheets/d/mock-ss-1/edit'; },
    getSheets() { return Array.from(state.sheets.values()); },
    getSheetByName(n) { return state.sheets.get(n) || null; },
    insertSheet(n) { return makeSheet(n); }
  };

  const threads = gmailSeedEmails.map((em, idx) => {
    const labelSet = new Set();
    const threadId = 'thr-' + idx;
    const msgId = 'real-msg-' + idx;
    const msg = {
      getId: () => msgId,
      getFrom: () => em.from,
      getSubject: () => em.subject,
      getPlainBody: () => em.body,
      getBody: () => em.body,
      getDate: () => new Date(em.date)
    };
    return {
      getId: () => threadId,
      getMessages: () => {
        state.gmailMessageReads++;
        return [msg];
      },
      getLabels: () => Array.from(labelSet).map((name) => ({ getName: () => name })),
      addLabel: (lbl) => labelSet.add(lbl.getName())
    };
  });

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
    Session: { getActiveUser: () => ({ getEmail: () => 'venki@example.com' }) },
    LockService: {
      getUserLock: () => ({ tryLock: () => true, releaseLock: () => {} })
    },
    PropertiesService: {
      getUserProperties: () => ({
        getProperty: (k) => (state.props.has(k) ? state.props.get(k) : null),
        setProperty: (k, v) => {
          const str = String(v);
          if (Buffer.byteLength(str, 'utf8') > 9000) {
            throw new Error('Exceeded Google Apps Script 9 KB property size limit');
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
      getUi: () => ({
        ButtonSet: { OK: 'OK' },
        alert() {},
        createMenu: () => ({
          addItem() { return this; },
          addSeparator() { return this; },
          addToUi() {}
        })
      })
    },
    GmailApp: {
      getUserLabelByName: (name) => state.labels.get(name) || null,
      createLabel: (name) => {
        const lbl = { getName: () => name };
        state.labels.set(name, lbl);
        return lbl;
      },
      search: (query, start = 0, max = 100) => {
        state.searchQueries.push(query);
        let matched = threads;
        if (String(query).includes('label:"UPI-Watch/Flag-Failed"')) {
          matched = threads.filter(
            (t) =>
              t.getLabels().some((l) => l.getName() === 'UPI-Watch/Flag-Failed') &&
              !t.getLabels().some((l) => l.getName() === 'UPI-Watch/Flag-Ack')
          );
        } else if (String(query).includes('-label:"UPI-Watch/Synced"')) {
          matched = threads.filter((t) => !t.getLabels().some((l) => l.getName() === 'UPI-Watch/Synced'));
        }
        return matched.slice(start, start + max);
      },
      createDraft: (to, subject, body) => {
        state.drafts.push({ to, subject, body });
      },
      sendEmail: (to, subject, body, opts) => {
        state.sentEmails.push({ to, subject, body, opts });
      }
    },
    UrlFetchApp: {
      fetch: (url, opts) => {
        state.urlFetchCalls.push({ url, opts });
      }
    }
  };

  return { env, state };
}

test('dist/Code.gs runs quota-safely in Apps Script VM, neutralizes formula injection, is idempotent, and makes 0 HTTP calls by default', () => {
  assert.ok(fs.existsSync(CODE_GS_PATH), 'dist/Code.gs must exist after build');
  const codeGs = fs.readFileSync(CODE_GS_PATH, 'utf8');

  // UX guard: `setup` MUST be the very first top-level function so Apps Script defaults the Run dropdown to `setup`!
  const firstFn = codeGs.match(/^function\s+([A-Za-z0-9_]+)\s*\(/m);
  assert.equal(firstFn && firstFn[1], 'setup', 'setup() must be the first function in dist/Code.gs');

  const todayIST = core.toISTDateString(new Date());
  const seedEmails = core.getDemoEmails(todayIST).concat([
    {
      messageId: 'inj-1',
      from: 'alerts@hdfcbank.net',
      subject: 'You have done a UPI txn. Check details!',
      date: todayIST + 'T16:00:00+05:30',
      body: 'Rs.10.00 has been debited from account **4821 to VPA evil@ybl -100 EVIL CORP on ' +
        todayIST.split('-').reverse().join('-').slice(0, 8) +
        '. Your UPI transaction reference number is 636219999999.'
    }
  ]);

  const { env, state } = createMockAppsScriptEnv(seedEmails);
  const ctx = vm.createContext(env);
  vm.runInContext(codeGs, ctx);

  // 1. Run setup() once
  ctx.setup();

  assert.equal(state.triggers.length, 2, 'Should install 5-min sync + daily digest triggers');
  assert.ok(state.labels.has('UPI-Watch/Synced'), 'Should create quota-safe Synced label');
  assert.ok(state.labels.has('UPI-Watch/Sub-500'), 'Should create Sub-500 label');
  assert.ok(state.labels.has('UPI-Watch/Flag-Failed'), 'Should create Flag-Failed label');

  const txnSheet = state.sheets.get('Transactions');
  const claimSheet = state.sheets.get('RBI Claims');
  assert.equal(txnSheet.getLastRow(), 12, 'Header + 11 parsed UPI transactions');
  assert.equal(claimSheet.getLastRow(), 4, 'Header + 3 tracked reversals/failures');
  assert.ok(txnSheet.conditionalRules.length >= 4, 'Should attach conditional formatting rules');

  // Verify formula injection was neutralized on the malicious leading-minus merchant name
  const injectedRow = txnSheet.grid.find((r) => String(r[10] || '').includes('636219999999'));
  assert.ok(injectedRow, 'Should have stored row for UTR 636219999999');
  assert.ok(String(injectedRow[7]).startsWith("'-"), 'Formula-like counterparty must be escaped with leading quote');

  // Exact 2 actionable RBI drafts created
  assert.equal(state.drafts.length, 2, 'Should create 2 ready-to-review Gmail Drafts');
  assert.equal(state.urlFetchCalls.length, 0, 'Must make ZERO UrlFetchApp calls when push is unconfigured');

  // 2. QUOTA-SAFETY CHECK: second sync must make ZERO Gmail getMessages() reads because all threads are labeled UPI-Watch/Synced!
  const readsAfterSetup = state.gmailMessageReads;
  ctx.syncUpiAlerts();
  assert.equal(state.gmailMessageReads, readsAfterSetup, 'Incremental sync must read 0 already-synced threads!');
  assert.equal(txnSheet.getLastRow(), 12, 'Re-sync must not duplicate Transaction rows');
  assert.equal(state.drafts.length, 2, 'Re-sync must not duplicate Gmail Drafts');

  // 3. Diagnostics & Daily Digest
  const diag = ctx.runDiagnostics();
  assert.match(diag, /Active Triggers: syncUpiAlerts, sendDailyDigest/);
  assert.match(diag, /-label:"UPI-Watch\/Synced"/);

  ctx.sendDailyDigest();
  assert.equal(state.sentEmails.length, 1);
  assert.match(state.sentEmails[0].opts.htmlBody, /RBI\/DPSS\/2026-27\/484/);
});

test('web/app.js syntax is valid and Tweet-Link gate validates X/Twitter URLs strictly', () => {
  const appPath = path.resolve(__dirname, '..', 'web', 'app.js');
  const appCode = fs.readFileSync(appPath, 'utf8');
  // Syntax check
  new Function(appCode);

  // Extract and test parseTweetUrl logic cleanly
  const match = appCode.match(/function parseTweetUrl\(raw\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(match, 'parseTweetUrl helper must exist in web/app.js');
  const parseTweetUrl = new Function('return (' + match[0] + ')')();

  assert.deepEqual(
    parseTweetUrl('https://x.com/flick__23/status/2137538573377360314?M5=1SdnLqoXgjWPimjm7DY&s=20'),
    {
      author: 'flick__23',
      statusId: '2137538573377360314',
      canonicalUrl: 'https://x.com/flick__23/status/2137538573377360314'
    }
  );
  assert.deepEqual(
    parseTweetUrl('twitter.com/someuser/status/1890123456789012345'),
    {
      author: 'someuser',
      statusId: '1890123456789012345',
      canonicalUrl: 'https://x.com/someuser/status/1890123456789012345'
    }
  );
  assert.equal(parseTweetUrl('https://google.com/flick__23/status/2137538573377360314'), null);
  assert.equal(parseTweetUrl('https://x.com/flick__23/status/12345'), null);
  assert.equal(parseTweetUrl('not a link'), null);

  // Strict CSP regression guard: web/index.html must contain zero inline style= or script bodies
  const htmlPath = path.resolve(__dirname, '..', 'web', 'index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  assert.doesNotMatch(html, /\sstyle\s*=/i, 'web/index.html must not contain inline style attributes under strict CSP');
});
