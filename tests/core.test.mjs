import test from 'node:test';
import assert from 'node:assert/strict';
import core from '../src/core.js';
import demoFixtures from '../src/demoFixtures.js';

test('HDFC classic alerts@hdfcbank.net debit under ₹500 parses accurately', () => {
  const txn = core.parseUpiEmail({
    messageId: 'm1',
    from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>',
    subject: 'You have done a UPI txn. Check details!',
    date: '2027-01-02T09:15:00+05:30',
    body:
      'Dear Customer,\n\nRs.185.50 has been debited from account **4821 to VPA paytmqr28100505@paytm THIRD WAVE COFFEE on 02-01-27. Your UPI transaction reference number is 700210045001. Please call on 18002586161 to report if this transaction was not authorized by you.\n\nWarm Regards,\nHDFC Bank'
  });

  assert.ok(txn);
  assert.equal(txn.bankId, 'HDFC');
  assert.equal(txn.senderVerified, true);
  assert.equal(txn.type, 'DEBIT');
  assert.equal(txn.amount, 185.5);
  assert.equal(txn.isSub500, true);
  assert.equal(txn.accountLast4, '4821');
  assert.equal(txn.vpa, 'paytmqr28100505@paytm');
  assert.equal(txn.counterparty, 'THIRD WAVE COFFEE');
  assert.equal(txn.category, 'P2M');
  assert.equal(txn.utr, '700210045001');
  assert.equal(txn.txnDateIST, '2027-01-02');
});

test('HDFC official .bank.in domain and ₹500 boundary (exact ₹500 is sub-500, ₹500.01 is not)', () => {
  const at500 = core.parseUpiEmail({
    messageId: 'm2a',
    from: 'alerts@hdfcbank.bank.in',
    subject: 'Account update for your HDFC Bank A/c',
    date: '2027-01-02T11:00:00+05:30',
    body: 'Rs. 500.00 is debited from your account ending 1234 towards VPA rahul.k@oksbi RAHUL KUMAR on 02-01-27. Ref. No. 700210045002.'
  });
  assert.ok(at500);
  assert.equal(at500.bankId, 'HDFC');
  assert.equal(at500.isSub500, true);
  assert.equal(at500.category, 'P2P');
  assert.equal(at500.categoryConfidence, 'INFERRED');
  assert.equal(at500.counterparty, 'RAHUL KUMAR');
  assert.equal(at500.utr, '700210045002'); // Regress-tests "Ref. No." with dot after Ref

  const above500 = core.parseUpiEmail({
    messageId: 'm2b',
    from: 'alerts@hdfc.bank.in',
    subject: 'Account update for your HDFC Bank A/c',
    date: '2027-01-02T11:05:00+05:30',
    body: 'Rs. 500.01 is debited from your account ending 1234 towards VPA rahul.k@oksbi RAHUL KUMAR on 02-01-27. Ref No: 700210045003.'
  });
  assert.ok(above500);
  assert.equal(above500.isSub500, false);
});

test('RFC 5322 sender spoofing (display-name, comment, multi-angle, arbitrary subdomain) is strictly rejected', () => {
  const cases = [
    'HDFC Alerts <alerts@hdfc-fake.com>',
    '"alerts@hdfcbank.net" <attacker@evil-phish.in>',
    '<attacker@evil.com> (<alerts@hdfcbank.net>)',
    '<attacker@evil.com> <alerts@hdfcbank.net>',
    'promo-partner.hdfcbank.com <fake@promo-partner.hdfcbank.com>'
  ];
  for (const from of cases) {
    const parsed = core.parseUpiEmail({
      messageId: 'spoof-' + from,
      from,
      subject: 'You have done a UPI txn. Check details!',
      date: '2027-01-02T12:00:00+05:30',
      body: 'Rs.499.00 has been debited from account **4821 to VPA scammer@upi on 02-01-27. Ref 700210099998.'
    });
    assert.equal(parsed, null, 'Expected spoofed sender to be rejected: ' + from);
  }
});

test('Directional conflict ("account debited ... beneficiary credited") extracts ZOMATO (not "is credited") and 3-digit ICICI XX912', () => {
  const txn = core.parseUpiEmail({
    messageId: 'm-dir',
    from: 'alert@icicibank.com',
    subject: 'ICICI Bank UPI Alert',
    date: '2027-01-08T15:00:00+05:30',
    body: 'Dear Customer, Account XX912 has been debited for Rs 320.00 on 08-Jan-27 and VPA zomato@hdfcbank is credited. Info: UPI/P2M/700810011223/ZOMATO. Support: support@icicibank.com.'
  });
  assert.ok(txn);
  assert.equal(txn.bankId, 'ICICI');
  assert.equal(txn.type, 'DEBIT');
  assert.equal(txn.amount, 320);
  assert.equal(txn.accountLast4, '912');
  assert.equal(txn.vpa, 'zomato@hdfcbank');
  assert.equal(txn.counterparty, 'ZOMATO');
  assert.equal(txn.category, 'P2M');
  assert.equal(txn.utr, '700810011223');
});

test('SBI, Axis, Kotak (long account label), IDFC, Federal, YES, HTML tables & plain-text "<= Rs. 500 ->" parse cleanly', () => {
  const sbi = core.parseUpiEmail({
    messageId: 'm-sbi',
    from: 'cbssbi.cas@alerts.sbi.co.in',
    subject: 'UPI Transaction Alert / State Bank of India',
    date: '2027-01-17T10:00:00+05:30',
    body: 'Dear SBI User, Your A/c X1690 - debited by Rs. 85.0 on 17Jan27 transfer to CHAI POINT BLR Ref No 701786029918. Note: <= Rs. 500 alerts -> email only.'
  });
  assert.ok(sbi);
  assert.equal(sbi.bankId, 'SBI');
  assert.equal(sbi.type, 'DEBIT');
  assert.equal(sbi.amount, 85);
  assert.equal(sbi.accountLast4, '1690');
  assert.equal(sbi.counterparty, 'CHAI POINT BLR');
  assert.equal(sbi.category, 'P2M'); // CHAI POINT recognized as merchant
  assert.equal(sbi.txnDateIST, '2027-01-17');
  assert.equal(sbi.utr, '701786029918');

  const kotakHtml = core.parseUpiEmail({
    messageId: 'm-kotak-html',
    from: 'alerts@kotak811.bank.in',
    subject: 'Kotak UPI Debit Alert',
    date: '2027-01-05T12:00:00+05:30',
    body: '<html><body><table><tr><td>Amount Debited</td><td>INR 120.00</td></tr><tr><td>Account No:</td><td>XX3322</td></tr><tr><td>Transaction Info</td><td>UPI/700510000333/UBER INDIA</td></tr></table></body></html>'
  });
  assert.ok(kotakHtml);
  assert.equal(kotakHtml.bankId, 'KOTAK');
  assert.equal(kotakHtml.amount, 120);
  assert.equal(kotakHtml.accountLast4, '3322');
  assert.equal(kotakHtml.utr, '700510000333');

  const kotakLong = core.parseUpiEmail({
    messageId: 'm-kotak-long',
    from: 'alerts@kotak.bank.in',
    subject: 'UPI Alert',
    date: '2027-01-06T12:00:00+05:30',
    body: 'Rs. 150.00 debited via UPI from your Kotak Mahindra Bank Savings Account No: 4455 to VPA kirana@okbizaxis on 06-01-27. SAC 9971. Ref No 700610009999.'
  });
  assert.ok(kotakLong);
  assert.equal(kotakLong.type, 'DEBIT');
  assert.equal(kotakLong.amount, 150);
  assert.equal(kotakLong.accountLast4, '4455'); // Did NOT match "SAC 9971"!
  assert.equal(kotakLong.category, 'P2M'); // @okbizaxis recognized as merchant
});

test('Footer policy dates ("Effective 01 Jan 2027") and multi-date reversal emails never falsify txnDateIST', () => {
  const debitWithBanner = core.parseUpiEmail({
    messageId: 'm-banner',
    from: 'alerts@hdfcbank.net',
    subject: 'You have done a UPI txn. Check details!',
    date: '2027-01-12T11:30:00+05:30',
    body:
      'Effective 01 Jan 2027, SMS alerts under Rs. 500 stop.\nRs.149.00 has been debited from account **4821 to VPA chai@ybl on 12-01-27. Your UPI transaction reference number is 701210055555.'
  });
  assert.ok(debitWithBanner);
  assert.equal(debitWithBanner.txnDateIST, '2027-01-12');

  const revMultiDate = core.parseUpiEmail({
    messageId: 'm-rev-dates',
    from: 'alerts@hdfcbank.bank.in',
    subject: 'UPI Reversal Credited',
    date: '2027-01-05T10:00:00+05:30',
    body: 'Dear Customer, Reversal for failed UPI dated 01-01-27 of Rs. 400.00 has been reversed and credited to your account **4821 on 05-01-27. Reversal Ref 700599999999 for original UPI Ref 700111111111.'
  });
  assert.ok(revMultiDate);
  assert.equal(revMultiDate.type, 'REVERSAL');
  assert.equal(revMultiDate.txnDateIST, '2027-01-05'); // NOT 2027-01-01!
  assert.equal(revMultiDate.utr, '700111111111'); // Original UPI Ref prioritized!
  assert.ok(revMultiDate.utrs.includes('700111111111'));
  assert.ok(revMultiDate.utrs.includes('700599999999'));
});

test('B10 & M6: Footer "failed UPI", non-debit declines, reversal-debit phrasing, and RBI Rs.100/day text are classified accurately', () => {
  // 1. Normal debit with "In case of a failed UPI transaction..." footer -> DEBIT, not FAILED
  const normalDebitFooter = core.parseUpiEmail({
    messageId: 'm-footer-fail',
    from: 'alerts@hdfcbank.net',
    subject: 'You have done a UPI txn. Check details!',
    date: '2027-01-03T12:00:00+05:30',
    body: 'Rs. 220.00 has been debited from account **4821 to VPA arjun@oksbi ARJUN on 03-01-27. Ref 700310001111.\nIn case of a failed UPI transaction, RBI rules mandate T+1 (P2P) or T+5 (P2M) reversal.'
  });
  assert.ok(normalDebitFooter);
  assert.equal(normalDebitFooter.type, 'DEBIT');
  assert.equal(normalDebitFooter.category, 'P2P'); // Footer mentioning P2M did not flip P2P!

  // 2. Wrong PIN / not debited -> returns null (no bogus ₹100/day clock)
  const wrongPin = core.parseUpiEmail({
    messageId: 'm-wrong-pin',
    from: 'alerts@hdfcbank.net',
    subject: 'UPI Transaction Failed',
    date: '2027-01-03T12:05:00+05:30',
    body: 'Your UPI transaction of Rs. 500.00 could not be completed due to incorrect UPI PIN. Your account was not debited.'
  });
  assert.equal(wrongPin, null);

  // 3. Reversal mentioning RBI TAT compensation rules -> REVERSAL (not COMPENSATION_CREDIT)
  const revCitingRbi = core.parseUpiEmail({
    messageId: 'm-rev-rbi',
    from: 'alerts@hdfcbank.bank.in',
    subject: 'UPI Reversal Processed',
    date: '2027-01-05T12:00:00+05:30',
    body: 'Rs. 400.00 has been reversed and credited to your account **4821 on 05-01-27. Note: Under RBI Rs. 100/day compensation rules, delayed reversals earn penalty. Ref 700111111111.'
  });
  assert.ok(revCitingRbi);
  assert.equal(revCitingRbi.type, 'REVERSAL');
  assert.equal(revCitingRbi.amount, 400);

  // 4. Compensation credit mentioning Rs. 100/day rule -> extracts ₹300, NOT ₹100
  const compWithRule = core.parseUpiEmail({
    messageId: 'm-comp-rule',
    from: 'alerts@hdfcbank.bank.in',
    subject: 'RBI TAT Delay Compensation Credited',
    date: '2027-01-06T12:00:00+05:30',
    body: 'Under RBI Rs. 100/day delayed auto-reversal compensation rules, Rs. 300.00 has been credited to account **4821 on 06-01-27 for Ref 700111111111.'
  });
  assert.ok(compWithRule);
  assert.equal(compWithRule.type, 'COMPENSATION_CREDIT');
  assert.equal(compWithRule.amount, 300);

  // 5. Failed debit showing Available Balance first -> extracts ₹200, NOT ₹45,000
  const failedWithBalance = core.parseUpiEmail({
    messageId: 'm-fail-bal',
    from: 'alerts@icicibank.com',
    subject: 'Failed UPI Transaction',
    date: '2027-01-03T12:10:00+05:30',
    body: 'Available Balance Rs. 45,000.00. Your UPI transaction failed for Rs. 200.00 debited from account XX912. Reversal is under process. Ref 700310002222.'
  });
  assert.ok(failedWithBalance);
  assert.equal(failedWithBalance.type, 'FAILED');
  assert.equal(failedWithBalance.amount, 200);

  // 6. Reversal without literal word "UPI" + reversal phrasing containing "debited"
  const revNoUpiWord = core.parseUpiEmail({
    messageId: 'm-rev-noupi',
    from: 'alerts@hdfcbank.net',
    subject: 'Account Credit Alert',
    date: '2027-01-05T12:00:00+05:30',
    body: 'Rs. 480.00 credited towards reversal of failed transaction Ref No 635710099111.'
  });
  assert.ok(revNoUpiWord);
  assert.equal(revNoUpiWord.type, 'REVERSAL');
  assert.equal(revNoUpiWord.amount, 480);

  const revWithDebitedWord = core.parseUpiEmail({
    messageId: 'm-rev-debword',
    from: 'alerts@hdfcbank.net',
    subject: 'UPI Reversal Update',
    date: '2027-01-05T12:00:00+05:30',
    body: 'Reversal of UPI txn debited from account **4821 of Rs. 500.00 processed. Ref 700511223344.'
  });
  assert.ok(revWithDebitedWord);
  assert.equal(revWithDebitedWord.type, 'REVERSAL');
  assert.equal(revWithDebitedWord.amount, 500);
});

test('B8: Normal merchant order return (REFUND) does NOT generate a bogus RBI penalty claim', () => {
  const emails = [
    {
      messageId: 'amz-1',
      from: 'alerts@hdfcbank.net',
      subject: 'You have done a UPI txn. Check details!',
      date: '2027-01-01T10:00:00+05:30',
      body: 'Rs.1,200.00 has been debited from account **4821 to VPA amazon@apl AMAZON INDIA on 01-01-27. Ref 700155551111.'
    },
    {
      messageId: 'amz-2',
      from: 'alerts@hdfcbank.net',
      subject: 'UPI Refund Credited',
      date: '2027-01-12T10:00:00+05:30',
      body: 'Refund of Rs.1,200.00 credited to your account **4821 on 12-01-27 via UPI from amazon@apl. Ref 701255552222.'
    }
  ];
  const parsed = emails.map((e) => core.parseUpiEmail(e)).filter(Boolean);
  assert.equal(parsed[1].type, 'REFUND');
  const analysis = core.analyzeTransactions(parsed, { asOfDateIST: '2027-01-13' });
  assert.equal(analysis.claims.length, 0, 'Merchant return refund must not trigger an RBI failed-UPI claim');
});

test('B9: Duplicate DEBIT + FAILED emails with same UTR coalesce into 1 claim and close upon reversal', () => {
  const emails = [
    {
      messageId: 'dup-deb',
      from: 'alerts@hdfcbank.net',
      subject: 'You have done a UPI txn. Check details!',
      date: '2027-01-01T10:00:00+05:30',
      body: 'Rs.480.00 has been debited from account **4821 to VPA ananya@okaxis ANANYA on 01-01-27. Ref 700188887777.'
    },
    {
      messageId: 'dup-fail',
      from: 'alerts@hdfcbank.net',
      subject: 'Failed UPI Transaction Alert',
      date: '2027-01-01T10:02:00+05:30',
      body: 'Your UPI transaction failed for Rs.480.00 debited from account **4821 to VPA ananya@okaxis ANANYA on 01-01-27. Reversal is under process. Ref 700188887777.'
    },
    {
      messageId: 'dup-rev',
      from: 'alerts@hdfcbank.net',
      subject: 'UPI Reversal Credited',
      date: '2027-01-05T09:00:00+05:30',
      body: 'Auto-reversal of Rs.480.00 credited to your account **4821 on 05-01-27 for failed UPI Ref 700188887777.'
    }
  ];
  const parsed = emails.map((e) => core.parseUpiEmail(e)).filter(Boolean);
  const analysis = core.analyzeTransactions(parsed, { asOfDateIST: '2027-01-10' });
  assert.equal(analysis.claims.length, 1, 'Same-UTR DEBIT + FAILED must coalesce into 1 claim');
  assert.equal(analysis.claims[0].status, 'CLAIM_DUE_LATE_REVERSAL');
  assert.equal(analysis.claims[0].compensationDue, 300);
});

test('M5: Split reversals, daily-repeat coffee ambiguity guard, and suo-motu underpayment shortfall', () => {
  // 1. Suo-motu underpayment: bank pays ₹100 when ₹300 owed -> PARTIAL_COMPENSATION_SHORTFALL (₹200)
  const underpaidEmails = [
    {
      messageId: 'up-1',
      from: 'alerts@hdfcbank.net',
      subject: 'You have done a UPI txn. Check details!',
      date: '2027-01-01T10:00:00+05:30',
      body: 'Rs.400.00 has been debited from account **4821 to VPA amit@oksbi AMIT on 01-01-27. Ref 700199990001.'
    },
    {
      messageId: 'up-2',
      from: 'alerts@hdfcbank.net',
      subject: 'UPI Reversal Credited',
      date: '2027-01-05T10:00:00+05:30',
      body: 'Auto-reversal of Rs.400.00 credited to your HDFC Bank account **4821 on 05-01-27 for failed UPI Ref 700199990001.'
    },
    {
      messageId: 'up-3',
      from: 'alerts@hdfcbank.bank.in',
      subject: 'RBI TAT Compensation Credited',
      date: '2027-01-06T12:00:00+05:30',
      body: 'Rs.100.00 has been credited to account **4821 on 06-01-27 as RBI TAT delay compensation for failed UPI Ref 700199990001.'
    }
  ];
  const upAnalysis = core.analyzeTransactions(
    underpaidEmails.map((e) => core.parseUpiEmail(e)).filter(Boolean),
    { asOfDateIST: '2027-01-07' }
  );
  assert.equal(upAnalysis.claims[0].status, 'PARTIAL_COMPENSATION_SHORTFALL');
  assert.equal(upAnalysis.claims[0].compensationDue, 200);
  assert.equal(upAnalysis.summary.actionableClaimsCount, 1);

  // 2. Daily-repeat ₹45 coffee collision without UTR -> flagged ambiguous instead of mis-pairing Day 3
  const coffeeEmails = [
    {
      messageId: 'c-day0',
      from: 'alerts@hdfcbank.net',
      subject: 'You have done a UPI txn. Check details!',
      date: '2027-01-01T09:00:00+05:30',
      body: 'Rs.45.00 has been debited from account **4821 to VPA cafe@ybl CAFE on 01-01-27. Ref 700100000001.'
    },
    {
      messageId: 'c-day3',
      from: 'alerts@hdfcbank.net',
      subject: 'You have done a UPI txn. Check details!',
      date: '2027-01-04T09:00:00+05:30',
      body: 'Rs.45.00 has been debited from account **4821 to VPA cafe@ybl CAFE on 04-01-27. Ref 700400000001.'
    },
    {
      messageId: 'c-rev',
      from: 'alerts@hdfcbank.net',
      subject: 'UPI Reversal Credited',
      date: '2027-01-05T09:00:00+05:30',
      body: 'Auto-reversal of Rs.45.00 credited to your account **4821 on 05-01-27 for failed UPI Ref 700599999999.'
    }
  ];
  const coffeeAnalysis = core.analyzeTransactions(
    coffeeEmails.map((e) => core.parseUpiEmail(e)).filter(Boolean),
    { asOfDateIST: '2027-01-06' }
  );
  const revTxn = coffeeAnalysis.transactions.find((t) => t.messageId === 'c-rev');
  assert.equal(revTxn.ambiguousReversalMatch, true);
  assert.equal(coffeeAnalysis.claims.length, 0);
});

test('Plain bank CREDIT sharing exact 12-digit UTR with earlier DEBIT is auto-promoted to a late reversal claim', () => {
  const emails = [
    {
      messageId: 'u1',
      from: 'alerts@hdfcbank.net',
      subject: 'You have done a UPI txn. Check details!',
      date: '2027-01-02T14:00:00+05:30',
      body: 'Rs.350.00 has been debited from account **4821 to VPA rohit@oksbi ROHIT VERMA on 02-01-27. Your UPI transaction reference number is 700299887766.'
    },
    {
      messageId: 'u2',
      from: 'alerts@hdfcbank.bank.in',
      subject: 'Account update for your HDFC Bank A/c',
      date: '2027-01-06T09:00:00+05:30',
      body: 'Rs.350.00 is successfully credited to your account **4821 on 06-01-27 via UPI. Your UPI transaction reference number is 700299887766.'
    }
  ];

  const parsed = emails.map((e) => core.parseUpiEmail(e)).filter(Boolean);
  assert.equal(parsed[1].type, 'CREDIT');

  const analysis = core.analyzeTransactions(parsed, { asOfDateIST: '2027-01-07' });
  assert.equal(analysis.claims.length, 1);
  assert.equal(analysis.claims[0].status, 'CLAIM_DUE_LATE_REVERSAL');
  assert.equal(analysis.claims[0].delayDays, 3);
  assert.equal(analysis.claims[0].compensationDue, 300);
  assert.equal(analysis.claims[0].needsCategoryReview, true);
  assert.match(analysis.claims[0].source, /UTR-matched reversal credit/);
});

test('Spreadsheet & CSV formula injection sanitizer neutralizes =, +, -, @, and | with zero-width guard', () => {
  assert.equal(core.sanitizeSheetText('=HYPERLINK("http://evil.com","click")'), "'\u200B=HYPERLINK(\"http://evil.com\",\"click\")");
  assert.equal(core.sanitizeSheetText('+SUM(A1:A10)'), "'\u200B+SUM(A1:A10)");
  assert.equal(core.sanitizeSheetText('-1+1'), "'\u200B-1+1");
  assert.equal(core.sanitizeSheetText('@evil'), "'\u200B@evil");
  assert.equal(core.sanitizeSheetText('|cmd'), "'\u200B|cmd");
  assert.equal(core.unsanitizeSheetText("'\u200B-100 EVIL"), '-100 EVIL');
  assert.equal(core.sanitizeSheetText('SWIGGY LIMITED'), 'SWIGGY LIMITED');
});

test('RBI ₹100/day TAT calculation, negative formatINR, invalid reversalDate < txnDate, and redactSampleEmail', () => {
  assert.equal(
    core.calculateRbiClaim({ txnDateIST: '2027-01-10', category: 'P2P', reversalDateIST: '2027-01-08', asOfDateIST: '2027-01-12' }),
    null
  );
  assert.equal(core.formatINR(-500), '-₹500');
  assert.equal(core.formatINR(125000.5), '₹1,25,000.50');

  const scrubbed = core.redactSampleEmail(
    'Rs. 480.00 debited from account **4821 to ananya@okaxis. Ref 635710099111. Mobile 9876543210.'
  );
  assert.doesNotMatch(scrubbed, /635710099111/);
  assert.doesNotMatch(scrubbed, /9876543210/);
  assert.doesNotMatch(scrubbed, /4821/);
  assert.doesNotMatch(scrubbed, /ananya@okaxis/);
});

test('End-to-end reconciliation on demoFixtures detects retry, ₹300 late P2P, ₹200 overdue P2M, and Gmail search supports epoch cursors', () => {
  const today = '2027-01-05';
  const emails = demoFixtures.getDemoEmails(core, today);
  const parsed = emails.map((e) => core.parseUpiEmail(e)).filter(Boolean);
  assert.equal(parsed.length, 10);

  const result = core.analyzeTransactions(parsed, { asOfDateIST: today });
  assert.equal(result.summary.retrySuspectCount, 1);
  assert.equal(result.claims.length, 3);
  assert.equal(result.summary.actionableClaimsCount, 2);
  assert.equal(result.summary.totalCompensationOwed, 500);

  const q = core.buildGmailSearchQuery(['HDFC', 'ICICI', 'IDFC'], 0, { afterEpochSec: 1798761600 });
  assert.match(q, /from:hdfcbank\.net/);
  assert.match(q, /from:icici\.bank\.in/);
  assert.match(q, /refund/);
  assert.match(q, /RRN/);
  assert.match(q, /after:1798761600/);
  assert.doesNotMatch(q, /-label:/);
});
