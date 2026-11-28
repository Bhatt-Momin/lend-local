/**
 * test_debt_reminders_v2.js — Verification Suite for 15-Day / 1-Month Debt Reminders,
 * FIFO Debt Aging, Multi-Payer Expenses, Manual Reminders, and Web/Mobile UI Contracts.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

module.paths.push(path.join(__dirname, '..', 'backend', 'node_modules'));

const mongoose = require('mongoose');
const { calculateLedger, computePairwiseDebtAges } = require('../backend/utils/helpers');
const helpers = require('../backend/utils/helpers');
const Group = require('../backend/models/Group');
const Payment = require('../backend/models/payment');
const Notification = require('../backend/models/Notification');
const notificationService = require('../backend/services/notificationService');
const debtReminderService = require('../backend/services/debtReminderService');

const MS_PER_DAY = 24 * 60 * 60 * 1000;

async function runTests() {
  console.log('--- Running Debt Reminders v2 (15-Day / 1-Month & Web/Mobile Parity) Suite ---');

  const now = new Date('2026-11-28T12:00:00.000Z');
  const daysAgo = (d) => new Date(now.getTime() - d * MS_PER_DAY);

  // 1. FIFO Pairwise Debt Aging (Single-Payer, Multi-Payer, Full & Partial Settlements)
  console.log('1. Testing FIFO Pairwise Debt Aging & Multi-Payer Support...');

  // 1A. 18-day single-payer debt -> 15d stage
  const ledger18 = calculateLedger({
    members: ['u1', 'u2'],
    nameMap: { u1: 'Alice', u2: 'Bob' },
    expenses: [
      {
        amount: 400,
        paidBy: 'u2',
        date: daysAgo(18),
        splits: [
          { user: 'u1', share: 200 },
          { user: 'u2', share: 200 },
        ],
      },
    ],
    payments: [],
    asOfDate: now,
  });
  assert.strictEqual(ledger18.settlements.length, 1);
  assert.strictEqual(ledger18.settlements[0].ageDays, 18);
  assert.strictEqual(ledger18.settlements[0].overdueStage, '15d');

  // 1B. Multi-payer 32-day debt -> 1m stage for BOTH payers
  const ledgerMulti = calculateLedger({
    members: ['u1', 'u2', 'u3'],
    nameMap: { u1: 'Alice', u2: 'Bob', u3: 'Charlie' },
    expenses: [
      {
        amount: 1000,
        payers: [
          { user: 'u1', amount: 500 },
          { user: 'u2', amount: 500 },
        ],
        date: daysAgo(32),
        splits: [
          { user: 'u1', share: 200 },
          { user: 'u2', share: 200 },
          { user: 'u3', share: 600 },
        ],
      },
    ],
    payments: [],
    asOfDate: now,
  });
  const charlieOwesAlice = ledgerMulti.settlements.find((s) => s.from.id === 'u3' && s.to.id === 'u1');
  const charlieOwesBob = ledgerMulti.settlements.find((s) => s.from.id === 'u3' && s.to.id === 'u2');
  assert(charlieOwesAlice && charlieOwesBob, 'Multi-payer settlements must track both creditors');
  assert.strictEqual(charlieOwesAlice.ageDays, 32);
  assert.strictEqual(charlieOwesAlice.overdueStage, '1m');
  assert.strictEqual(charlieOwesBob.ageDays, 32);
  assert.strictEqual(charlieOwesBob.overdueStage, '1m');

  // 1C. Full settlement clears 60-day old debt -> subsequent 5-day expense must report age 5d (not 60d)
  const ledgerReset = calculateLedger({
    members: ['u1', 'u2'],
    nameMap: { u1: 'Alice', u2: 'Bob' },
    expenses: [
      {
        amount: 500,
        paidBy: 'u2',
        date: daysAgo(60),
        splits: [{ user: 'u1', share: 500 }],
      },
      {
        amount: 100,
        paidBy: 'u2',
        date: daysAgo(5),
        splits: [{ user: 'u1', share: 100 }],
      },
    ],
    payments: [
      {
        from: 'u1',
        to: 'u2',
        amount: 500,
        status: 'recipient_confirmed',
        confirmedAt: daysAgo(30),
      },
    ],
    asOfDate: now,
  });
  assert.strictEqual(ledgerReset.settlements[0].amount, 100);
  assert.strictEqual(ledgerReset.settlements[0].ageDays, 5, 'Settled old expense must not pollute new debt age');
  assert.strictEqual(ledgerReset.settlements[0].overdueStage, 'none');

  // 1D. Partial FIFO settlement consumes oldest charge first
  const ledgerPartialFifo = calculateLedger({
    members: ['u1', 'u2'],
    nameMap: { u1: 'Alice', u2: 'Bob' },
    expenses: [
      {
        amount: 300,
        paidBy: 'u2',
        date: daysAgo(40),
        splits: [{ user: 'u1', share: 300 }],
      },
      {
        amount: 200,
        paidBy: 'u2',
        date: daysAgo(16),
        splits: [{ user: 'u1', share: 200 }],
      },
    ],
    payments: [
      {
        from: 'u1',
        to: 'u2',
        amount: 350,
        status: 'paid',
        updatedAt: daysAgo(5),
      },
    ],
    asOfDate: now,
  });
  assert.strictEqual(ledgerPartialFifo.settlements[0].amount, 150);
  assert.strictEqual(ledgerPartialFifo.settlements[0].ageDays, 16, 'Remaining ₹150 belongs to 16-day charge after ₹350 FIFO offset');
  assert.strictEqual(ledgerPartialFifo.settlements[0].overdueStage, '15d');

  // 1E. Synthetic expenses without date default cleanly without 1970 overflow
  const agesNoDate = computePairwiseDebtAges({
    expenses: [{ amount: 100, paidBy: 'u2', splits: [{ user: 'u1', share: 100 }] }],
    asOfDate: now,
  });
  assert.strictEqual(agesNoDate.get('u1->u2').ageDays, 0);
  assert.strictEqual(agesNoDate.get('u1->u2').overdueStage, 'none');

  console.log('✅ FIFO Pairwise Debt Aging & Multi-Payer checks passed.');

  // 2. Milestone Builders (15d, 1m, 2m, Legacy Explicit Threshold, Epoch Reset)
  console.log('2. Testing Milestone Reminders & Epoch-Scoped Deduplication...');
  const m14 = debtReminderService.buildMilestoneReminder({
    debtorId: 'd1', creditorId: 'c1', creditorName: 'Bob', groupId: 'g1', groupName: 'Flat',
    amount: 250, earliestDate: daysAgo(14), ageDays: 14,
  });
  assert.strictEqual(m14, null, '14 days must not trigger reminder');

  const m15 = debtReminderService.buildMilestoneReminder({
    debtorId: 'd1', creditorId: 'c1', creditorName: 'Bob', groupId: 'g1', groupName: 'Flat',
    amount: 250, earliestDate: daysAgo(15), ageDays: 15,
  });
  assert(m15 && m15.milestone === '15d');
  assert(m15.body.includes('15 days') && m15.body.includes('₹250.00'));

  const m30 = debtReminderService.buildMilestoneReminder({
    debtorId: 'd1', creditorId: 'c1', creditorName: 'Bob', groupId: 'g1', groupName: 'Flat',
    amount: 250, earliestDate: daysAgo(32), ageDays: 32,
  });
  assert(m30 && m30.milestone === 'm1');
  assert(m30.body.includes('1 month') && m30.body.includes('32 days'));

  const m65 = debtReminderService.buildMilestoneReminder({
    debtorId: 'd1', creditorId: 'c1', creditorName: 'Bob', groupId: 'g1', groupName: 'Flat',
    amount: 250, earliestDate: daysAgo(65), ageDays: 65,
  });
  assert(m65 && m65.milestone === 'm2');
  assert(m65.body.includes('2 months'));

  const m15NewCycle = debtReminderService.buildMilestoneReminder({
    debtorId: 'd1', creditorId: 'c1', creditorName: 'Bob', groupId: 'g1', groupName: 'Flat',
    amount: 120, earliestDate: daysAgo(15 - 60), ageDays: 15,
  });
  assert.notStrictEqual(m15.dedupeKey, m15NewCycle.dedupeKey, 'Different debt cycle start dates must emit distinct dedupeKeys');

  const legacy35 = debtReminderService.buildMilestoneReminder({
    debtorId: 'd1', creditorId: 'c1', creditorName: 'Bob', groupId: 'g1', groupName: 'Flat',
    amount: 125.5, earliestDate: daysAgo(35), ageDays: 35, thresholdDays: 30,
  });
  assert.strictEqual(legacy35.dedupeKey, 'debt_reminder:d1:c1:g1:1');
  assert.strictEqual(legacy35.title, 'Friendly reminder: unsettled balance in Flat');

  console.log('✅ Milestone & Epoch Deduplication checks passed.');

  // 3. Manual Debt Reminder Service + 24h Cooldown & Pending Claim Guard
  console.log('3. Testing Manual Debt Reminder Service, Cooldown & Claim Guards...');
  const origCheckParticipation = helpers.checkParticipation;
  const origGetGroupLedger = helpers.getGroupLedger;
  const origPaymentFindOne = Payment.findOne;
  const origNotifFindOne = Notification.findOne;
  const origCreateNotif = notificationService.createNotification;

  const gId = new mongoose.Types.ObjectId().toString();
  const cId = new mongoose.Types.ObjectId().toString();
  const dId = new mongoose.Types.ObjectId().toString();
  const dispatched = [];

  try {
    helpers.checkParticipation = async () => ({ isActiveMember: true, isHistoricalParticipant: true });
    helpers.getGroupLedger = async () => ({
      group: { _id: gId, name: 'Goa Trip' },
      nameMap: { [cId]: 'Alice', [dId]: 'Ravi' },
      settlements: [
        {
          from: { id: dId, userId: dId, name: 'Ravi' },
          to: { id: cId, userId: cId, name: 'Alice' },
          amount: 500,
          ageDays: 20,
          overdueStage: '15d',
        },
      ],
    });
    Payment.findOne = () => ({ select: async () => null });
    let recentCreated = null;
    Notification.findOne = () => ({ sort: async () => recentCreated });
    notificationService.createNotification = async (payload) => {
      dispatched.push(payload);
      return { notification: { _id: 'n1' }, created: true, pushSent: true };
    };

    // 3A. Self reminder blocked
    await assert.rejects(
      () => debtReminderService.sendManualDebtReminder({ groupId: gId, creditorId: cId, debtorId: cId, asOfDate: now }),
      (err) => err.status === 400
    );

    // 3B. First manual reminder succeeds
    const res1 = await debtReminderService.sendManualDebtReminder({
      groupId: gId, creditorId: cId, debtorId: dId, asOfDate: now,
    });
    assert.strictEqual(res1.sent, true);
    assert.strictEqual(dispatched.length, 1);
    assert.strictEqual(dispatched[0].recipient, dId);
    assert.strictEqual(dispatched[0].sender, cId);
    assert.strictEqual(dispatched[0].type, 'debt_reminder');
    assert(dispatched[0].body.includes('20 days') && dispatched[0].body.includes('₹500.00'));

    // 3C. Cooldown active within 24h -> 429
    recentCreated = { createdAt: new Date(now.getTime() - 2 * 60 * 60 * 1000) };
    await assert.rejects(
      () => debtReminderService.sendManualDebtReminder({ groupId: gId, creditorId: cId, debtorId: dId, asOfDate: now }),
      (err) => err.status === 429
    );

    // 3D. Pending claim blocks manual reminder
    recentCreated = null;
    Payment.findOne = () => ({ select: async () => ({ _id: 'claim1' }) });
    await assert.rejects(
      () => debtReminderService.sendManualDebtReminder({ groupId: gId, creditorId: cId, debtorId: dId, asOfDate: now }),
      (err) => err.status === 400
    );
  } finally {
    helpers.checkParticipation = origCheckParticipation;
    helpers.getGroupLedger = origGetGroupLedger;
    Payment.findOne = origPaymentFindOne;
    Notification.findOne = origNotifFindOne;
    notificationService.createNotification = origCreateNotif;
  }
  console.log('✅ Manual Debt Reminder & Cooldown checks passed.');

  // 3E. ensureUserDebtReminders must NOT lock 6h cooldown when a DB query fails transiently
  console.log('3E. Testing ensureUserDebtReminders error resilience...');
  const Expense = require('../backend/models/Expense');
  const origGroupFind = Group.find;
  const origExpenseDistinct = Expense.distinct;
  const origPaymentDistinct = Payment.distinct;
  debtReminderService.__clearUserSweepCache();
  try {
    let failFirst = true;
    Group.find = () => ({
      distinct: async () => {
        if (failFirst) throw new Error('Transient DB error');
        return [];
      },
    });
    Expense.distinct = async () => [];
    Payment.distinct = async () => [];

    await assert.rejects(() => debtReminderService.ensureUserDebtReminders(cId), /Transient DB error/);
    failFirst = false;
    const retryRes = await debtReminderService.ensureUserDebtReminders(cId);
    assert.strictEqual(retryRes.skipped, undefined, 'Sweep must retry instead of hitting 6h cooldown after failed attempt');
    const cachedRes = await debtReminderService.ensureUserDebtReminders(cId);
    assert.strictEqual(cachedRes.skipped, true, 'Cooldown must engage only after a successful sweep');
  } finally {
    Group.find = origGroupFind;
    Expense.distinct = origExpenseDistinct;
    Payment.distinct = origPaymentDistinct;
    debtReminderService.__clearUserSweepCache();
  }
  console.log('✅ ensureUserDebtReminders resilience verified.');

  // 4. Web, Mobile & Backend Route Contract Invariants
  console.log('4. Testing Web, Mobile & Backend Contract Invariants...');
  const rootDir = path.join(__dirname, '..');

  const dashHtml = fs.readFileSync(path.join(rootDir, 'frontend', 'dashboard.html'), 'utf8');
  const groupHtml = fs.readFileSync(path.join(rootDir, 'frontend', 'group.html'), 'utf8');
  const dashJs = fs.readFileSync(path.join(rootDir, 'frontend', 'js', 'dashboard.js'), 'utf8');
  const groupJs = fs.readFileSync(path.join(rootDir, 'frontend', 'js', 'group.js'), 'utf8');
  const swJs = fs.readFileSync(path.join(rootDir, 'frontend', 'service-worker.js'), 'utf8');
  const notifJs = fs.readFileSync(path.join(rootDir, 'frontend', 'js', 'notifications.js'), 'utf8');
  const notifRoutes = fs.readFileSync(path.join(rootDir, 'backend', 'routes', 'notifications.js'), 'utf8');

  assert(dashHtml.includes('id="notifBellBtn"') && dashHtml.includes('id="overdueRemindersSection"'));
  assert(dashHtml.includes('/js/notifications.js') && groupHtml.includes('/js/notifications.js'));
  assert(groupHtml.includes('id="notifBellBtn"'));
  assert(swJs.includes('"/js/notifications.js"'));
  assert(notifJs.includes('/notifications/reminders/manual') && notifJs.includes('debt_reminder'));
  assert(dashJs.includes('renderOverdueReminders') && groupJs.includes('data-remind-debtor'));
  assert(notifRoutes.includes("'/reminders/manual'") && notifRoutes.includes("'/reminders/run'") && notifRoutes.includes('ensureUserDebtReminders'));

  const mobileTypes = fs.readFileSync(path.join(rootDir, 'mobile', 'src', 'types', 'api.ts'), 'utf8');
  const mobileNotifApi = fs.readFileSync(path.join(rootDir, 'mobile', 'src', 'services', 'notificationsApi.ts'), 'utf8');
  const mobileIndex = fs.readFileSync(path.join(rootDir, 'mobile', 'src', 'app', 'index.tsx'), 'utf8');
  const mobileGroup = fs.readFileSync(path.join(rootDir, 'mobile', 'src', 'app', 'group', '[id]', 'index.tsx'), 'utf8');
  const mobileGroupCard = fs.readFileSync(path.join(rootDir, 'mobile', 'src', 'components', 'GroupCard.tsx'), 'utf8');

  assert(mobileTypes.includes('ageDays?: number') && mobileTypes.includes("OverdueStage = 'none' | '15d' | '1m'"));
  assert(mobileNotifApi.includes('sendManualReminder') && mobileNotifApi.includes('/notifications/reminders/manual'));
  assert(mobileIndex.includes('overdueReminders') && mobileIndex.includes('overdueSection'));
  assert(mobileGroup.includes('handleSendManualReminder') && mobileGroup.includes('overdueText'));
  assert(mobileGroupCard.includes('overdueDays') && mobileGroupCard.includes('overdueRowChip'));

  console.log('✅ Web, Mobile & Backend Contract Invariants verified.');
  console.log('\n🎉 All Debt Reminders v2 Tests Passed Successfully!');
}

runTests().catch((err) => {
  console.error('❌ Debt Reminders v2 Test Failure:', err);
  process.exit(1);
});
