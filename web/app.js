(function () {
  'use strict';

  const Core = window.UpiWatchCore;
  const TODAY_IST = Core.toISTDateString(new Date());

  const GATE_CONFIG = {
    enabled: true,
    storageKey: 'upi_watch_unlocked_tweet_v1',
    allowedAuthors: [],
    originalPostUrl: 'https://x.com/flick__23/status/2137538573377360314'
  };

  const STEP_LABELS = {
    1: 'Step 01 of 05 · Banks',
    2: 'Step 02 of 05 · Copy script',
    3: 'Step 03 of 05 · Open Apps Script',
    4: 'Step 04 of 05 · Paste & save',
    5: 'Step 05 of 05 · Run setup',
    done: 'Setup complete'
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
    }, 2400);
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
   * TWEET-LINK GATE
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
        sourceBadge.textContent = '@' + meta.author;
        sourceBadge.classList.remove('hidden');
      }
      if (!silent) {
        showToast('Unlocked');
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

    function attemptUnlock() {
      const parsed = parseTweetUrl(input.value);
      if (!parsed) {
        errorEl.textContent =
          'Paste a full x.com or twitter.com post URL (for example: https://x.com/flick__23/status/2137538573377360314).';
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

    if (sourceBadge) {
      sourceBadge.addEventListener('click', lock);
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
  }

  /* ------------------------------------------------------------------
   * MODE SWITCH (SETUP VS CALCULATOR)
   * ----------------------------------------------------------------*/
  function switchMode(mode) {
    const isSetup = mode === 'setup';
    document.getElementById('modeSetup').classList.toggle('hidden', !isSetup);
    document.getElementById('modeCalculator').classList.toggle('hidden', isSetup);
    document.querySelectorAll('.nav-tab').forEach(function (t) {
      const active = t.dataset.mode === mode;
      t.classList.toggle('is-active', active);
      t.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }

  function initModeSwitch() {
    document.querySelectorAll('.nav-tab').forEach(function (tab) {
      tab.addEventListener('click', function () {
        switchMode(tab.dataset.mode);
      });
    });
    const doneBtn = document.getElementById('doneOpenCalcBtn');
    if (doneBtn) {
      doneBtn.addEventListener('click', function () {
        switchMode('calculator');
      });
    }
  }

  /* ------------------------------------------------------------------
   * ONE-STEP-AT-A-TIME FOCUS CARD WIZARD (ZEN.COM STYLE)
   * ----------------------------------------------------------------*/
  let currentStep = 1;
  const visitedSteps = new Set([1]);

  function goToStep(step) {
    currentStep = step;
    if (typeof step === 'number') {
      visitedSteps.add(step);
    }

    document.querySelectorAll('.step-panel').forEach(function (p) {
      p.classList.remove('is-active');
    });

    const targetId = step === 'done' ? 'stepPanelDone' : 'stepPanel' + step;
    const panel = document.getElementById(targetId);
    if (panel) panel.classList.add('is-active');

    const eyebrow = document.getElementById('stepEyebrow');
    if (eyebrow) eyebrow.textContent = STEP_LABELS[step] || '';

    const fill = document.getElementById('progressBarFill');
    if (fill) {
      const pct = step === 'done' ? 100 : Math.round((Number(step) / 5) * 100);
      fill.style.width = pct + '%';
    }

    document.querySelectorAll('.step-dot').forEach(function (dot) {
      const n = Number(dot.dataset.goto);
      dot.classList.toggle('is-current', step === n);
      dot.classList.toggle('is-visited', step === 'done' || (visitedSteps.has(n) && step !== n));
    });
  }

  function initWizard() {
    document.querySelectorAll('[data-goto]').forEach(function (el) {
      el.addEventListener('click', function () {
        const raw = el.dataset.goto;
        goToStep(raw === 'done' ? 'done' : Number(raw));
      });
    });

    const finishBtn = document.getElementById('finishSetupBtn');
    if (finishBtn) {
      finishBtn.addEventListener('click', function () {
        goToStep('done');
        showToast('Setup complete');
      });
    }
  }

  /* ------------------------------------------------------------------
   * COUNTDOWN + MAC/WINDOWS SHORTCUT ADAPTATION
   * ----------------------------------------------------------------*/
  function initHeroAndPlatform() {
    const daysLeft = Core.calendarDaysBetweenIST(TODAY_IST, '2027-01-01');
    const el = document.getElementById('hdfcCountdown');
    if (el) {
      if (daysLeft > 0) {
        el.textContent =
          'HDFC ≤₹500 UPI SMS stops in ' + daysLeft + (daysLeft === 1 ? ' day' : ' days') + ' (Jan 1) · Bank emails stay mandatory';
      } else if (daysLeft === 0) {
        el.textContent = 'HDFC ≤₹500 UPI SMS stops today (Jan 1) · Bank emails stay mandatory';
      } else {
        el.textContent = 'HDFC & ICICI ≤₹500 UPI SMS stopped · Bank emails stay mandatory';
      }
    }

    const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
    if (isMac) {
      document.querySelectorAll('.mod-key').forEach(function (k) {
        k.textContent = '⌘';
      });
    }
  }

  /* ------------------------------------------------------------------
   * CODE.GS GENERATOR & COPY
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
      'Prepared for ' + res.banks.join(', ') + ' · zero external servers · RBI complaints are saved as Drafts and never sent automatically.';
    const bankCountEl = document.getElementById('selectedBanksSummary');
    if (bankCountEl) {
      bankCountEl.textContent = res.banks.length + (res.banks.length === 1 ? ' bank' : ' banks') + ' selected';
    }
  }

  async function copyCodeToClipboard(btnEl) {
    const code = buildConfiguredCodeGs().code;
    try {
      await navigator.clipboard.writeText(code);
      showToast('Copied Code.gs');
      if (btnEl) {
        const orig = btnEl.textContent;
        btnEl.textContent = 'Copied ✓';
        btnEl.classList.remove('pill-primary');
        btnEl.classList.add('pill-sage');
        setTimeout(function () {
          btnEl.textContent = orig;
          btnEl.classList.remove('pill-sage');
          btnEl.classList.add('pill-primary');
        }, 2800);
      }
    } catch (e) {
      showToast('Use Download .gs if clipboard is blocked');
    }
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
        });
        el.addEventListener('change', function () {
          renderCodeGenerator();
          renderCalculator();
        });
      });

    const copyBtn = document.getElementById('copyCodeBtn');
    copyBtn.addEventListener('click', function () {
      copyCodeToClipboard(copyBtn);
    });

    const copyAgain = document.getElementById('copyAgainBtn');
    if (copyAgain) {
      copyAgain.addEventListener('click', function () {
        copyCodeToClipboard(null);
      });
    }

    document.getElementById('downloadCodeBtn').addEventListener('click', function () {
      const code = buildConfiguredCodeGs().code;
      const blob = new Blob([code], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'Code.gs';
      a.click();
      URL.revokeObjectURL(url);
      showToast('Downloaded Code.gs');
    });
  }

  /* ------------------------------------------------------------------
   * SAMPLE SHEET PREVIEW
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
        let signal = 'Sub-₹500 logged';
        if (t.rbiStatus === 'CLAIM_DUE_LATE_REVERSAL') {
          signal = '₹300 RBI draft ready';
        } else if (t.rbiStatus === 'OVERDUE_UNREVERSED') {
          signal = '₹200 overdue draft';
        } else if (t.rbiStatus === 'REVERSED_ON_TIME') {
          signal = 'Reversed on time';
        } else if (t.possibleRetry) {
          signal = 'Possible failed retry';
        }
        return (
          '<tr>' +
          '<td class="mono">' + esc(t.txnDateIST) + '</td>' +
          '<td><strong>' + esc(t.bankId) + '</strong></td>' +
          '<td class="mono"><strong>' + esc(Core.formatINR(t.amount)) + '</strong></td>' +
          '<td>' + esc(t.counterparty) + '</td>' +
          '<td class="mono">' + esc(t.utr) + '</td>' +
          '<td>' + esc(signal) + '</td>' +
          '</tr>'
        );
      })
      .join('');
  }

  /* ------------------------------------------------------------------
   * CONVERSATIONAL RBI ₹100/DAY CALCULATOR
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
    const amountOut = document.getElementById('calcAmountOut');
    const ruleLine = document.getElementById('calcRuleLine');

    amountOut.textContent = Core.formatINR(calc.compensationDue);
    amountOut.classList.toggle('is-due', calc.compensationDue > 0);
    amountOut.classList.toggle('is-clear', calc.compensationDue === 0);

    ruleLine.textContent =
      calc.delayDays > 0
        ? calc.delayDays + (calc.delayDays === 1 ? ' day' : ' days') + ' past ' + calc.deadlineIST + ' (' + calc.tatLabel + ') · owed suo motu'
        : 'Within statutory ' + calc.tatLabel + ' deadline (' + calc.deadlineIST + ')';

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
        showToast('Complaint email copied');
      } catch (e) {
        showToast('Expand the preview below to copy manually');
      }
    });
  }

  /* ------------------------------------------------------------------
   * OFFLINE PARSER CHECK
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
      box.textContent = from
        ? 'Blocked — sender domain does not match an official bank alert domain.'
        : 'Not recognized — check that the text includes Rs./INR/₹, UPI/VPA, and debit/credit wording.';
      return;
    }

    box.classList.add('is-ok');
    box.innerHTML =
      'Recognized (' + esc(parsed.bankName) + ') · ' +
      esc(parsed.type) + ' ' + esc(Core.formatINR(parsed.amount)) +
      (parsed.isSub500 ? ' (≤ ₹500)' : '') +
      ' · ' + esc(parsed.counterparty) +
      (parsed.utr ? ' · UTR <code>' + esc(parsed.utr) + '</code>' : '');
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
  initModeSwitch();
  initWizard();
  initHeroAndPlatform();
  initConfigAndCopy();
  renderCodeGenerator();
  renderSampleSheetPreview();
  initCalculator();
  renderCalculator();
  initOfflineTester();
})();
