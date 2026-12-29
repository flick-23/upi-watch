/**
 * UPI Watch — Sample Demo Email Fixtures (Web Preview & Automated Tests Only)
 *
 * Kept separate from src/core.js so production dist/Code.gs stays lean and never
 * ships synthetic author fixtures into end users' Google Apps Script projects.
 */

const UpiWatchDemoFixtures = (function () {
  'use strict';

  function getDemoEmails(core, referenceDateIST) {
    const today = core.toISTDateString(referenceDateIST || new Date());
    const d0 = today;
    const d1 = core.addCalendarDaysIST(today, -1);
    const d2 = core.addCalendarDaysIST(today, -2);
    const d5 = core.addCalendarDaysIST(today, -5);
    const d7 = core.addCalendarDaysIST(today, -7);

    function toDdMmYy(iso) {
      const p = iso.split('-');
      return p[2] + '-' + p[1] + '-' + p[0].slice(2);
    }

    return [
      {
        messageId: 'demo-hdfc-chai-1',
        from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>',
        subject: 'You have done a UPI txn. Check details!',
        date: d0 + 'T09:14:00+05:30',
        body:
          'Dear Customer,\n\nRs.45.00 has been debited from account **4821 to VPA paytmqr28100505@paytm THIRD WAVE COFFEE on ' +
          toDdMmYy(d0) +
          '. Your UPI transaction reference number is 636210045001. Please call on 18002586161 to report if this transaction was not authorized by you.\n\nWarm Regards,\nHDFC Bank'
      },
      {
        messageId: 'demo-hdfc-zepto-2',
        from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.bank.in>',
        subject: 'Account update for your HDFC Bank A/c',
        date: d0 + 'T11:42:00+05:30',
        body:
          'Dear Customer,\n\nRs.289.00 is debited from your account ending 4821 towards VPA zepto.rzp@icici ZEPTO MARKETPLACE PVT LTD on ' +
          toDdMmYy(d0) +
          '. Your UPI transaction reference number is 636210045002.\n\nWarm Regards,\nHDFC Bank'
      },
      {
        messageId: 'demo-hdfc-retry-3a',
        from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>',
        subject: 'You have done a UPI txn. Check details!',
        date: d0 + 'T14:20:00+05:30',
        body:
          'Dear Customer,\n\nRs.350.00 has been debited from account **4821 to VPA rahul.sharma@oksbi RAHUL SHARMA on ' +
          toDdMmYy(d0) +
          '. Your UPI transaction reference number is 636210045003.\n\nWarm Regards,\nHDFC Bank'
      },
      {
        messageId: 'demo-hdfc-retry-3b',
        from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>',
        subject: 'You have done a UPI txn. Check details!',
        date: d0 + 'T14:22:00+05:30',
        body:
          'Dear Customer,\n\nRs.350.00 has been debited from account **4821 to VPA rahul.sharma@oksbi RAHUL SHARMA on ' +
          toDdMmYy(d0) +
          '. Your UPI transaction reference number is 636210045004.\n\nWarm Regards,\nHDFC Bank'
      },
      {
        messageId: 'demo-icici-auto-4',
        from: 'ICICI Bank Alerts <alerts@icici.bank.in>',
        subject: 'ICICI Bank Account Alert — UPI Debit',
        date: d0 + 'T18:05:00+05:30',
        body:
          'Dear Customer, Your ICICI Bank Account XX9012 is debited for INR 199.00 on ' +
          toDdMmYy(d0) +
          ' via UPI. Info: UPI/P2M/636210045005/SPOTIFY INDIA. Beneficiary VPA spotify@okicici. Reference No: 636210045005.'
      },
      {
        messageId: 'demo-hdfc-late-debit-5',
        from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>',
        subject: 'You have done a UPI txn. Check details!',
        date: d5 + 'T20:10:00+05:30',
        body:
          'Dear Customer,\n\nRs.480.00 has been debited from account **4821 to VPA ananya.m@okaxis ANANYA MEHTA on ' +
          toDdMmYy(d5) +
          '. Your UPI transaction reference number is 635710099111.\n\nWarm Regards,\nHDFC Bank'
      },
      {
        messageId: 'demo-hdfc-late-rev-5',
        from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.bank.in>',
        subject: 'Update on your UPI transaction — Reversal processed',
        date: d1 + 'T10:30:00+05:30',
        body:
          'Dear Customer,\n\nThe debited amount of Rs.480.00 for your failed UPI transaction has been reversed and credited to your account **4821 on ' +
          toDdMmYy(d1) +
          '. Reversal reference number: 635710099111. VPA: ananya.m@okaxis.\n\nWarm Regards,\nHDFC Bank'
      },
      {
        messageId: 'demo-hdfc-pending-p2m-6',
        from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>',
        subject: 'Failed UPI Transaction Alert — Reversal Under Process',
        date: d7 + 'T19:45:00+05:30',
        body:
          'Dear Customer,\n\nYour UPI transaction failed for Rs.1,250.00 debited from account **4821 to VPA swiggy@axisbank SWIGGY LIMITED on ' +
          toDdMmYy(d7) +
          '. Beneficiary account not credited. Your UPI transaction reference number is 635510088222. Reversal is under process.\n\nWarm Regards,\nHDFC Bank'
      },
      {
        messageId: 'demo-hdfc-ontime-debit-7',
        from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>',
        subject: 'You have done a UPI txn. Check details!',
        date: d2 + 'T13:15:00+05:30',
        body:
          'Dear Customer,\n\nRs.150.00 has been debited from account **4821 to VPA vikram.rao@ybl VIKRAM RAO on ' +
          toDdMmYy(d2) +
          '. Your UPI transaction reference number is 636010077333.\n\nWarm Regards,\nHDFC Bank'
      },
      {
        messageId: 'demo-hdfc-ontime-rev-7',
        from: 'HDFC Bank InstaAlerts <alerts@hdfcbank.net>',
        subject: 'UPI Reversal Credited',
        date: d1 + 'T08:00:00+05:30',
        body:
          'Dear Customer,\n\nAuto-reversal of Rs.150.00 credited to your HDFC Bank account **4821 on ' +
          toDdMmYy(d1) +
          ' for failed UPI Ref 636010077333.\n\nWarm Regards,\nHDFC Bank'
      }
    ];
  }

  return { getDemoEmails: getDemoEmails };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = UpiWatchDemoFixtures;
}
