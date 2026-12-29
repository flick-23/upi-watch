(function () {
  'use strict';

  const Core = window.UpiWatchCore;
  const TODAY_IST = Core.toISTDateString(new Date());

  /* ------------------------------------------------------------------
   * TWEET-LINK ATTRIBUTION GATE
   * Set `enabled: false` to disable, or `allowedAuthors: ['flick__23']`
   * to restrict strictly to your own handle's tweets.
   * ----------------------------------------------------------------*/
  const GATE_CONFIG = {
    enabled: true,
    storageKey: 'upi_watch_unlocked_tweet_v1',
    allowedAuthors: [], // empty = any valid x.com/<user>/status/<id> link (including quote-tweets/reposts)
    originalPostUrl: 'https://x.com/flick__23/status/2137538573377360314'
  };

  function parseTweetUrl(raw) {
    const cleaned = String(raw || '').trim();
    if (!cleaned) return null;
    const candidate = /^https?:\/\//i.test(cleaned) ? cleaned : 'https://' + cleaned;
    try {
      const u = new URL(candidate);
      const host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/^mobile\./, '');
      if (host !== 'x.com' && host !== 'twitter.com') return null;
      const m = /^\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d{15,22})(?:\/|$)/i.exec(u.pathname);
      if (!m) return null;
      return {
        author: m[1],
        statusId: m[2],
        canonicalUrl: 'https://x.com/' + m[1] + '/status/' + m[2]
      };
    } catch (e) {
      return null;
    }
  }

  function initTweetGate() {
    const overlay = document.getElementById('tweetGate');
    const input = document.getElementById('gateUrlInput');
    const errorEl = document.getElementById('gateError');
    const unlockBtn = document.getElementById('gateUnlockBtn');
    const sourceBadge = document.getElementById('gateSourceBadge');

    if (!overlay || !GATE_CONFIG.enabled) {
      document.body.classList.remove('gate-locked');
      if (overlay) overlay.classList.add('hidden');
      return;
    }

    function unlock(meta, silent) {
      document.body.classList.remove('gate-locked');
      overlay.classList.add('hidden');
      try {
        localStorage.setItem(GATE_CONFIG.storageKey, JSON.stringify(meta));
      } catch (e) {}
      if (sourceBadge && meta && meta.author) {
        sourceBadge.textContent = 'Unlocked via @' + meta.author;
        sourceBadge.classList.remove('hidden');
      }
      if (!silent) {
        showToast('Unlocked! Welcome to UPI Watch');
      }
    }

    function lock() {
      try {
        localStorage.removeItem(GATE_CONFIG.storageKey);
      } catch (e) {}
      if (sourceBadge) sourceBadge.classList.add('hidden');
      errorEl.classList.add('hidden');
      input.value = '';
      document.body.classList.add('gate-locked');
      overlay.classList.remove('hidden');
      input.focus();
    }

    if (sourceBadge) {
      sourceBadge.addEventListener('click', lock);
    }

    // Check URL parameter (?tweet=... or ?unlock=demo) or saved localStorage unlock
    const params = new URLSearchParams(window.location.search);
    const paramTweet = params.get('tweet');
    if (paramTweet) {
      const parsedParam = parseTweetUrl(paramTweet);
      if (parsedParam) {
        unlock(parsedParam, true);
        return;
      }
    }
    if (params.get('unlock') === 'demo') {
      unlock({ author: 'flick__23', statusId: 'demo', canonicalUrl: GATE_CONFIG.originalPostUrl }, true);
      return;
    }

    try {
      const saved = localStorage.getItem(GATE_CONFIG.storageKey);
      if (saved) {
        const parsedSaved = JSON.parse(saved);
        if (parsedSaved && parsedSaved.statusId) {
          unlock(parsedSaved, true);
          return;
        }
      }
    } catch (e) {}

    function attemptUnlock() {
      const parsed = parseTweetUrl(input.value);
      if (!parsed) {
        errorEl.textContent =
          'Please paste a valid X / Twitter post link (example: https://x.com/flick__23/status/2137538573377360314).';
        errorEl.classList.remove('hidden');
        input.focus();
        return;
      }
      if (
        GATE_CONFIG.allowedAuthors.length &&
        !GATE_CONFIG.allowedAuthors.some(function (a) {
          return a.toLowerCase() === parsed.author.toLowerCase();
        })
      ) {
        errorEl.textContent = 'Please paste a post link from @' + GATE_CONFIG.allowedAuthors[0] + '.';
        errorEl.classList.remove('hidden');
        return;
      }
      errorEl.classList.add('hidden');
      unlock(parsed, false);
    }

    unlockBtn.addEventListener('click', attemptUnlock);
    input.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        attemptUnlock();
      }
    });
    input.addEventListener('input', function () {
      if (!errorEl.classList.contains('hidden')) {
        errorEl.classList.add('hidden');
      }
    });
  }

  initTweetGate();

  const EMAIL_PRESETS = {
    hdfcClassic: {
      from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>',
      body:
        'Dear Customer,\n\nRs.149.00 has been debited from account **4821 to VPA swiggy@axisbank SWIGGY LIMITED on 02-01-27. Your UPI transaction reference number is 700210098765.'
    },
    hdfcBankIn: {
      from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.bank.in>',
      body:
        'Dear Customer,\n\nRs. 320.00 is debited from your account ending 4821 towards VPA zepto.rzp@icici ZEPTO MARKETPLACE PVT LTD on 02-01-27. Ref No: 700210098766.'
    },
    icici3Digit: {
      from: 'ICICI Bank Alerts <alerts@icici.bank.in>',
      body:
        'Dear Customer, Account XX912 has been debited for Rs 240.00 on 08-Jan-27. Info: UPI/P2M/700810011223/BLINKIT. Beneficiary VPA blinkit@okicici.'
    },
    sbiTransfer: {
      from: 'State Bank of India <cbssbi.cas@alerts.sbi.co.in>',
      body:
        'Dear SBI User, Your A/c X1690 - debited by Rs. 85.0 on 05Jan27 transfer to CHAI POINT BLR Ref No 700586029918. If not done by u, call 1800111109.'
    },
    axisInfo: {
      from: 'Axis Bank Alerts <alerts@axis.bank.in>',
      body:
        'INR 410.00 was debited from your A/c no. XX7788\nAmount Debited: INR 410.00\nDate & Time: 05-01-27, 14:22:10 IST\nTransaction Info: UPI/P2A/700510000888/ARJUN NAIR'
    },
    spoofTest: {
      from: '"alerts@hdfcbank.net" <scammer@hdfc-fake.com>',
      body:
        'Rs.499.00 has been debited from account **4821 to VPA scammer@upi on 02-01-27. Ref 700210099999.'
    }
  };

  function esc(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(window.__toastTimer);
    window.__toastTimer = setTimeout(function () {
      el.classList.remove('show');
    }, 2600);
  }

  // Live countdown pill to HDFC Jan 1, 2027 cutoff
  (function renderCountdown() {
    const daysLeft = Core.calendarDaysBetweenIST(TODAY_IST, '2027-01-01');
    const pill = document.getElementById('hdfcCountdownPill');
    if (daysLeft > 0) {
      pill.innerHTML =
        '<span class="dot"></span> HDFC &le;₹500 SMS stops in ' +
        daysLeft +
        (daysLeft === 1 ? ' day' : ' days') +
        ' (Jan 1)';
    } else if (daysLeft === 0) {
      pill.innerHTML = '<span class="dot"></span> HDFC &le;₹500 SMS stops TODAY (Jan 1)';
    } else {
      pill.innerHTML = '<span class="dot"></span> HDFC &le;₹500 SMS stopped (Jan 1, 2027)';
    }
  })();

  // Tabs
  function switchTab(name) {
    document.querySelectorAll('.tab-btn').forEach(function (b) {
      const isActive = b.dataset.tab === name;
      b.classList.toggle('active', isActive);
      b.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });
    document.querySelectorAll('.panel').forEach(function (p) {
      p.classList.toggle('active', p.id === 'tab-' + name);
    });
  }

  document.querySelectorAll('.tab-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      switchTab(btn.dataset.tab);
    });
  });

  document.getElementById('jumpInstallBtn').addEventListener('click', function () {
    switchTab('install');
  });

  /* ------------------------------------------------------------------
   * TAB 1: LIVE SIMULATOR, FILTERS, INSPECTOR & CSV EXPORT
   * ----------------------------------------------------------------*/
  let simTxns = [];
  let activeFilter = 'all';
  let activeBankFilter = 'ALL';
  let searchTerm = '';
  let selectedMsgId = null;

  function loadDemoInbox() {
    const demoEmails = Core.getDemoEmails(TODAY_IST);
    simTxns = demoEmails
      .map(function (e) {
        return Core.parseUpiEmail(e, { subSmsThreshold: 500, allowUnverifiedSender: false });
      })
      .filter(Boolean);
    selectedMsgId = null;
    renderSimulator();
  }

  function getFilteredTransactions(txns) {
    const q = searchTerm.trim().toLowerCase();
    return txns.filter(function (t) {
      if (activeBankFilter !== 'ALL' && t.bankId !== activeBankFilter) return false;
      if (activeFilter === 'sub500' && !(t.type === 'DEBIT' && t.isSub500)) return false;
      if (
        activeFilter === 'claims' &&
        t.rbiStatus !== 'CLAIM_DUE_LATE_REVERSAL' &&
        t.rbiStatus !== 'OVERDUE_UNREVERSED' &&
        t.rbiStatus !== 'WITHIN_TAT_WATCHING'
      ) {
        return false;
      }
      if (activeFilter === 'retries' && !t.possibleRetry) return false;
      if (q) {
        const hay = (t.counterparty + ' ' + t.vpa + ' ' + t.utr + ' ' + t.bankId + ' ' + t.txnDateIST).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
  }

  function renderInspector(txn) {
    const box = document.getElementById('txnInspector');
    if (!txn) {
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    document.getElementById('inspectorTitle').textContent =
      txn.bankName + ' · ' + txn.type + ' ' + Core.formatINR(txn.amount) + ' (' + txn.counterparty + ')';
    document.getElementById('inspectorGrid').innerHTML = [
      '<div class="inspector-kv"><span>Sender Verified</span><strong>' + (txn.senderVerified ? 'YES (' + esc(txn.senderEmail) + ')' : 'Manual / Unverified') + '</strong></div>',
      '<div class="inspector-kv"><span>UTR / RRN</span><strong>' + esc(txn.utr || 'None') + '</strong></div>',
      '<div class="inspector-kv"><span>Category / RBI TAT</span><strong>' + esc(txn.category) + ' (' + (txn.category === 'P2M' ? 'T+5 days' : 'T+1 day') + ')</strong></div>',
      '<div class="inspector-kv"><span>Account / Timestamp</span><strong>XX' + esc(txn.accountLast4 || '----') + ' · ' + esc(txn.timestampIST) + '</strong></div>'
    ].join('');
  }

  function renderSimulator() {
    const analysis = Core.analyzeTransactions(simTxns, { asOfDateIST: TODAY_IST });
    const s = analysis.summary;

    document.getElementById('simKpis').innerHTML = [
      '<div class="kpi"><div class="kpi-label">Sub-₹500 Spend (No SMS!)</div><div class="kpi-value">' +
        esc(Core.formatINR(s.sub500DebitsAmount)) +
        '</div><div class="kpi-note">' + s.sub500DebitsCount + ' debits &le; ₹500 caught via email</div></div>',
      '<div class="kpi"><div class="kpi-label">Today’s Sub-₹500 Spend</div><div class="kpi-value">' +
        esc(Core.formatINR(s.todaySub500Amount)) +
        '</div><div class="kpi-note">' + s.todaySub500Count + ' payments on ' + esc(TODAY_IST) + '</div></div>',
      '<div class="kpi"><div class="kpi-label">Possible Failed Retries</div><div class="kpi-value">' +
        s.retrySuspectCount +
        '</div><div class="kpi-note">Same ₹ + same VPA within 5 min</div></div>',
      '<div class="kpi kpi-alert"><div class="kpi-label">RBI ₹100/Day Owed</div><div class="kpi-value">' +
        esc(Core.formatINR(s.totalCompensationOwed)) +
        '</div><div class="kpi-note">' + s.actionableClaimsCount + ' claims ready for Gmail Drafts</div></div>'
    ].join('');

    const sorted = getFilteredTransactions(
      analysis.transactions.slice().sort(function (a, b) {
        return (b.timestampMs || 0) - (a.timestampMs || 0);
      })
    );

    if (!sorted.length) {
      document.getElementById('simTxnBody').innerHTML =
        '<tr><td colspan="9" class="empty-cell">No transactions match your current filter.</td></tr>';
    } else {
      document.getElementById('simTxnBody').innerHTML = sorted
        .map(function (t) {
          const typeTag =
            t.type === 'REVERSAL'
              ? '<span class="tag tag-rev">REVERSAL</span>'
              : t.type === 'FAILED'
                ? '<span class="tag tag-fail">FAILED</span>'
                : t.type === 'CREDIT'
                  ? '<span class="tag tag-credit">CREDIT</span>'
                  : '<span class="tag tag-debit">' + esc(t.type) + '</span>';

          const subTag = t.isSub500 && t.type === 'DEBIT' ? ' <span class="tag tag-sub">&le;₹500</span>' : '';

          let signal = '<span class="muted-cell">Logged</span>';
          if (t.rbiStatus === 'CLAIM_DUE_LATE_REVERSAL') {
            signal = '<span class="tag tag-claim">RBI CLAIM DUE</span>';
          } else if (t.rbiStatus === 'OVERDUE_UNREVERSED') {
            signal = '<span class="tag tag-claim">OVERDUE · ₹100/d</span>';
          } else if (t.rbiStatus === 'WITHIN_TAT_WATCHING') {
            signal = '<span class="tag tag-warn">WATCHING TAT</span>';
          } else if (t.rbiStatus === 'REVERSED_ON_TIME') {
            signal = '<span class="tag tag-ok">Reversed on time</span>';
          } else if (t.inferredReversal) {
            signal = '<span class="tag tag-rev">UTR-matched reversal</span>';
          } else if (t.possibleRetry) {
            signal = '<span class="tag tag-warn">Possible failed retry</span>';
          }

          const canFlag = t.type === 'DEBIT';
          const checked = t.userFlaggedFailed ? 'checked' : '';
          const flagCell = canFlag
            ? '<input type="checkbox" class="flag-cb" data-msgid="' + esc(t.messageId) + '" ' + checked + ' aria-label="Mark failed" />'
            : '<span class="muted-cell">—</span>';

          const rowCls = 'clickable-row' + (selectedMsgId === t.messageId ? ' selected-row' : '');

          return (
            '<tr class="' + rowCls + '" data-msgid="' + esc(t.messageId) + '">' +
            '<td class="mono">' + esc(t.txnDateIST) + '</td>' +
            '<td><strong>' + esc(t.bankId) + '</strong></td>' +
            '<td>' + typeTag + subTag + '</td>' +
            '<td class="num">' + esc(Core.formatINR(t.amount)) + '</td>' +
            '<td><div><strong>' + esc(t.counterparty) + '</strong></div><div class="mono sub-vpa">' + esc(t.vpa) + '</div></td>' +
            '<td class="mono">' + esc(t.category) + '</td>' +
            '<td class="mono">' + esc(t.utr || '—') + '</td>' +
            '<td>' + signal + '</td>' +
            '<td class="center-cell">' + flagCell + '</td>' +
            '</tr>'
          );
        })
        .join('');
    }

    document.querySelectorAll('#simTxnBody tr.clickable-row').forEach(function (tr) {
      tr.addEventListener('click', function (ev) {
        if (ev.target && ev.target.classList.contains('flag-cb')) return;
        selectedMsgId = tr.dataset.msgid;
        const found = analysis.transactions.find(function (x) {
          return x.messageId === selectedMsgId;
        });
        renderInspector(found || null);
        document.querySelectorAll('#simTxnBody tr.clickable-row').forEach(function (rowEl) {
          rowEl.classList.toggle('selected-row', rowEl.dataset.msgid === selectedMsgId);
        });
      });
    });

    document.querySelectorAll('.flag-cb').forEach(function (cb) {
      cb.addEventListener('change', function (ev) {
        const id = ev.target.dataset.msgid;
        const target = simTxns.find(function (x) {
          return x.messageId === id;
        });
        if (target) {
          target.userFlaggedFailed = ev.target.checked;
          renderSimulator();
          showToast(ev.target.checked ? 'Flagged as failed — RBI SLA tracker updated' : 'Cleared failed flag');
        }
      });
    });

    // Claims table
    if (!analysis.claims.length) {
      document.getElementById('simClaimsBody').innerHTML =
        '<tr><td colspan="10" class="empty-cell">No failed or reversed transactions yet.</td></tr>';
    } else {
      document.getElementById('simClaimsBody').innerHTML = analysis.claims
        .map(function (c, idx) {
          const isActionable = c.status === 'CLAIM_DUE_LATE_REVERSAL' || c.status === 'OVERDUE_UNREVERSED';
          const actionBtn = isActionable
            ? '<button class="btn btn-crimson btn-sm open-claim-btn" data-cidx="' + idx + '">Open Draft &rarr;</button>'
            : '<span class="tag tag-ok">' + (c.status === 'REVERSED_ON_TIME' ? 'Within TAT' : 'Watching') + '</span>';

          return (
            '<tr>' +
            '<td class="mono">' + esc(c.txnDateIST) + '</td>' +
            '<td><strong>' + esc(c.bankId) + '</strong></td>' +
            '<td class="num">' + esc(Core.formatINR(c.amount)) + '</td>' +
            '<td class="mono">' + esc(c.utr || '—') + '</td>' +
            '<td class="mono">' + esc(c.category + ' (' + c.tatLabel + ')') + '</td>' +
            '<td class="mono">' + esc(c.deadlineIST) + '</td>' +
            '<td class="mono">' + esc(c.reversalDateIST || 'PENDING') + '</td>' +
            '<td class="mono">' + c.delayDays + 'd</td>' +
            '<td class="num ' + (c.compensationDue > 0 ? 'penalty-due' : 'penalty-zero') + '">' + esc(Core.formatINR(c.compensationDue)) + '</td>' +
            '<td>' + actionBtn + '</td>' +
            '</tr>'
          );
        })
        .join('');

      document.querySelectorAll('.open-claim-btn').forEach(function (btn) {
        btn.addEventListener('click', function () {
          const claim = analysis.claims[Number(btn.dataset.cidx)];
          if (!claim) return;
          document.getElementById('calcBank').value = claim.bankId || 'HDFC';
          document.getElementById('calcCategory').value = claim.category || 'P2P';
          document.getElementById('calcTxnDate').value = claim.txnDateIST;
          document.getElementById('calcRevDate').value = claim.reversalDateIST || '';
          document.getElementById('calcAmount').value = claim.amount;
          document.getElementById('calcUtr').value = claim.utr || '';
          document.getElementById('calcAcc').value = claim.accountLast4 || '';
          document.getElementById('calcVpa').value = claim.vpa || claim.counterparty || '';
          renderCalculator();
          switchTab('calculator');
        });
      });
    }

    if (selectedMsgId) {
      const found = analysis.transactions.find(function (x) {
        return x.messageId === selectedMsgId;
      });
      renderInspector(found || null);
    } else {
      renderInspector(null);
    }
  }

  document.getElementById('closeInspectorBtn').addEventListener('click', function () {
    selectedMsgId = null;
    renderInspector(null);
  });

  document.querySelectorAll('.fpill').forEach(function (pill) {
    pill.addEventListener('click', function () {
      activeFilter = pill.dataset.filter;
      document.querySelectorAll('.fpill').forEach(function (p) {
        p.classList.toggle('active', p === pill);
      });
      renderSimulator();
    });
  });

  document.getElementById('bankFilterSelect').addEventListener('change', function (e) {
    activeBankFilter = e.target.value;
    renderSimulator();
  });

  document.getElementById('ledgerSearchInput').addEventListener('input', function (e) {
    searchTerm = e.target.value;
    renderSimulator();
  });

  document.getElementById('resetSimBtn').addEventListener('click', function () {
    activeFilter = 'all';
    activeBankFilter = 'ALL';
    searchTerm = '';
    document.getElementById('bankFilterSelect').value = 'ALL';
    document.getElementById('ledgerSearchInput').value = '';
    document.querySelectorAll('.fpill').forEach(function (p) {
      p.classList.toggle('active', p.dataset.filter === 'all');
    });
    loadDemoInbox();
    showToast('Demo inbox reset');
  });

  document.getElementById('exportCsvBtn').addEventListener('click', function () {
    const analysis = Core.analyzeTransactions(simTxns, { asOfDateIST: TODAY_IST });
    const headers = ['Date (IST)', 'Bank', 'Type', 'Amount (INR)', '<=500', 'Account', 'Counterparty', 'VPA', 'Category', 'UTR', 'RBI Status'];
    const csvCell = function (val) {
      const safe = Core.sanitizeSheetText(val);
      return '"' + String(safe).replace(/"/g, '""') + '"';
    };
    const rows = [headers.join(',')].concat(
      analysis.transactions.map(function (t) {
        return [
          t.txnDateIST,
          t.bankId,
          t.type,
          t.amount,
          t.isSub500 ? 'YES' : 'NO',
          t.accountLast4 ? 'XX' + t.accountLast4 : '',
          t.counterparty,
          t.vpa,
          t.category,
          t.utr,
          t.rbiStatus || (t.possibleRetry ? 'POSSIBLE_RETRY' : 'OK')
        ]
          .map(csvCell)
          .join(',');
      })
    );
    const blob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'upi-watch-ledger-' + TODAY_IST + '.csv';
    a.click();
    URL.revokeObjectURL(url);
    showToast('Exported sanitized CSV ledger');
  });

  document.querySelectorAll('.preset-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      const preset = EMAIL_PRESETS[btn.dataset.preset];
      if (!preset) return;
      document.getElementById('pasteFrom').value = preset.from;
      document.getElementById('pasteBody').value = preset.body;
      runOfflineParse(false);
    });
  });

  function runOfflineParse(addToLedger) {
    const from = document.getElementById('pasteFrom').value.trim();
    const body = document.getElementById('pasteBody').value.trim();
    const parsed = Core.parseUpiEmail(
      {
        messageId: 'custom-' + Date.now(),
        from: from,
        subject: 'Bank UPI Alert',
        body: body,
        date: new Date().toISOString()
      },
      { subSmsThreshold: 500, allowUnverifiedSender: !from }
    );

    const box = document.getElementById('parsedPreview');
    if (!parsed) {
      box.innerHTML =
        '<strong class="penalty-due">Rejected / Not recognized.</strong> ' +
        (from
          ? 'Sender domain failed official bank domain verification (phishing/spoof protection). Use an official bank domain (e.g. <code>alerts@hdfcbank.net</code>, <code>alerts@hdfcbank.bank.in</code>, <code>alerts@icici.bank.in</code>) or clear Sender to test raw body text.'
          : 'Ensure the text contains an amount (Rs./INR/₹), UPI/VPA/Ref signal, and debit/credit/reversal wording.');
      return;
    }

    box.innerHTML =
      '<strong class="penalty-zero">Parsed cleanly (' + esc(parsed.bankName) + ')</strong><br>' +
      'Type: <code>' + esc(parsed.type) + '</code> · Amount: <strong>' + esc(Core.formatINR(parsed.amount)) + '</strong> (' +
      (parsed.isSub500 ? 'Sub-₹500 SMS blind spot' : '> ₹500') + ')<br>' +
      'Counterparty: <strong>' + esc(parsed.counterparty) + '</strong> · VPA: <code>' + esc(parsed.vpa || '—') +
      '</code> · Class: <code>' + esc(parsed.category) + '</code><br>' +
      'UTR: <code>' + esc(parsed.utr || '—') + '</code> · Date (IST): <code>' + esc(parsed.txnDateIST) +
      '</code> · Account: <code>XX' + esc(parsed.accountLast4 || '----') + '</code> · Verified Sender: <code>' + parsed.senderVerified + '</code>';

    if (addToLedger) {
      simTxns.push(parsed);
      renderSimulator();
      showToast('Parsed and added to simulator ledger');
    }
  }

  document.getElementById('testParseBtn').addEventListener('click', function () {
    runOfflineParse(true);
  });

  /* ------------------------------------------------------------------
   * TAB 2: RBI ₹100/DAY CALCULATOR & DRAFT LETTER
   * ----------------------------------------------------------------*/
  document.getElementById('calcTxnDate').value = Core.addCalendarDaysIST(TODAY_IST, -5);
  document.getElementById('calcRevDate').value = Core.addCalendarDaysIST(TODAY_IST, -1);

  document.querySelectorAll('.scenario-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      const s = btn.dataset.scenario;
      if (s === 'p2pLate') {
        document.getElementById('calcBank').value = 'HDFC';
        document.getElementById('calcCategory').value = 'P2P';
        document.getElementById('calcTxnDate').value = Core.addCalendarDaysIST(TODAY_IST, -5);
        document.getElementById('calcRevDate').value = Core.addCalendarDaysIST(TODAY_IST, -1);
        document.getElementById('calcAmount').value = '480';
      } else if (s === 'p2mPending') {
        document.getElementById('calcBank').value = 'ICICI';
        document.getElementById('calcCategory').value = 'P2M';
        document.getElementById('calcTxnDate').value = Core.addCalendarDaysIST(TODAY_IST, -8);
        document.getElementById('calcRevDate').value = '';
        document.getElementById('calcAmount').value = '1250';
      } else if (s === 'onTime') {
        document.getElementById('calcBank').value = 'HDFC';
        document.getElementById('calcCategory').value = 'P2P';
        document.getElementById('calcTxnDate').value = Core.addCalendarDaysIST(TODAY_IST, -2);
        document.getElementById('calcRevDate').value = Core.addCalendarDaysIST(TODAY_IST, -1);
        document.getElementById('calcAmount').value = '150';
      }
      renderCalculator();
    });
  });

  function renderCalculator() {
    const bankId = document.getElementById('calcBank').value;
    const category = document.getElementById('calcCategory').value;
    const txnDateIST = document.getElementById('calcTxnDate').value || TODAY_IST;
    const revDateVal = document.getElementById('calcRevDate').value.trim();
    const amount = parseFloat(document.getElementById('calcAmount').value) || 0;
    const utr = document.getElementById('calcUtr').value.trim();
    const accountLast4 = document.getElementById('calcAcc').value.trim();
    const vpa = document.getElementById('calcVpa').value.trim();

    const calc = Core.calculateRbiClaim({
      txnDateIST: txnDateIST,
      category: category,
      reversalDateIST: revDateVal || null,
      asOfDateIST: TODAY_IST,
      suoMotuPaid: false
    });

    if (!calc) return;

    const bank = Core.BANKS[bankId] || Core.BANKS.OTHER;
    const breached = calc.delayDays > 0;

    document.getElementById('calcTimeline').innerHTML =
      '<div class="t-node"><div class="t-step">Failed Txn (T)</div><div class="t-date">' + esc(calc.txnDateIST) +
      '</div><div class="t-meta">' + esc(category) + '</div></div>' +
      '<div class="t-node"><div class="t-step">RBI Deadline (' + esc(calc.tatLabel) + ')</div><div class="t-date">' + esc(calc.deadlineIST) +
      '</div><div class="t-meta">Calendar days (IST)</div></div>' +
      '<div class="t-node ' + (breached ? 'breach' : 'safe') + '"><div class="t-step">' +
      (breached ? 'Delay · Compensation Due' : 'Within Statutory TAT') +
      '</div><div class="t-date ' + (breached ? 'penalty-due' : 'penalty-zero') + '">' +
      calc.delayDays + 'd &rarr; ' + esc(Core.formatINR(calc.compensationDue)) +
      '</div><div class="t-meta">' + (revDateVal ? 'Reversed ' + esc(revDateVal) : 'Pending as of ' + esc(TODAY_IST)) + '</div></div>';

    const draft = Core.buildRbiClaimDraft(
      Object.assign(
        {
          bankId: bankId,
          bankName: bank.name,
          amount: amount,
          utr: utr,
          accountLast4: accountLast4,
          vpa: vpa,
          counterparty: vpa
        },
        calc
      ),
      {
        customerName: document.getElementById('cfgName').value.trim(),
        registeredMobile: document.getElementById('cfgPhone').value.trim()
      }
    );

    document.getElementById('calcRecipientHint').textContent =
      'To: ' + (draft.to || 'Your bank Nodal Officer') + ' · Portal: ' + draft.portalUrl;
    document.getElementById('draftSubject').value = draft.subject;
    document.getElementById('draftBody').value = draft.body;
    document.getElementById('mailtoDraftBtn').href =
      'mailto:' +
      encodeURIComponent(draft.to || '') +
      '?subject=' +
      encodeURIComponent(draft.subject) +
      '&body=' +
      encodeURIComponent(draft.body);
  }

  ['calcBank', 'calcCategory', 'calcTxnDate', 'calcRevDate', 'calcAmount', 'calcUtr', 'calcAcc', 'calcVpa'].forEach(
    function (id) {
      const el = document.getElementById(id);
      el.addEventListener('input', renderCalculator);
      el.addEventListener('change', renderCalculator);
    }
  );

  document.getElementById('copyDraftBtn').addEventListener('click', async function () {
    const bank = Core.BANKS[document.getElementById('calcBank').value] || Core.BANKS.OTHER;
    const text =
      'To: ' + bank.grievanceEmail +
      '\nSubject: ' + document.getElementById('draftSubject').value +
      '\n\n' + document.getElementById('draftBody').value;
    try {
      await navigator.clipboard.writeText(text);
      showToast('RBI escalation letter copied to clipboard');
    } catch (e) {
      showToast('Select and copy the letter text above');
    }
  });

  /* ------------------------------------------------------------------
   * TAB 3: 90-SECOND CODE.GS GENERATOR
   * ----------------------------------------------------------------*/
  function buildConfiguredCodeGs() {
    const selectedBanks = Array.from(document.querySelectorAll('#bankCheckboxes input:checked')).map(function (el) {
      return el.value;
    });
    const banks = selectedBanks.length ? selectedBanks : ['HDFC'];
    const threshold = Math.max(1, Number(document.getElementById('cfgThreshold').value) || 500);
    const lookback = Math.max(1, Math.min(365, Number(document.getElementById('cfgLookback').value) || 90));
    const digestHour = Number(document.getElementById('cfgDigestHour').value);
    const poll = Number(document.getElementById('cfgPoll').value) || 5;
    const ntfy = document.getElementById('cfgNtfy').value.trim();
    const tgToken = document.getElementById('cfgTgToken').value.trim();
    const tgChat = document.getElementById('cfgTgChat').value.trim();
    const pushSubOnly = document.getElementById('cfgPushSubOnly').checked;
    const autoDrafts = document.getElementById('cfgAutoDrafts').checked;
    const name = document.getElementById('cfgName').value.trim();
    const phone = document.getElementById('cfgPhone').value.trim();

    let code = window.UPI_WATCH_CODE_GS_TEMPLATE;
    code = code.replace(/BANKS:\s*\[[^\]]*\]/, 'BANKS: ' + JSON.stringify(banks));
    code = code.replace(/SUB_SMS_THRESHOLD_INR:\s*\d+/, 'SUB_SMS_THRESHOLD_INR: ' + threshold);
    code = code.replace(/INITIAL_LOOKBACK_DAYS:\s*\d+/, 'INITIAL_LOOKBACK_DAYS: ' + lookback);
    code = code.replace(/POLL_INTERVAL_MINUTES:\s*\d+/, 'POLL_INTERVAL_MINUTES: ' + poll);
    code = code.replace(/DAILY_DIGEST_HOUR_IST:\s*-?\d+/, 'DAILY_DIGEST_HOUR_IST: ' + (isNaN(digestHour) ? 21 : digestHour));
    code = code.replace(/AUTO_CREATE_RBI_GMAIL_DRAFTS:\s*(?:true|false)/, 'AUTO_CREATE_RBI_GMAIL_DRAFTS: ' + autoDrafts);
    code = code.replace(/NTFY_TOPIC:\s*'[^']*'/, 'NTFY_TOPIC: ' + JSON.stringify(ntfy));
    code = code.replace(/PUSH_ONLY_SUB_500:\s*(?:true|false)/, 'PUSH_ONLY_SUB_500: ' + pushSubOnly);
    code = code.replace(/TELEGRAM_BOT_TOKEN:\s*'[^']*'/, 'TELEGRAM_BOT_TOKEN: ' + JSON.stringify(tgToken));
    code = code.replace(/TELEGRAM_CHAT_ID:\s*'[^']*'/, 'TELEGRAM_CHAT_ID: ' + JSON.stringify(tgChat));
    code = code.replace(/CUSTOMER_NAME:\s*'[^']*'/, 'CUSTOMER_NAME: ' + JSON.stringify(name));
    code = code.replace(/REGISTERED_MOBILE:\s*'[^']*'/, 'REGISTERED_MOBILE: ' + JSON.stringify(phone));

    document.getElementById('gmailQueryPreview').textContent = Core.buildGmailSearchQuery(
      banks,
      14,
      'UPI-Watch/Synced'
    );
    return code;
  }

  function renderCodeGenerator() {
    const code = buildConfiguredCodeGs();
    document.getElementById('codePreview').textContent = code;
    const lines = code.split('\n').length;
    const kb = (new Blob([code]).size / 1024).toFixed(1);
    document.getElementById('codeStats').textContent =
      'v' + Core.VERSION + ' · ' + lines + ' lines · ' + kb + ' KB single-file Google Apps Script (zero external dependencies).';
  }

  document
    .querySelectorAll(
      '#bankCheckboxes input, #cfgThreshold, #cfgLookback, #cfgDigestHour, #cfgPoll, #cfgNtfy, #cfgTgToken, #cfgTgChat, #cfgPushSubOnly, #cfgAutoDrafts, #cfgName, #cfgPhone'
    )
    .forEach(function (el) {
      el.addEventListener('input', function () {
        renderCodeGenerator();
        renderCalculator();
      });
      el.addEventListener('change', function () {
        renderCodeGenerator();
        renderCalculator();
      });
    });

  document.getElementById('copyCodeBtn').addEventListener('click', async function () {
    try {
      await navigator.clipboard.writeText(buildConfiguredCodeGs());
      showToast('Copied entire Code.gs — paste into Apps Script!');
    } catch (e) {
      showToast('Copy failed — use Download Code.gs instead');
    }
  });

  document.getElementById('downloadCodeBtn').addEventListener('click', function () {
    const blob = new Blob([buildConfiguredCodeGs()], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'Code.gs';
    a.click();
    URL.revokeObjectURL(url);
    showToast('Downloaded Code.gs');
  });

  // Boot
  loadDemoInbox();
  renderCalculator();
  renderCodeGenerator();
})();
