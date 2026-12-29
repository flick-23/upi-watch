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

if (typeof module !== 'undefined' && module.exports) {
  module.exports = UpiWatchCore;
}
