(function () {
  'use strict';

  const Core = window.UpiWatchCore;
  const DemoFixtures = window.UpiWatchDemoFixtures;

  const GATE_CONFIG = {
    enabled: true,
    storageKey: 'upi_watch_unlocked_tweet_v1',
    allowedAuthors: ['flick__23'],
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

  const ALLOWED_POLLS = [5, 10, 15, 30];

  function todayIST() {
    return Core.toISTDateString(new Date());
  }

  function toDdMmYy(iso) {
    const p = String(iso || '').split('-');
    return p.length === 3 ? p[2] + '-' + p[1] + '-' + p[0].slice(2) : '02-01-27';
  }

  function toDdMonYy(iso) {
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const p = String(iso || '').split('-');
    if (p.length !== 3) return '08-Jan-27';
    return p[2] + '-' + months[Math.max(0, Number(p[1]) - 1)] + '-' + p[0].slice(2);
  }

  function buildDynamicEmailPresets() {
    const d0 = todayIST();
    const d1 = Core.addCalendarDaysIST(d0, -1);
    const d2 = Core.addCalendarDaysIST(d0, -2);
    const compactD2 = toDdMonYy(d2).replace(/-/g, '');
    return {
      hdfcClassic: {
        from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>',
        body:
          'Dear Customer,\n\nRs.149.00 has been debited from account **4821 to VPA swiggy@axisbank SWIGGY LIMITED on ' +
          toDdMmYy(d0) +
          '. Your UPI transaction reference number is 700210098765.'
      },
      icici3Digit: {
        from: 'ICICI Bank Alerts <alerts@icici.bank.in>',
        body:
          'Dear Customer, Account XX912 has been debited for Rs 240.00 on ' +
          toDdMonYy(d1) +
          '. Info: UPI/P2M/700810011223/BLINKIT. Beneficiary VPA blinkit@okicici.'
      },
      sbiTransfer: {
        from: 'State Bank of India <cbssbi.cas@alerts.sbi.co.in>',
        body:
          'Dear SBI User, Your A/c X1690 - debited by Rs. 85.0 on ' +
          compactD2 +
          ' transfer to CHAI POINT BLR Ref No 700586029918. If not done by u, call 1800111109.'
      },
      axisInfo: {
        from: 'Axis Bank Alerts <alerts@axis.bank.in>',
        body:
          'INR 410.00 was debited from your A/c no. XX7788\nAmount Debited: INR 410.00\nDate & Time: ' +
          toDdMmYy(d1) +
          ', 14:22:10 IST\nTransaction Info: UPI/P2A/700510000888/ARJUN NAIR'
      },
      spoofTest: {
        from: '"alerts@hdfcbank.net" <scammer@hdfc-fake.com>',
        body:
          'Rs.499.00 has been debited from account **4821 to VPA scammer@upi on ' +
          toDdMmYy(d0) +
          '. Ref 700210099999.'
      }
    };
  }

  function esc(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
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

  function isAllowedGateAuthor(author) {
    if (!GATE_CONFIG.allowedAuthors.length) return true;
    return GATE_CONFIG.allowedAuthors.some(function (a) {
      return a.toLowerCase() === String(author || '').toLowerCase();
    });
  }

  /* ------------------------------------------------------------------
   * PURE CONFIGURED CODE.GS BUILDER (B13 `$`-SAFE + M3 ZERO-URLFETCH)
   * ----------------------------------------------------------------*/
  function applyConfigToTemplate(template, cfg) {
    const validBanks = (Array.isArray(cfg.banks) ? cfg.banks : []).filter(function (b) {
      return Core.SUPPORTED_BANK_IDS.indexOf(b) !== -1;
    });
    const banks = validBanks.length ? validBanks : ['HDFC'];

    const thresholdRaw = Number(cfg.threshold);
    const threshold = isFinite(thresholdRaw) ? Math.max(1, Math.min(100000, Math.round(thresholdRaw))) : 500;

    const lookbackRaw = Number(cfg.lookback);
    const lookback = isFinite(lookbackRaw) ? Math.max(1, Math.min(365, Math.round(lookbackRaw))) : 90;

    const digestRaw = Number(cfg.digestHour);
    const digestHour =
      isFinite(digestRaw) && Math.floor(digestRaw) === digestRaw && digestRaw >= -1 && digestRaw <= 23
        ? digestRaw
        : 21;

    const pollRaw = Number(cfg.poll);
    const poll = ALLOWED_POLLS.indexOf(pollRaw) !== -1 ? pollRaw : 5;

    const ntfy = String(cfg.ntfy || '').trim();
    const ntfyToken = String(cfg.ntfyToken || '').trim();
    const tgToken = String(cfg.tgToken || '').trim();
    const tgChat = String(cfg.tgChat || '').trim();
    const pushSubOnly = Boolean(cfg.pushSubOnly);
    const autoDrafts = Boolean(cfg.autoDrafts);
    const name = String(cfg.name || '').trim();
    const phone = String(cfg.phone || '').trim();
    const hasPush = Boolean(ntfy || (tgToken && tgChat));

    // Scope replacements strictly inside `var CONFIG = { ... };` and ALWAYS pass replacer
    // functions `() => ...` so `$&`, `$'`, `` $` ``, and `$$` in secrets/names NEVER corrupt JS!
    let code = String(template || '').replace(/var CONFIG = \{[\s\S]*?\n\};/, function (configBlock) {
      let block = configBlock;
      block = block.replace(/BANKS:\s*\[[^\]]*\]/, function () { return 'BANKS: ' + JSON.stringify(banks); });
      block = block.replace(/SUB_SMS_THRESHOLD_INR:\s*\d+/, function () { return 'SUB_SMS_THRESHOLD_INR: ' + threshold; });
      block = block.replace(/INITIAL_LOOKBACK_DAYS:\s*\d+/, function () { return 'INITIAL_LOOKBACK_DAYS: ' + lookback; });
      block = block.replace(/POLL_INTERVAL_MINUTES:\s*\d+/, function () { return 'POLL_INTERVAL_MINUTES: ' + poll; });
      block = block.replace(/DAILY_DIGEST_HOUR_IST:\s*-?\d+/, function () { return 'DAILY_DIGEST_HOUR_IST: ' + digestHour; });
      block = block.replace(/AUTO_CREATE_RBI_GMAIL_DRAFTS:\s*(?:true|false)/, function () { return 'AUTO_CREATE_RBI_GMAIL_DRAFTS: ' + autoDrafts; });
      block = block.replace(/NTFY_TOPIC:\s*'[^']*'/, function () { return 'NTFY_TOPIC: ' + JSON.stringify(ntfy); });
      block = block.replace(/NTFY_AUTH_TOKEN:\s*'[^']*'/, function () { return 'NTFY_AUTH_TOKEN: ' + JSON.stringify(ntfyToken); });
      block = block.replace(/PUSH_ONLY_SUB_500:\s*(?:true|false)/, function () { return 'PUSH_ONLY_SUB_500: ' + pushSubOnly; });
      block = block.replace(/TELEGRAM_BOT_TOKEN:\s*'[^']*'/, function () { return 'TELEGRAM_BOT_TOKEN: ' + JSON.stringify(tgToken); });
      block = block.replace(/TELEGRAM_CHAT_ID:\s*'[^']*'/, function () { return 'TELEGRAM_CHAT_ID: ' + JSON.stringify(tgChat); });
      block = block.replace(/CUSTOMER_NAME:\s*'[^']*'/, function () { return 'CUSTOMER_NAME: ' + JSON.stringify(name); });
      block = block.replace(/REGISTERED_MOBILE:\s*'[^']*'/, function () { return 'REGISTERED_MOBILE: ' + JSON.stringify(phone); });
      return block;
    });

    // M3 / TRIZ #2: Strip UrlFetchApp.fetch block completely when push is unused so Google
    // Apps Script does NOT ask the user for external-network OAuth permission!
    if (!hasPush) {
      code = code.replace(
        /\/\* __UPI_WATCH_PUSH_START__ \*\/[\s\S]*?\/\* __UPI_WATCH_PUSH_END__ \*\//,
        function () {
          return '// External push disabled — zero UrlFetchApp calls in this script.\n  return false;';
        }
      );
    }

    return {
      code: code,
      banks: banks,
      threshold: threshold,
      lookback: lookback,
      digestHour: digestHour,
      poll: poll,
      hasPush: hasPush
    };
  }

  /* ------------------------------------------------------------------
   * TWEET-LINK GATE (FIXED: AUTHOR CHECK + NO RE-LOCK ON @BADGE + INERT)
   * ----------------------------------------------------------------*/
  function initTweetGate() {
    const overlay = document.getElementById('tweetGate');
    const shell = document.getElementById('appShell');
    const input = document.getElementById('gateUrlInput');
    const errorEl = document.getElementById('gateError');
    const unlockBtn = document.getElementById('gateUnlockBtn');
    const sourceBadge = document.getElementById('gateSourceBadge');
    const relockBtn = document.getElementById('relockGateBtn');

    function setShellInert(locked) {
      if (!shell) return;
      if (locked) {
        shell.setAttribute('aria-hidden', 'true');
        shell.setAttribute('inert', '');
      } else {
        shell.removeAttribute('aria-hidden');
        shell.removeAttribute('inert');
      }
    }

    if (!overlay || !GATE_CONFIG.enabled) {
      document.body.classList.remove('gate-locked');
      setShellInert(false);
      if (overlay) overlay.classList.add('hidden');
      return;
    }

    function unlock(meta, silent) {
      document.body.classList.remove('gate-locked');
      setShellInert(false);
      overlay.classList.add('hidden');
      try {
        localStorage.setItem(GATE_CONFIG.storageKey, JSON.stringify(meta));
      } catch (e) {}
      if (sourceBadge && meta && meta.author) {
        sourceBadge.textContent = '@' + meta.author;
        sourceBadge.href = 'https://x.com/' + encodeURIComponent(meta.author);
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
      setShellInert(true);
      overlay.classList.remove('hidden');
      input.focus();
    }

    function attemptUnlock() {
      const parsed = parseTweetUrl(input.value);
      if (!parsed) {
        errorEl.textContent = 'Paste a full x.com or twitter.com post link (tap "Open @flick__23 post on X" below to copy it).';
        errorEl.classList.remove('hidden');
        input.focus();
        return;
      }
      if (!isAllowedGateAuthor(parsed.author)) {
        errorEl.textContent = 'Please paste a post link from @' + GATE_CONFIG.allowedAuthors[0] + '.';
        errorEl.classList.remove('hidden');
        input.focus();
        return;
      }
      errorEl.classList.add('hidden');
      unlock(parsed, false);
    }

    if (relockBtn) {
      relockBtn.addEventListener('click', lock);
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
      if (parsedParam && isAllowedGateAuthor(parsedParam.author)) {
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
        if (parsedSaved && parsedSaved.statusId && isAllowedGateAuthor(parsedSaved.author)) {
          unlock(parsedSaved, true);
          return;
        }
      }
    } catch (e) {}

    setShellInert(true);
  }

  /* ------------------------------------------------------------------
   * MODE SWITCH (SETUP VS CALCULATOR) & MOBILE LANDING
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

  function isMobileDevice() {
    const ua = navigator.userAgent || '';
    return /Android|iPhone|iPad|iPod|Mobile/i.test(ua) || (window.matchMedia && window.matchMedia('(max-width: 720px)').matches);
  }

  function hydrateNonSensitiveHashConfig() {
    const hash = String(window.location.hash || '').replace(/^#/, '');
    if (!hash) return false;
    const hp = new URLSearchParams(hash);
    let applied = false;
    const banksParam = hp.get('banks');
    if (banksParam) {
      const wanted = new Set(banksParam.split(',').map(function (s) { return s.trim().toUpperCase(); }));
      const inputs = document.querySelectorAll('#bankCheckboxes input');
      let anyMatched = false;
      inputs.forEach(function (inp) {
        const hit = wanted.has(inp.value);
        if (hit) anyMatched = true;
        inp.checked = hit;
      });
      if (anyMatched) applied = true;
    }
    const threshParam = Number(hp.get('threshold'));
    if (isFinite(threshParam) && threshParam >= 1 && threshParam <= 100000) {
      document.getElementById('cfgThreshold').value = String(Math.round(threshParam));
      applied = true;
    }
    return applied;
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
    const mobileCalcBtn = document.getElementById('mobileOpenCalcBtn');
    if (mobileCalcBtn) {
      mobileCalcBtn.addEventListener('click', function () {
        switchMode('calculator');
      });
    }
    const sendToLaptopBtn = document.getElementById('sendToLaptopBtn');
    if (sendToLaptopBtn) {
      sendToLaptopBtn.addEventListener('click', async function () {
        const cfg = readFormConfig();
        const banks = cfg.banks.length ? cfg.banks.join(',') : 'HDFC,ICICI';
        const base = window.location.origin + window.location.pathname;
        // Strictly non-sensitive parameters only (NEVER name, phone, tokens, or ntfy topics!)
        const handoffUrl = base + '?mode=setup#banks=' + encodeURIComponent(banks) + '&threshold=' + encodeURIComponent(cfg.threshold);
        if (navigator.share) {
          try {
            await navigator.share({
              title: 'UPI Watch — Open on laptop to finish Gmail setup',
              text: 'Open this link on your laptop/desktop to set up UPI Watch in Google Sheets:',
              url: handoffUrl
            });
            return;
          } catch (e) {}
        }
        try {
          await navigator.clipboard.writeText(handoffUrl);
          showToast('Laptop setup link copied');
        } catch (e) {
          window.location.href =
            'mailto:?subject=' +
            encodeURIComponent('UPI Watch — Open on laptop to finish Gmail setup') +
            '&body=' +
            encodeURIComponent('Open this link on your laptop/desktop browser:\n\n' + handoffUrl);
        }
      });
    }

    const mobileNotice = document.getElementById('mobileSetupNotice');
    const mobile = isMobileDevice();
    if (mobile && mobileNotice) {
      mobileNotice.classList.remove('hidden');
    }

    const params = new URLSearchParams(window.location.search);
    const forcedMode = params.get('mode');
    const hasHashBanks = hydrateNonSensitiveHashConfig();
    if (forcedMode === 'calculator') {
      switchMode('calculator');
    } else if (forcedMode === 'setup' || hasHashBanks) {
      switchMode('setup');
    } else if (mobile) {
      // TRIZ #3 / B16: Mobile visitors land on the Calculator that works 100% natively on phones
      switchMode('calculator');
    }
  }

  /* ------------------------------------------------------------------
   * ONE-STEP-AT-A-TIME FOCUS CARD WIZARD
   * ----------------------------------------------------------------*/
  const visitedSteps = new Set([1]);

  function goToStep(step) {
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

    if (step === 'done') {
      renderDoneSummary();
    }
  }

  function initWizard() {
    document.querySelectorAll('[data-goto]').forEach(function (el) {
      el.addEventListener('click', function () {
        const target = Number(el.dataset.goto);
        if (target > 1 && readSelectedBanks().length === 0) {
          renderConfigSummary();
          showToast('Select at least one bank first');
          return;
        }
        goToStep(target);
      });
    });

    const finishBtn = document.getElementById('finishSetupBtn');
    if (finishBtn) {
      finishBtn.addEventListener('click', function () {
        goToStep('done');
        showToast('Setup checklist complete');
      });
    }
  }

  /* ------------------------------------------------------------------
   * COUNTDOWN + DESKTOP MAC/WINDOWS SHORTCUT ADAPTATION (NO ⌘ ON IPHONE!)
   * ----------------------------------------------------------------*/
  function initHeroAndPlatform() {
    const today = todayIST();
    const hdfcDays = Core.calendarDaysBetweenIST(today, '2027-01-01');
    const iciciDays = Core.calendarDaysBetweenIST(today, '2027-01-07');
    const el = document.getElementById('hdfcCountdown');
    if (el) {
      if (hdfcDays > 0) {
        el.textContent =
          'HDFC ≤₹500 UPI SMS stops in ' +
          hdfcDays +
          (hdfcDays === 1 ? ' day' : ' days') +
          ' (Jan 1) · ICICI Jan 7 · Bank emails stay mandatory';
      } else if (hdfcDays === 0) {
        el.textContent = 'HDFC ≤₹500 UPI SMS stops today (Jan 1) · ICICI Jan 7 · Bank emails stay mandatory';
      } else if (iciciDays > 0) {
        el.textContent =
          'HDFC ≤₹500 UPI SMS stopped · ICICI stops in ' +
          iciciDays +
          (iciciDays === 1 ? ' day' : ' days') +
          ' (Jan 7) · Bank emails stay mandatory';
      } else if (iciciDays === 0) {
        el.textContent = 'HDFC & ICICI ≤₹500 UPI SMS stopped (ICICI today) · Bank emails stay mandatory';
      } else {
        el.textContent = 'HDFC & ICICI ≤₹500 UPI SMS stopped · Bank emails stay mandatory';
      }
    }

    const ua = navigator.userAgent || '';
    const plat = navigator.platform || '';
    const isDesktopMac = /Mac/i.test(plat || ua) && !/iPhone|iPad|iPod|Android/i.test(ua);
    if (isDesktopMac) {
      document.querySelectorAll('.mod-key').forEach(function (k) {
        k.textContent = '⌘';
      });
    }
  }

  /* ------------------------------------------------------------------
   * CONFIG READING, LAZY CODE.GS BUILD & COPY
   * ----------------------------------------------------------------*/
  function readSelectedBanks() {
    return Array.from(document.querySelectorAll('#bankCheckboxes input:checked')).map(function (el) {
      return el.value;
    });
  }

  function readFormConfig() {
    return {
      banks: readSelectedBanks(),
      threshold: document.getElementById('cfgThreshold').value,
      lookback: document.getElementById('cfgLookback').value,
      digestHour: document.getElementById('cfgDigestHour').value,
      poll: document.getElementById('cfgPoll').value,
      ntfy: document.getElementById('cfgNtfy').value,
      ntfyToken: document.getElementById('cfgNtfyToken').value,
      tgToken: document.getElementById('cfgTgToken').value,
      tgChat: document.getElementById('cfgTgChat').value,
      pushSubOnly: document.getElementById('cfgPushSubOnly').checked,
      autoDrafts: document.getElementById('cfgAutoDrafts').checked,
      name: document.getElementById('cfgName').value,
      phone: document.getElementById('cfgPhone').value
    };
  }

  function buildConfiguredCodeGs() {
    return applyConfigToTemplate(window.UPI_WATCH_CODE_GS_TEMPLATE, readFormConfig());
  }

  function formatDigestHourLabel(hour) {
    if (hour < 0) return 'Daily summary off';
    const h12 = hour === 0 ? 12 : hour > 12 ? hour - 12 : hour;
    const ampm = hour < 12 ? 'AM' : 'PM';
    return h12 + ':00 ' + ampm + ' IST';
  }

  function renderConfigSummary() {
    const cfg = readFormConfig();
    const count = cfg.banks.length;
    const bankError = document.getElementById('bankError');
    const step1NextBtn = document.getElementById('step1NextBtn');
    const bankCountEl = document.getElementById('selectedBanksSummary');

    if (bankError) bankError.classList.toggle('hidden', count > 0);
    if (step1NextBtn) step1NextBtn.disabled = count === 0;
    if (bankCountEl) {
      bankCountEl.textContent = count === 0 ? '0 banks selected' : count + (count === 1 ? ' bank' : ' banks') + ' selected';
    }

    const threshNum = Math.max(1, Math.min(100000, Math.round(Number(cfg.threshold) || 500)));
    const pushLabel = document.getElementById('pushSubOnlyLabel');
    if (pushLabel) pushLabel.textContent = 'Push only ≤ ₹' + threshNum;

    const hasPush = Boolean(String(cfg.ntfy || '').trim() || (String(cfg.tgToken || '').trim() && String(cfg.tgChat || '').trim()));
    const codeStats = document.getElementById('codeStats');
    if (codeStats) {
      codeStats.textContent =
        'Prepared for ' +
        (count ? cfg.banks.join(', ') : 'none') +
        ' · ' +
        (hasPush ? 'optional push enabled' : 'zero external servers') +
        ' · RBI complaints are saved as Gmail Drafts and never sent automatically.';
    }
    const auditLine = document.getElementById('permissionAuditLine');
    if (auditLine) {
      auditLine.textContent = hasPush
        ? 'Permission audit: Gmail + Google Sheets + external HTTP push (ntfy/Telegram enabled).'
        : 'Permission audit: Gmail + Google Sheets only · 0 external HTTP (UrlFetchApp) calls.';
    }

    // Only materialize the 2,400-line preview DOM if the user actually opened the drawer!
    const drawer = document.getElementById('sourcePreviewDrawer');
    if (drawer && drawer.open) {
      document.getElementById('codePreview').textContent = buildConfiguredCodeGs().code;
    }
  }

  function renderDoneSummary() {
    const res = buildConfiguredCodeGs();
    const head = document.getElementById('doneHeadline');
    const summary = document.getElementById('doneSummary');
    if (head) {
      head.innerHTML =
        '<strong>Setup checklist complete.</strong> Your script checks Gmail every ' +
        esc(res.poll) +
        ' minutes.';
    }
    if (summary) {
      const digestTxt =
        res.digestHour >= 0
          ? 'emails a ' + formatDigestHourLabel(res.digestHour) + ' summary'
          : 'keeps daily summary emails off (Sheet only)';
      summary.textContent =
        'Once setup finishes running in Apps Script, your Google Sheet logs every UPI payment of ₹' +
        res.threshold +
        ' or less automatically, ' +
        digestTxt +
        ', and places ready-to-review RBI ₹100/day complaint letters in your Gmail Drafts whenever a failed refund is delayed.';
    }
  }

  let copyResetTimer = null;
  async function copyCodeToClipboard(btnEl) {
    if (readSelectedBanks().length === 0) {
      showToast('Select at least one bank in Step 1');
      return;
    }
    const code = buildConfiguredCodeGs().code;
    try {
      await navigator.clipboard.writeText(code);
      showToast('Copied Code.gs');
      const nextBtn = document.getElementById('step2NextBtn');
      if (nextBtn) nextBtn.classList.add('pill-primary');
      if (btnEl) {
        const orig = btnEl.dataset.origLabel || 'Copy script (Code.gs)';
        btnEl.textContent = 'Copied ✓';
        btnEl.classList.remove('pill-primary');
        btnEl.classList.add('pill-sage');
        clearTimeout(copyResetTimer);
        copyResetTimer = setTimeout(function () {
          btnEl.textContent = orig;
          btnEl.classList.remove('pill-sage');
          btnEl.classList.add('pill-primary');
        }, 2800);
      }
    } catch (e) {
      showToast('Open the source drawer below to copy manually');
    }
  }

  function generateRandomNtfyTopic() {
    const bytes = new Uint8Array(12);
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
      hex += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    }
    return 'upi-watch-' + hex;
  }

  function initConfigAndCopy() {
    document
      .querySelectorAll(
        '#bankCheckboxes input, #cfgThreshold, #cfgLookback, #cfgDigestHour, #cfgPoll, #cfgNtfy, #cfgNtfyToken, #cfgTgToken, #cfgTgChat, #cfgPushSubOnly, #cfgAutoDrafts, #cfgName, #cfgPhone'
      )
      .forEach(function (el) {
        const onChange = function () {
          if (el.id === 'cfgName') document.getElementById('calcName').value = el.value;
          if (el.id === 'cfgPhone') document.getElementById('calcPhone').value = el.value;
          renderConfigSummary();
          if (el.id === 'cfgName' || el.id === 'cfgPhone') renderCalculator();
        };
        el.addEventListener('input', onChange);
        el.addEventListener('change', onChange);
      });

    const sourceDrawer = document.getElementById('sourcePreviewDrawer');
    if (sourceDrawer) {
      sourceDrawer.addEventListener('toggle', function () {
        if (sourceDrawer.open) {
          document.getElementById('codePreview').textContent = buildConfiguredCodeGs().code;
        }
      });
    }

    const genBtn = document.getElementById('genNtfyTopicBtn');
    if (genBtn) {
      genBtn.addEventListener('click', function () {
        const topic = generateRandomNtfyTopic();
        document.getElementById('cfgNtfy').value = topic;
        renderConfigSummary();
        showToast('Generated private topic');
      });
    }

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
   * SAMPLE SHEET PREVIEW (DERIVED DYNAMICALLY FROM ANALYSIS.CLAIMS)
   * ----------------------------------------------------------------*/
  function renderSampleSheetPreview() {
    const tbody = document.getElementById('sampleSheetBody');
    if (!tbody || !DemoFixtures) return;
    const today = todayIST();
    const demoTxns = DemoFixtures.getDemoEmails(Core, today)
      .map(function (e) {
        return Core.parseUpiEmail(e, { subSmsThreshold: 500, allowUnverifiedSender: false });
      })
      .filter(Boolean);
    const analysis = Core.analyzeTransactions(demoTxns, { asOfDateIST: today });
    const claimByMsgId = new Map();
    analysis.claims.forEach(function (c) {
      if (c.messageId) claimByMsgId.set(c.messageId, c);
    });

    const rows = analysis.transactions
      .filter(function (t) {
        return t.type === 'DEBIT' || t.type === 'FAILED';
      })
      .sort(function (a, b) {
        return (b.timestampMs || 0) - (a.timestampMs || 0);
      });

    tbody.innerHTML = rows
      .map(function (t) {
        const claim = claimByMsgId.get(t.messageId);
        let signal = t.isSub500 ? 'Sub-₹500 logged' : 'Logged';
        if (claim && claim.status === 'CLAIM_DUE_LATE_REVERSAL') {
          signal = Core.formatINR(claim.compensationDue) + ' RBI draft ready';
        } else if (claim && claim.status === 'OVERDUE_UNREVERSED') {
          signal = Core.formatINR(claim.compensationDue) + ' overdue draft';
        } else if (claim && claim.status === 'REVERSED_ON_TIME') {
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
   * CONVERSATIONAL RBI ₹100/DAY CALCULATOR (FIXED PRESETS, VALIDATION & MAIL)
   * ----------------------------------------------------------------*/
  function renderCalculator() {
    const today = todayIST();
    const bankId = document.getElementById('calcBank').value;
    const category = document.getElementById('calcCategory').value;
    const txnDateIST = document.getElementById('calcTxnDate').value.trim();
    const stillPending = document.getElementById('calcStillPending').checked;
    const revDateInput = document.getElementById('calcRevDate');
    const revPhrase = document.getElementById('calcRevPhrase');
    const revDateVal = stillPending ? '' : revDateInput.value.trim();
    const amountRaw = parseFloat(document.getElementById('calcAmount').value);
    const utr = document.getElementById('calcUtr').value.trim();
    const errEl = document.getElementById('calcError');
    const amountOut = document.getElementById('calcAmountOut');
    const ruleLine = document.getElementById('calcRuleLine');

    if (revPhrase) revPhrase.classList.toggle('hidden', stillPending);
    revDateInput.disabled = stillPending;

    // Input validation (N4)
    let validationErr = '';
    if (!isFinite(amountRaw) || amountRaw <= 0) {
      validationErr = 'Enter a failed payment amount greater than ₹0.';
    } else if (!txnDateIST) {
      validationErr = 'Select the date your UPI payment failed.';
    } else if (Core.calendarDaysBetweenIST(txnDateIST, today) < 0) {
      validationErr = 'Failed payment date cannot be in the future.';
    } else if (revDateVal && Core.calendarDaysBetweenIST(txnDateIST, revDateVal) < 0) {
      validationErr = 'Reversal date cannot be earlier than the failed payment date.';
    }

    if (validationErr) {
      errEl.textContent = validationErr;
      errEl.classList.remove('hidden');
      amountOut.textContent = '—';
      amountOut.classList.remove('is-due', 'is-clear');
      ruleLine.textContent = validationErr;
      return;
    }

    const calc = Core.calculateRbiClaim({
      txnDateIST: txnDateIST,
      category: category,
      reversalDateIST: revDateVal || null,
      asOfDateIST: today,
      suoMotuPaid: false
    });
    if (!calc) {
      errEl.textContent = 'Check that both dates are valid calendar dates.';
      errEl.classList.remove('hidden');
      amountOut.textContent = '—';
      return;
    }
    errEl.classList.add('hidden');

    const bank = Core.BANKS[bankId] || Core.BANKS.OTHER;
    amountOut.textContent = Core.formatINR(calc.compensationDue);
    amountOut.classList.toggle('is-due', calc.compensationDue > 0);
    amountOut.classList.toggle('is-clear', calc.compensationDue === 0);

    const ruleSummary = category === 'P2M' ? '5-day merchant limit' : '1-day person limit';
    ruleLine.textContent =
      calc.delayDays > 0
        ? calc.delayDays + (calc.delayDays === 1 ? ' day' : ' days') + ' past ' + calc.deadlineIST + ' (' + ruleSummary + ') · owed automatically'
        : 'Within RBI ' + ruleSummary + ' (' + calc.deadlineIST + ')';

    const draft = Core.buildRbiClaimDraft(
      Object.assign(
        {
          bankId: bankId,
          bankName: bank.name,
          amount: amountRaw,
          utr: utr,
          accountLast4: '',
          vpa: '',
          counterparty: ''
        },
        calc
      ),
      {
        customerName: document.getElementById('calcName').value.trim() || document.getElementById('cfgName').value.trim(),
        registeredMobile: document.getElementById('calcPhone').value.trim() || document.getElementById('cfgPhone').value.trim()
      }
    );

    const recipient = draft.to || '';
    document.getElementById('draftTo').value = recipient || '[Enter your bank Nodal Officer email]';
    document.getElementById('draftSubject').value = draft.subject;
    document.getElementById('draftBody').value = draft.body;

    // M12: Gmail Web compose URL + RFC 6068 compliant mailto (NEVER encode '@' as %40, bound URI <= 1,800 chars)
    const gmailBtn = document.getElementById('gmailDraftBtn');
    const mailtoBtn = document.getElementById('mailtoDraftBtn');
    const shortBody =
      draft.body.length > 900
        ? draft.body.slice(0, 860) + '\n\n[Tip: Click "Copy complaint email" on UPI Watch for the full regulatory letter.]'
        : draft.body;

    if (gmailBtn) {
      gmailBtn.href =
        'https://mail.google.com/mail/?view=cm&fs=1' +
        (recipient ? '&to=' + encodeURIComponent(recipient) : '') +
        '&su=' + encodeURIComponent(draft.subject) +
        '&body=' + encodeURIComponent(shortBody);
    }

    if (mailtoBtn) {
      // RFC 6068: keep '@' unencoded in mailto: address; cap encoded body to stay under Windows 2,083-char limit
      const cleanRecipient = recipient.replace(/[^\w.+@-]/g, '');
      const fullMailto =
        'mailto:' + cleanRecipient + '?subject=' + encodeURIComponent(draft.subject) + '&body=' + encodeURIComponent(draft.body);
      mailtoBtn.href =
        fullMailto.length <= 1850
          ? fullMailto
          : 'mailto:' + cleanRecipient + '?subject=' + encodeURIComponent(draft.subject) + '&body=' + encodeURIComponent(shortBody);
    }
  }

  function initCalculator() {
    const today = todayIST();
    // B17: Default matches "Person · 4d late" -> T-6 to T-1 = 4 days past T+1 = ₹400
    document.getElementById('calcTxnDate').value = Core.addCalendarDaysIST(today, -6);
    document.getElementById('calcRevDate').value = Core.addCalendarDaysIST(today, -1);

    ['calcBank', 'calcCategory', 'calcTxnDate', 'calcRevDate', 'calcStillPending', 'calcAmount', 'calcUtr', 'calcName', 'calcPhone'].forEach(
      function (id) {
        const el = document.getElementById(id);
        const handler = function () {
          if (id === 'calcName') document.getElementById('cfgName').value = el.value;
          if (id === 'calcPhone') document.getElementById('cfgPhone').value = el.value;
          renderCalculator();
        };
        el.addEventListener('input', handler);
        el.addEventListener('change', handler);
      }
    );

    document.querySelectorAll('.scenario-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const now = todayIST();
        const s = btn.dataset.scenario;
        if (s === 'p2pLate') {
          document.getElementById('calcBank').value = 'HDFC';
          document.getElementById('calcCategory').value = 'P2P';
          document.getElementById('calcStillPending').checked = false;
          document.getElementById('calcTxnDate').value = Core.addCalendarDaysIST(now, -6);
          document.getElementById('calcRevDate').value = Core.addCalendarDaysIST(now, -1);
          document.getElementById('calcAmount').value = '480';
        } else if (s === 'p2mPending') {
          document.getElementById('calcBank').value = 'ICICI';
          document.getElementById('calcCategory').value = 'P2M';
          document.getElementById('calcStillPending').checked = true;
          document.getElementById('calcTxnDate').value = Core.addCalendarDaysIST(now, -8);
          document.getElementById('calcRevDate').value = '';
          document.getElementById('calcAmount').value = '1250';
        } else if (s === 'onTime') {
          document.getElementById('calcBank').value = 'HDFC';
          document.getElementById('calcCategory').value = 'P2P';
          document.getElementById('calcStillPending').checked = false;
          document.getElementById('calcTxnDate').value = Core.addCalendarDaysIST(now, -2);
          document.getElementById('calcRevDate').value = Core.addCalendarDaysIST(now, -1);
          document.getElementById('calcAmount').value = '150';
        }
        renderCalculator();
      });
    });

    document.getElementById('copyDraftBtn').addEventListener('click', async function () {
      const toLine = document.getElementById('draftTo').value;
      const text =
        'To: ' + toLine +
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
   * OFFLINE PARSER CHECK + ZERO-PII REDACTED SAMPLE COPIER
   * ----------------------------------------------------------------*/
  function runOfflineParse() {
    const from = document.getElementById('pasteFrom').value.trim();
    const body = document.getElementById('pasteBody').value.trim();
    const threshold = Math.max(1, Math.min(100000, Math.round(Number(document.getElementById('cfgThreshold').value) || 500)));

    const bankCheck = Core.detectBank(from, 'Bank UPI Alert', body, !from);
    const parsed = Core.parseUpiEmail(
      {
        messageId: 'test-' + Date.now(),
        from: from,
        subject: 'Bank UPI Alert',
        body: body,
        date: new Date().toISOString()
      },
      { subSmsThreshold: threshold, allowUnverifiedSender: !from }
    );

    const box = document.getElementById('parsedPreview');
    box.classList.remove('hidden', 'is-ok', 'is-err');

    if (!parsed) {
      box.classList.add('is-err');
      if (from && !bankCheck.senderVerified) {
        box.textContent = 'Blocked — sender domain does not match an official bank alert domain.';
      } else {
        box.textContent =
          'Not recognized as a UPI transaction — check that the text includes Rs./INR/₹, UPI/UPI ID (or 12-digit Ref), and debit/credit wording (OTPs & non-debit declines are ignored).';
      }
      return;
    }

    box.classList.add('is-ok');
    box.innerHTML =
      'Recognized (' + esc(parsed.bankName) + ') · ' +
      esc(parsed.type) + ' ' + esc(Core.formatINR(parsed.amount)) +
      (parsed.isSub500 ? ' (≤ ₹' + esc(threshold) + ')' : '') +
      ' · ' + esc(parsed.category) +
      ' · ' + esc(parsed.counterparty) +
      (parsed.utr ? ' · UTR <code>' + esc(parsed.utr) + '</code>' : '');
  }

  function initOfflineTester() {
    const presets = buildDynamicEmailPresets();
    document.getElementById('pasteFrom').value = presets.hdfcClassic.from;
    document.getElementById('pasteBody').value = presets.hdfcClassic.body;

    document.querySelectorAll('.preset-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const fresh = buildDynamicEmailPresets();
        const p = fresh[btn.dataset.preset];
        if (!p) return;
        document.getElementById('pasteFrom').value = p.from;
        document.getElementById('pasteBody').value = p.body;
        runOfflineParse();
      });
    });
    document.getElementById('testParseBtn').addEventListener('click', runOfflineParse);

    const redactBtn = document.getElementById('copyRedactedBtn');
    if (redactBtn) {
      redactBtn.addEventListener('click', async function () {
        const sample =
          'From: ' + document.getElementById('pasteFrom').value.trim() +
          '\n\n' + Core.redactSampleEmail(document.getElementById('pasteBody').value);
        try {
          await navigator.clipboard.writeText(sample);
          showToast('Copied redacted sample (check before posting)');
        } catch (e) {
          showToast('Could not copy redacted sample');
        }
      });
    }
  }

  // Expose pure helpers for unit testing without brittle regex extraction
  window.UpiWatchAppHelpers = {
    parseTweetUrl: parseTweetUrl,
    isAllowedGateAuthor: isAllowedGateAuthor,
    applyConfigToTemplate: applyConfigToTemplate
  };

  // Boot
  initTweetGate();
  initModeSwitch();
  initWizard();
  initHeroAndPlatform();
  initConfigAndCopy();
  renderConfigSummary();
  renderSampleSheetPreview();
  initCalculator();
  renderCalculator();
  initOfflineTester();
})();
