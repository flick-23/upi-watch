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
    allowedAuthors: [],
    originalPostUrl: 'https://x.com/flick__23/status/2137538573377360314'
  };

  const EMAIL_PRESETS = {
    hdfcClassic: {
      from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>',
      body:
        'Dear Customer,\n\nRs.149.00 has been debited from account **4821 to VPA swiggy@axisbank SWIGGY LIMITED on 02-01-27. Your UPI transaction reference number is 700210098765.'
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
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(window.__toastTimer);
    window.__toastTimer = setTimeout(function () {
      el.classList.remove('show');
    }, 2600);
  }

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

  /* ------------------------------------------------------------------
   * GATE INIT
   * ----------------------------------------------------------------*/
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
        sourceBadge.textContent = 'via @' + meta.author;
        sourceBadge.classList.remove('hidden');
      }
      if (!silent) {
        showToast('Unlocked! Follow the 5 steps below');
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
          'Please paste a valid X / Twitter post link (e.g. https://x.com/flick__23/status/2137538573377360314).';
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

  /* ------------------------------------------------------------------
   * COUNTDOWN + MAC/WINDOWS SHORTCUT ADAPTATION
   * ----------------------------------------------------------------*/
  function initHeroAndPlatform() {
    const daysLeft = Core.calendarDaysBetweenIST(TODAY_IST, '2027-01-01');
    const el = document.getElementById('hdfcCountdown');
    if (el) {
      let text;
      if (daysLeft > 0) {
        text = 'HDFC ≤₹500 UPI SMS stops in ' + daysLeft + (daysLeft === 1 ? ' day' : ' days') + ' (Jan 1) · Bank emails stay mandatory';
      } else if (daysLeft === 0) {
        text = 'HDFC ≤₹500 UPI SMS stops TODAY (Jan 1) · Bank emails stay mandatory';
      } else {
        text = 'HDFC & ICICI ≤₹500 UPI SMS stopped · Bank emails stay mandatory';
      }
      el.innerHTML = '<span class="countdown-dot" aria-hidden="true"></span><span>' + esc(text) + '</span>';
    }

    // Show ⌘ on macOS instead of Ctrl
    const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
    if (isMac) {
      document.querySelectorAll('.mod-key').forEach(function (k) {
        k.textContent = '⌘';
      });
    }
  }

  /* ------------------------------------------------------------------
   * 5-STEP INTERACTIVE PROGRESS TRACKER
   * ----------------------------------------------------------------*/
  const completedSteps = new Set();

  function setStepDone(stepNum, isDone) {
    const n = String(stepNum);
    if (isDone) {
      completedSteps.add(n);
    } else {
      completedSteps.delete(n);
    }
    const card = document.getElementById('stepCard' + n);
    const badge = document.getElementById('badge' + n);
    const btn = card ? card.querySelector('[data-toggle-step]') : null;

    if (card) card.classList.toggle('is-done', isDone);
    if (badge) badge.textContent = isDone ? '✓' : n;
    if (btn) btn.textContent = isDone ? 'Done ✓' : 'Mark done';

    const count = completedSteps.size;
    const fill = document.getElementById('progressFill');
    const label = document.getElementById('progressLabel');
    const doneBanner = document.getElementById('allDoneBanner');

    if (fill) fill.style.width = Math.round((count / 5) * 100) + '%';
    if (label) label.textContent = count + ' of 5 steps done';
    if (doneBanner) doneBanner.classList.toggle('hidden', count < 5);
  }

  function initStepTracker() {
    document.querySelectorAll('[data-toggle-step]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const n = btn.dataset.toggleStep;
        setStepDone(n, !completedSteps.has(n));
      });
    });

    const openSheetsBtn = document.getElementById('openSheetsBtn');
    if (openSheetsBtn) {
      openSheetsBtn.addEventListener('click', function () {
        setStepDone(3, true);
      });
    }
  }

  /* ------------------------------------------------------------------
   * LIVE CODE.GS GENERATOR & COPY/DOWNLOAD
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
    return { code: code, banks: banks };
  }

  function renderCodeGenerator() {
    const res = buildConfiguredCodeGs();
    document.getElementById('codePreview').textContent = res.code;
    document.getElementById('codeStats').textContent =
      'Configured for ' + res.banks.join(', ') + ' · Runs 100% inside your own Google account · Zero external servers.';
  }

  function initConfigAndCopy() {
    document
      .querySelectorAll(
        '#bankCheckboxes input, #cfgThreshold, #cfgLookback, #cfgDigestHour, #cfgPoll, #cfgNtfy, #cfgTgToken, #cfgTgChat, #cfgPushSubOnly, #cfgAutoDrafts, #cfgName, #cfgPhone'
      )
      .forEach(function (el) {
        el.addEventListener('input', function () {
          renderCodeGenerator();
          renderCalculator();
          setStepDone(1, true);
        });
        el.addEventListener('change', function () {
          renderCodeGenerator();
          renderCalculator();
          setStepDone(1, true);
        });
      });

    const copyBtn = document.getElementById('copyCodeBtn');
    copyBtn.addEventListener('click', async function () {
      const code = buildConfiguredCodeGs().code;
      try {
        await navigator.clipboard.writeText(code);
        copyBtn.textContent = '✓ Copied! Go to Step 3';
        copyBtn.classList.add('btn-success');
        setStepDone(1, true);
        setStepDone(2, true);
        showToast('Copied Code.gs — now click Open Google Sheet in Step 3');
        setTimeout(function () {
          copyBtn.textContent = 'Copy Script (Code.gs)';
          copyBtn.classList.remove('btn-success');
        }, 3200);
      } catch (e) {
        showToast('Clipboard blocked — click "Download .gs file" instead');
      }
    });

    document.getElementById('downloadCodeBtn').addEventListener('click', function () {
      const code = buildConfiguredCodeGs().code;
      const blob = new Blob([code], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'Code.gs';
      a.click();
      URL.revokeObjectURL(url);
      setStepDone(1, true);
      setStepDone(2, true);
      showToast('Downloaded Code.gs');
    });
  }

  /* ------------------------------------------------------------------
   * SAMPLE SHEET PREVIEW (COMPACT, INSIDE OPTIONAL DISCLOSURE)
   * ----------------------------------------------------------------*/
  function renderSampleSheetPreview() {
    const tbody = document.getElementById('sampleSheetBody');
    if (!tbody) return;
    const demoTxns = Core.getDemoEmails(TODAY_IST)
      .map(function (e) {
        return Core.parseUpiEmail(e, { subSmsThreshold: 500, allowUnverifiedSender: false });
      })
      .filter(Boolean);
    const analysis = Core.analyzeTransactions(demoTxns, { asOfDateIST: TODAY_IST });
    const rows = analysis.transactions
      .filter(function (t) {
        return t.type === 'DEBIT' || t.type === 'FAILED';
      })
      .sort(function (a, b) {
        return (b.timestampMs || 0) - (a.timestampMs || 0);
      });

    tbody.innerHTML = rows
      .map(function (t) {
        let signal = '<span class="pill-tag pill-blue">Sub-₹500 logged</span>';
        if (t.rbiStatus === 'CLAIM_DUE_LATE_REVERSAL') {
          signal = '<span class="pill-tag pill-red">₹300 RBI draft ready</span>';
        } else if (t.rbiStatus === 'OVERDUE_UNREVERSED') {
          signal = '<span class="pill-tag pill-red">₹200 overdue draft</span>';
        } else if (t.rbiStatus === 'REVERSED_ON_TIME') {
          signal = '<span class="pill-tag pill-green">Reversed on time</span>';
        } else if (t.possibleRetry) {
          signal = '<span class="pill-tag pill-amber">Possible failed retry</span>';
        }
        return (
          '<tr>' +
          '<td class="mono">' + esc(t.txnDateIST) + '</td>' +
          '<td><strong>' + esc(t.bankId) + '</strong></td>' +
          '<td class="mono">' + esc(Core.formatINR(t.amount)) + '</td>' +
          '<td>' + esc(t.counterparty) + '</td>' +
          '<td class="mono">' + esc(t.utr) + '</td>' +
          '<td>' + signal + '</td>' +
          '</tr>'
        );
      })
      .join('');
  }

  /* ------------------------------------------------------------------
   * STANDALONE RBI ₹100/DAY CALCULATOR
   * ----------------------------------------------------------------*/
  function renderCalculator() {
    const bankId = document.getElementById('calcBank').value;
    const category = document.getElementById('calcCategory').value;
    const txnDateIST = document.getElementById('calcTxnDate').value || TODAY_IST;
    const revDateVal = document.getElementById('calcRevDate').value.trim();
    const amount = parseFloat(document.getElementById('calcAmount').value) || 0;
    const utr = document.getElementById('calcUtr').value.trim();

    const calc = Core.calculateRbiClaim({
      txnDateIST: txnDateIST,
      category: category,
      reversalDateIST: revDateVal || null,
      asOfDateIST: TODAY_IST,
      suoMotuPaid: false
    });
    if (!calc) return;

    const bank = Core.BANKS[bankId] || Core.BANKS.OTHER;
    const box = document.getElementById('calcResultBox');
    const ruleLine = document.getElementById('calcRuleLine');
    const amountOut = document.getElementById('calcAmountOut');

    box.classList.toggle('is-owed', calc.compensationDue > 0);
    box.classList.toggle('is-clear', calc.compensationDue === 0);

    ruleLine.textContent =
      'RBI deadline: ' + calc.deadlineIST + ' (' + calc.tatLabel + ') · ' +
      (calc.delayDays > 0
        ? calc.delayDays + (calc.delayDays === 1 ? ' day' : ' days') + ' late'
        : 'Within statutory limit');

    amountOut.textContent =
      calc.compensationDue > 0
        ? Core.formatINR(calc.compensationDue) + ' owed'
        : '₹0 owed';

    const draft = Core.buildRbiClaimDraft(
      Object.assign(
        {
          bankId: bankId,
          bankName: bank.name,
          amount: amount,
          utr: utr,
          accountLast4: '',
          vpa: '',
          counterparty: ''
        },
        calc
      ),
      {
        customerName: document.getElementById('cfgName').value.trim(),
        registeredMobile: document.getElementById('cfgPhone').value.trim()
      }
    );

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

  function initCalculator() {
    document.getElementById('calcTxnDate').value = Core.addCalendarDaysIST(TODAY_IST, -5);
    document.getElementById('calcRevDate').value = Core.addCalendarDaysIST(TODAY_IST, -1);

    ['calcBank', 'calcCategory', 'calcTxnDate', 'calcRevDate', 'calcAmount', 'calcUtr'].forEach(function (id) {
      const el = document.getElementById(id);
      el.addEventListener('input', renderCalculator);
      el.addEventListener('change', renderCalculator);
    });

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

    document.getElementById('copyDraftBtn').addEventListener('click', async function () {
      const bank = Core.BANKS[document.getElementById('calcBank').value] || Core.BANKS.OTHER;
      const text =
        'To: ' + bank.grievanceEmail +
        '\nSubject: ' + document.getElementById('draftSubject').value +
        '\n\n' + document.getElementById('draftBody').value;
      try {
        await navigator.clipboard.writeText(text);
        showToast('RBI complaint email copied');
      } catch (e) {
        showToast('Open the email preview below to copy manually');
      }
    });
  }

  /* ------------------------------------------------------------------
   * COMPACT OFFLINE EMAIL FORMAT TESTER
   * ----------------------------------------------------------------*/
  function runOfflineParse() {
    const from = document.getElementById('pasteFrom').value.trim();
    const body = document.getElementById('pasteBody').value.trim();
    const parsed = Core.parseUpiEmail(
      {
        messageId: 'test-' + Date.now(),
        from: from,
        subject: 'Bank UPI Alert',
        body: body,
        date: new Date().toISOString()
      },
      { subSmsThreshold: 500, allowUnverifiedSender: !from }
    );

    const box = document.getElementById('parsedPreview');
    box.classList.remove('hidden', 'is-ok', 'is-err');

    if (!parsed) {
      box.classList.add('is-err');
      box.innerHTML =
        '<strong>Blocked / Not recognized.</strong> ' +
        (from
          ? 'Sender domain does not match an official bank alert domain (spoof protection active).'
          : 'Make sure the text has an amount (Rs./INR/₹), UPI/VPA/Ref, and debit/credit wording.');
      return;
    }

    box.classList.add('is-ok');
    box.innerHTML =
      '<strong>✓ Recognized (' + esc(parsed.bankName) + ')</strong> — ' +
      esc(parsed.type) + ' <strong>' + esc(Core.formatINR(parsed.amount)) + '</strong>' +
      (parsed.isSub500 ? ' (≤ ₹500 SMS blind spot)' : '') +
      ' · ' + esc(parsed.counterparty) +
      (parsed.utr ? ' · UTR <code>' + esc(parsed.utr) + '</code>' : '') +
      ' · ' + esc(parsed.category);
  }

  function initOfflineTester() {
    document.querySelectorAll('.preset-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const p = EMAIL_PRESETS[btn.dataset.preset];
        if (!p) return;
        document.getElementById('pasteFrom').value = p.from;
        document.getElementById('pasteBody').value = p.body;
        runOfflineParse();
      });
    });
    document.getElementById('testParseBtn').addEventListener('click', runOfflineParse);
  }

  // Boot
  initTweetGate();
  initHeroAndPlatform();
  initStepTracker();
  initConfigAndCopy();
  renderCodeGenerator();
  renderSampleSheetPreview();
  initCalculator();
  renderCalculator();
  initOfflineTester();
})();
