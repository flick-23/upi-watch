import test from 'node:test';
import assert from 'node:assert/strict';
import core from '../src/core.js';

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
    body: 'Rs. 500.00 is debited from your account ending 1234 towards VPA rahul.k@oksbi RAHUL KUMAR on 02-01-27. Ref No: 700210045002.'
  });
  assert.ok(at500);
  assert.equal(at500.bankId, 'HDFC');
  assert.equal(at500.isSub500, true);
  assert.equal(at500.category, 'P2P');
  assert.equal(at500.counterparty, 'RAHUL KUMAR');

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

test('Spoofed sender domain AND display-name spoofing are strictly rejected', () => {
  const domainSpoof = core.parseUpiEmail({
    messageId: 'm-spoof-1',
    from: 'HDFC Alerts <alerts@hdfc-fake.com>',
    subject: 'You have done a UPI txn. Check details!',
    date: '2027-01-02T12:00:00+05:30',
    body: 'Rs.250.00 has been debited from account **4821 to VPA scammer@upi on 02-01-27. Ref 700210099999.'
  });
  assert.equal(domainSpoof, null);

  const displayNameSpoof = core.parseUpiEmail({
    messageId: 'm-spoof-2',
    from: '"alerts@hdfcbank.net" <attacker@evil-phish.in>',
    subject: 'You have done a UPI txn. Check details!',
    date: '2027-01-02T12:00:00+05:30',
    body: 'Rs.499.00 has been debited from account **4821 to VPA scammer@upi on 02-01-27. Ref 700210099998.'
  });
  assert.equal(displayNameSpoof, null);
});

test('Directional conflict ("account debited ... beneficiary credited") and ICICI 3-digit XX912 account parse accurately', () => {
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
  assert.equal(txn.category, 'P2M');
  assert.equal(txn.utr, '700810011223');
});

test('SBI real CBSSBI compact date (17Jan26) & "transfer to", Axis Transaction Info P2A, Kotak 811, IDFC, Federal, YES parse cleanly', () => {
  const sbi = core.parseUpiEmail({
    messageId: 'm-sbi',
    from: 'cbssbi.cas@alerts.sbi.co.in',
    subject: 'UPI Transaction Alert / State Bank of India',
    date: '2027-01-17T10:00:00+05:30',
    body: 'Dear SBI User, Your A/c X1690 - debited by Rs. 85.0 on 17Jan27 transfer to SANTHOSH KUMAR M Ref No 701786029918. Call 1800111109.'
  });
  assert.ok(sbi);
  assert.equal(sbi.bankId, 'SBI');
  assert.equal(sbi.type, 'DEBIT');
  assert.equal(sbi.amount, 85);
  assert.equal(sbi.accountLast4, '1690');
  assert.equal(sbi.counterparty, 'SANTHOSH KUMAR M');
  assert.equal(sbi.txnDateIST, '2027-01-17');
  assert.equal(sbi.utr, '701786029918');

  const axis = core.parseUpiEmail({
    messageId: 'm-axis',
    from: 'alerts@axis.bank.in',
    subject: 'Transaction alert on Axis Bank Account',
    date: '2027-01-05T14:22:10+05:30',
    body: 'INR 410.00 was debited from your A/c no. XX7788\nAmount Debited: INR 410.00\nDate & Time: 05-01-27, 14:22:10 IST\nTransaction Info: UPI/P2A/700510000888/ARJUN NAIR'
  });
  assert.ok(axis);
  assert.equal(axis.bankId, 'AXIS');
  assert.equal(axis.type, 'DEBIT');
  assert.equal(axis.amount, 410);
  assert.equal(axis.category, 'P2P');
  assert.equal(axis.counterparty, 'ARJUN NAIR');
  assert.equal(axis.utr, '700510000888');

  const kotak = core.parseUpiEmail({
    messageId: 'm-kotak',
    from: 'alerts@kotak811.bank.in',
    subject: 'Kotak UPI Debit Alert',
    date: '2027-01-05T12:00:00+05:30',
    body: 'Alert: Rs 120 debited from A/c XX3322 on 05-01-2027 via UPI. Info: UPI/700510000333/UBER INDIA.'
  });
  assert.ok(kotak);
  assert.equal(kotak.bankId, 'KOTAK');
  assert.equal(kotak.category, 'P2M');
  assert.equal(kotak.utr, '700510000333');

  const idfc = core.parseUpiEmail({
    messageId: 'm-idfc',
    from: 'alerts@idfcfirst.bank.in',
    subject: 'Transaction alert from IDFC FIRST Bank',
    date: '2027-01-06T09:00:00+05:30',
    body: 'Your IDFC FIRST Bank A/c XX2211 has been debited by INR 275.00 on 06-Jan-27 via UPI to VPA blinkit@okhdfcbank BLINKIT. Ref No 700610001122.'
  });
  assert.ok(idfc);
  assert.equal(idfc.bankId, 'IDFC');
  assert.equal(idfc.amount, 275);

  const fed = core.parseUpiEmail({
    messageId: 'm-fed',
    from: 'fedmail@federalbank.co.in',
    subject: 'Federal Bank UPI Alert',
    date: '2027-01-06T09:30:00+05:30',
    body: 'Rs. 60.00 debited from your Federal Bank A/c XX4411 to VPA tea@ybl on 06-01-27. UTR: 700610001133.'
  });
  assert.ok(fed);
  assert.equal(fed.bankId, 'FEDERAL');

  const yes = core.parseUpiEmail({
    messageId: 'm-yes',
    from: 'alerts@yes.bank.in',
    subject: 'YES Bank UPI Alert',
    date: '2027-01-06T10:00:00+05:30',
    body: 'INR 199.00 has been debited from account XX8899 to VPA spotify@okicici SPOTIFY on 06-01-27. Ref No: 700610001144.'
  });
  assert.ok(yes);
  assert.equal(yes.bankId, 'YES');
});

test('Footer circular/policy date (e.g., 01-01-2025) does not corrupt transaction date', () => {
  const txn = core.parseUpiEmail({
    messageId: 'm-footer-date',
    from: 'alerts@hdfcbank.net',
    subject: 'You have done a UPI txn. Check details!',
    date: '2027-01-04T11:30:00+05:30',
    body:
      'Dear Customer,\n\nNote: Revised terms effective dated 01-01-2025.\nRs.95.00 has been debited from account **4821 to VPA chai@ybl on 04-01-27. Your UPI transaction reference number is 700410055555.'
  });
  assert.ok(txn);
  assert.equal(txn.txnDateIST, '2027-01-04');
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
      // Notice: NO word "reversal" or "refund" — just a plain credit alert with the exact same UTR!
      body: 'Rs.350.00 is successfully credited to your account **4821 on 06-01-27 via UPI. Your UPI transaction reference number is 700299887766.'
    }
  ];

  const parsed = emails.map((e) => core.parseUpiEmail(e)).filter(Boolean);
  assert.equal(parsed[1].type, 'CREDIT');

  const analysis = core.analyzeTransactions(parsed, { asOfDateIST: '2027-01-07' });
  assert.equal(analysis.claims.length, 1);
  assert.equal(analysis.claims[0].status, 'CLAIM_DUE_LATE_REVERSAL');
  assert.equal(analysis.claims[0].delayDays, 3); // T=Jan 2, T+1=Jan 3, rev=Jan 6 => 3 days => ₹300
  assert.equal(analysis.claims[0].compensationDue, 300);
  assert.equal(analysis.claims[0].source, 'UTR-matched reversal credit');
});

test('Spreadsheet formula injection sanitizer neutralizes =, +, -, @ prefixes', () => {
  assert.equal(core.sanitizeSheetText('=HYPERLINK("http://evil.com","click")'), "'=HYPERLINK(\"http://evil.com\",\"click\")");
  assert.equal(core.sanitizeSheetText('+SUM(A1:A10)'), "'+SUM(A1:A10)");
  assert.equal(core.sanitizeSheetText('-1+1'), "'-1+1");
  assert.equal(core.sanitizeSheetText('@evil'), "'@evil");
  assert.equal(core.sanitizeSheetText('SWIGGY LIMITED'), 'SWIGGY LIMITED');
});

test('OTP and marketing emails are ignored', () => {
  const otp = core.parseUpiEmail({
    messageId: 'm-otp',
    from: 'alerts@hdfcbank.net',
    subject: 'One Time Password for your HDFC Bank transaction',
    date: '2027-01-02T12:00:00+05:30',
    body: 'Your OTP is 492811 for UPI PIN reset. Never share OTP with anyone.'
  });
  assert.equal(otp, null);
});

test('IST timezone conversion handles late-night UTC boundary accurately (23:55 IST vs 18:25 UTC)', () => {
  assert.equal(core.toISTDateString('2027-01-10T18:25:00Z'), '2027-01-10');
  assert.equal(core.toISTDateString('2027-01-10T18:35:00Z'), '2027-01-11');
});

test('RBI ₹100/day TAT calculation matches official RBI example exactly', () => {
  const p2pLate = core.calculateRbiClaim({
    txnDateIST: '2027-01-10',
    category: 'P2P',
    reversalDateIST: '2027-01-16',
    asOfDateIST: '2027-01-20'
  });
  assert.equal(p2pLate.deadlineIST, '2027-01-11');
  assert.equal(p2pLate.delayDays, 5);
  assert.equal(p2pLate.compensationDue, 500);
  assert.equal(p2pLate.status, 'CLAIM_DUE_LATE_REVERSAL');

  const p2pOnTime = core.calculateRbiClaim({
    txnDateIST: '2027-01-10',
    category: 'P2P',
    reversalDateIST: '2027-01-11',
    asOfDateIST: '2027-01-20'
  });
  assert.equal(p2pOnTime.delayDays, 0);
  assert.equal(p2pOnTime.compensationDue, 0);
  assert.equal(p2pOnTime.status, 'REVERSED_ON_TIME');

  const p2mPending = core.calculateRbiClaim({
    txnDateIST: '2027-01-10',
    category: 'P2M',
    reversalDateIST: null,
    asOfDateIST: '2027-01-18'
  });
  assert.equal(p2mPending.deadlineIST, '2027-01-15');
  assert.equal(p2mPending.delayDays, 3);
  assert.equal(p2mPending.compensationDue, 300);
  assert.equal(p2mPending.status, 'OVERDUE_UNREVERSED');
});

test('End-to-end reconciliation on demo fixture detects retry suspect, late P2P reversal (₹300), overdue P2M (₹200), and avoids duplicate VPA in draft', () => {
  const today = '2027-01-05';
  const emails = core.getDemoEmails(today);
  const parsed = emails.map((e) => core.parseUpiEmail(e)).filter(Boolean);

  assert.equal(parsed.length, 10);

  const result = core.analyzeTransactions(parsed, { asOfDateIST: today });
  assert.equal(result.summary.retrySuspectCount, 1);
  assert.equal(result.claims.length, 3);
  assert.equal(result.summary.actionableClaimsCount, 2);
  assert.equal(result.summary.totalCompensationOwed, 500);

  const iciciSpotify = parsed.find((p) => p.utr === '636210045005');
  assert.equal(iciciSpotify.counterparty, 'SPOTIFY INDIA');

  const lateClaim = result.claims.find((c) => c.utr === '635710099111');
  const draft = core.buildRbiClaimDraft(
    Object.assign({}, lateClaim, { counterparty: 'ananya.m@okaxis', vpa: 'ananya.m@okaxis' }),
    { customerName: 'Venkatesh Dhongadi', registeredMobile: '+91-98XXXXXX10' }
  );
  assert.equal(draft.to, 'pnohdfcbank@hdfc.bank.in');
  assert.match(draft.body, /Beneficiary \/ VPA: ananya\.m@okaxis\n/);
  assert.doesNotMatch(draft.body, /ananya\.m@okaxis \(ananya\.m@okaxis\)/);
});

test('Suo-motu RBI compensation credit prevents false duplicate claim', () => {
  const emails = [
    {
      messageId: 's1',
      from: 'alerts@hdfcbank.net',
      subject: 'You have done a UPI txn. Check details!',
      date: '2027-01-01T10:00:00+05:30',
      body: 'Rs.400.00 has been debited from account **4821 to VPA amit@oksbi AMIT on 01-01-27. Your UPI transaction reference number is 700199990001.'
    },
    {
      messageId: 's2',
      from: 'alerts@hdfcbank.net',
      subject: 'UPI Reversal Credited',
      date: '2027-01-05T10:00:00+05:30',
      body: 'Auto-reversal of Rs.400.00 credited to your HDFC Bank account **4821 on 05-01-27 for failed UPI Ref 700199990001.'
    },
    {
      messageId: 's3',
      from: 'alerts@hdfcbank.bank.in',
      subject: 'RBI TAT Compensation Credited',
      date: '2027-01-06T12:00:00+05:30',
      body: 'Dear Customer, Rs.300.00 has been credited to account **4821 on 06-01-27 as RBI TAT delay compensation for failed UPI Ref 700199990001.'
    }
  ];

  const parsed = emails.map((e) => core.parseUpiEmail(e)).filter(Boolean);
  assert.equal(parsed[2].type, 'COMPENSATION_CREDIT');

  const analysis = core.analyzeTransactions(parsed, { asOfDateIST: '2027-01-07' });
  assert.equal(analysis.claims.length, 1);
  assert.equal(analysis.claims[0].status, 'COMPENSATION_PAID');
  assert.equal(analysis.summary.actionableClaimsCount, 0);
  assert.equal(analysis.summary.totalCompensationOwed, 0);
});

test('Gmail search query includes .bank.in domains and optional -label quota exclusion', () => {
  const q = core.buildGmailSearchQuery(['HDFC', 'ICICI', 'IDFC'], 14, 'UPI-Watch/Synced');
  assert.match(q, /from:hdfcbank\.net/);
  assert.match(q, /from:hdfcbank\.bank\.in/);
  assert.match(q, /from:icici\.bank\.in/);
  assert.match(q, /from:idfcfirst\.bank\.in/);
  assert.match(q, /newer_than:14d/);
  assert.match(q, /-label:"UPI-Watch\/Synced"/);
});
