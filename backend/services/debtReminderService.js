/**
 * debtReminderService.js — Automated & Manual Debt Reminder Service for LendLocal
 *
 * Scans active pairwise group settlements and notifies debtors when unsettled balances
 * reach 15 days and 1 month (30 days, repeating monthly), plus supports rate-limited
 * manual creditor reminders.
 *
 * Correctness & Security:
 * - Uses exact integer paise pairwise debts calculated by calculateLedger.
 * - Computes true FIFO unpaid debt age across single-payer, multi-payer, and partial settlements.
 * - Enforces database-backed durable deduplication (dedupeKey) per debt cycle.
 * - In-memory job lock prevents overlapping automated runs.
 */

const Group = require('../models/Group');
const Expense = require('../models/Expense');
const Payment = require('../models/payment');
const Notification = require('../models/Notification');
const helpers = require('../utils/helpers');
const notificationService = require('./notificationService');

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MANUAL_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const DEFAULT_USER_SWEEP_MS = 6 * 60 * 60 * 1000;

let isJobRunning = false;
const lastUserSweepAt = new Map();
const activeUserSweeps = new Map();

function buildMilestoneReminder({ debtorId, creditorId, creditorName, groupId, groupName, amount, earliestDate, ageDays, thresholdDays = null }) {
  if (typeof thresholdDays === 'number' && !isNaN(thresholdDays) && thresholdDays > 0) {
    if (ageDays < thresholdDays) return null;
    const cycleIndex = Math.floor(ageDays / thresholdDays);
    return {
      cycleIndex,
      milestone: `${thresholdDays}d_x${cycleIndex}`,
      durationLabel: `${ageDays} days`,
      dedupeKey: `debt_reminder:${debtorId}:${creditorId}:${groupId}:${cycleIndex}`,
      title: `Friendly reminder: unsettled balance in ${groupName}`,
      body: `You have an unsettled balance of ₹${amount.toFixed(2)} with ${creditorName} in ${groupName} from ${ageDays} days ago.`,
    };
  }

  if (ageDays < 15) return null;

  const epochDay = earliestDate.toISOString().slice(0, 10);
  if (ageDays >= 30) {
    const months = Math.floor(ageDays / 30);
    const durationLabel = months === 1 ? '1 month' : `${months} months`;
    return {
      cycleIndex: months,
      milestone: `m${months}`,
      durationLabel,
      dedupeKey: `debt_reminder:${debtorId}:${creditorId}:${groupId}:${epochDay}:m${months}`,
      title: `Reminder: ${durationLabel} unsettled in ${groupName}`,
      body: `It's been ${durationLabel} (${ageDays} days) — you still owe ${creditorName} ₹${amount.toFixed(2)} in ${groupName}.`,
    };
  }

  return {
    cycleIndex: 0,
    milestone: '15d',
    durationLabel: '15 days',
    dedupeKey: `debt_reminder:${debtorId}:${creditorId}:${groupId}:${epochDay}:15d`,
    title: `Reminder: 15 days unsettled in ${groupName}`,
    body: `It's been 15 days (${ageDays} days) — you still owe ${creditorName} ₹${amount.toFixed(2)} in ${groupName}.`,
  };
}

function getFallbackEarliestExpenseDate(expenses, debtorId, creditorId) {
  if (!Array.isArray(expenses)) return null;
  const contributingExpenses = expenses.filter((ex) => {
    let creditorPaid = false;
    if (Array.isArray(ex.payers) && ex.payers.length > 0) {
      creditorPaid = ex.payers.some(
        (p) => ((p.user?._id || p.user?.id || p.user)?.toString() === creditorId) && Number(p.amount || 0) > 0
      );
    }
    if (!creditorPaid && ex.paidBy) {
      creditorPaid = (ex.paidBy._id || ex.paidBy.id || ex.paidBy).toString() === creditorId;
    }
    if (!creditorPaid || !Array.isArray(ex.splits)) return false;

    return ex.splits.some((s) => {
      const sId = (s.user?._id || s.user?.id || s.user)?.toString();
      return sId === debtorId && Number(s.share || 0) > 0;
    });
  });

  if (contributingExpenses.length === 0) return null;
  contributingExpenses.sort((a, b) => new Date(a.date || a.createdAt) - new Date(b.date || b.createdAt));
  const earliest = new Date(contributingExpenses[0].date || contributingExpenses[0].createdAt);
  return isNaN(earliest.getTime()) ? null : earliest;
}

/**
 * Finds all unsettled pairwise debts meeting reminder milestones.
 * When thresholdDays is omitted/null, evaluates dual milestones (15 days + 1 month / monthly).
 */
async function findOutstandingDebts({ thresholdDays = null, asOfDate = new Date(), groupIds = null } = {}) {
  const query = Array.isArray(groupIds) && groupIds.length > 0
    ? { _id: { $in: groupIds } }
    : {};
  const groups = await Group.find(query).select('_id name members');
  const candidates = [];

  for (const group of groups) {
    let ledger;
    try {
      ledger = await helpers.getGroupLedger(group._id);
    } catch (err) {
      console.warn(`Failed to compute ledger for group ${group._id} during debt check:`, err.message);
      continue;
    }

    const { settlements, expenses = [], payments = [] } = ledger;
    if (!Array.isArray(settlements) || settlements.length === 0) continue;

    const ageMap = typeof helpers.computePairwiseDebtAges === 'function'
      ? helpers.computePairwiseDebtAges({ expenses, payments, asOfDate })
      : new Map();

    for (const settlement of settlements) {
      const debtAmount = Number(settlement.amount || 0);
      if (debtAmount <= 0) continue;

      const debtorId = String(settlement.from?.id || settlement.from?.userId || '');
      const creditorId = String(settlement.to?.id || settlement.to?.userId || '');
      if (!debtorId || !creditorId) continue;

      const pairAge = ageMap.get(`${debtorId}->${creditorId}`);
      let earliestDate = pairAge?.oldestUnpaidDate ? new Date(pairAge.oldestUnpaidDate) : null;
      if (!earliestDate && settlement.oldestUnpaidDate) {
        const d = new Date(settlement.oldestUnpaidDate);
        if (!isNaN(d.getTime())) earliestDate = d;
      }
      if (!earliestDate) {
        earliestDate = getFallbackEarliestExpenseDate(expenses, debtorId, creditorId);
      }
      if (!earliestDate) continue;

      const ageDays = Math.max(0, Math.floor((asOfDate.getTime() - earliestDate.getTime()) / MS_PER_DAY));
      const built = buildMilestoneReminder({
        debtorId,
        creditorId,
        creditorName: settlement.to?.name || 'Friend',
        groupId: group._id,
        groupName: group.name,
        amount: debtAmount,
        earliestDate,
        ageDays,
        thresholdDays,
      });

      if (!built) continue;

      candidates.push({
        debtorId,
        debtorName: settlement.from?.name || 'Friend',
        creditorId,
        creditorName: settlement.to?.name || 'Friend',
        groupId: group._id,
        groupName: group.name,
        amount: debtAmount,
        ageDays,
        cycleIndex: built.cycleIndex,
        milestone: built.milestone,
        durationLabel: built.durationLabel,
        dedupeKey: built.dedupeKey,
        title: built.title,
        body: built.body,
        earliestExpenseDate: earliestDate,
      });
    }
  }

  return candidates;
}

async function dispatchCandidateNotifications(candidates) {
  const results = {
    found: candidates.length,
    sent: 0,
    alreadySent: 0,
    failed: 0,
    errors: [],
  };

  for (const candidate of candidates) {
    try {
      const existing = await Notification.findOne({
        recipient: candidate.debtorId,
        dedupeKey: candidate.dedupeKey,
      });

      if (existing) {
        results.alreadySent++;
        continue;
      }

      const notificationResult = await notificationService.createNotification({
        recipient: candidate.debtorId,
        sender: candidate.creditorId,
        type: 'debt_reminder',
        title: candidate.title,
        body: candidate.body,
        data: {
          groupId: candidate.groupId.toString(),
          type: 'debt_reminder',
          amount: candidate.amount,
        },
        dedupeKey: candidate.dedupeKey,
        sendPush: true,
      });

      if (notificationResult && notificationResult.created !== false) {
        results.sent++;
      } else {
        results.alreadySent++;
      }
    } catch (itemErr) {
      results.failed++;
      results.errors.push({
        debtorId: candidate.debtorId,
        groupId: candidate.groupId,
        error: itemErr.message,
      });
    }
  }

  return results;
}

/**
 * Runs the global debt reminder job (for external cron or in-process scheduler).
 */
async function sendDebtReminders({ thresholdDays = null, asOfDate = new Date() } = {}) {
  if (isJobRunning) {
    console.log('[DebtReminderService] Job already running. Skipping overlapping run.');
    return { skipped: true, reason: 'Job already in progress' };
  }

  isJobRunning = true;
  try {
    const candidates = await findOutstandingDebts({ thresholdDays, asOfDate });
    const results = await dispatchCandidateNotifications(candidates);
    console.log(`[DebtReminderService] Completed run: ${results.sent} sent, ${results.alreadySent} skipped (deduped), ${results.failed} failed.`);
    return results;
  } finally {
    isJobRunning = false;
  }
}

/**
 * Throttled per-user sweep run when a user opens the app/dashboard, ensuring
 * 15-day and 1-month reminders fire even on platforms where servers sleep (Render free tier).
 */
async function ensureUserDebtReminders(userId, { minIntervalMs = DEFAULT_USER_SWEEP_MS, asOfDate = new Date() } = {}) {
  if (!userId) return { skipped: true, reason: 'Missing userId' };
  const uid = userId.toString();
  const nowMs = Date.now();
  const lastRun = lastUserSweepAt.get(uid) || 0;

  if (nowMs - lastRun < minIntervalMs) {
    return { skipped: true, reason: 'Cooldown active' };
  }
  if (activeUserSweeps.has(uid)) {
    return activeUserSweeps.get(uid);
  }

  const sweepPromise = (async () => {
    try {
      const [memberGroups, expenseGroups, paymentGroups] = await Promise.all([
        Group.find({ members: userId }).distinct('_id'),
        Expense.distinct('group', { $or: [{ paidBy: userId }, { 'payers.user': userId }, { 'splits.user': userId }] }),
        Payment.distinct('group', { $or: [{ from: userId }, { to: userId }] }),
      ]);

      const groupIds = Array.from(
        new Set([...memberGroups, ...expenseGroups, ...paymentGroups].map((id) => id.toString()))
      );
      if (groupIds.length === 0) {
        lastUserSweepAt.set(uid, Date.now());
        return { found: 0, sent: 0, alreadySent: 0, failed: 0, errors: [] };
      }

      const candidates = await findOutstandingDebts({ thresholdDays: null, asOfDate, groupIds });
      const result = await dispatchCandidateNotifications(candidates);
      if (lastUserSweepAt.size > 5000) {
        lastUserSweepAt.clear();
      }
      lastUserSweepAt.set(uid, Date.now());
      return result;
    } finally {
      activeUserSweeps.delete(uid);
    }
  })();

  activeUserSweeps.set(uid, sweepPromise);
  return sweepPromise;
}

/**
 * Sends a manual debt reminder from creditor to debtor for a specific group debt.
 * Enforces a 24-hour per-pair cooldown and blocks reminding when a claim is pending confirmation.
 */
async function sendManualDebtReminder({ groupId, creditorId, debtorId, asOfDate = new Date() }) {
  const cId = String(creditorId || '');
  const dId = String(debtorId || '');
  const gId = String(groupId || '');

  if (!cId || !dId || !gId) {
    const err = new Error('groupId and debtorId are required');
    err.status = 400;
    throw err;
  }
  if (cId === dId) {
    const err = new Error('You cannot send a debt reminder to yourself');
    err.status = 400;
    throw err;
  }

  const { isHistoricalParticipant } = await helpers.checkParticipation(cId, gId);
  if (!isHistoricalParticipant) {
    const err = new Error('You are not a member of this group');
    err.status = 403;
    throw err;
  }

  const ledger = await helpers.getGroupLedger(gId);
  const settlement = (ledger.settlements || []).find(
    (s) => String(s.from?.id || s.from?.userId) === dId && String(s.to?.id || s.to?.userId) === cId && Number(s.amount || 0) >= 0.01
  );

  if (!settlement) {
    const err = new Error('No unsettled balance found for this member');
    err.status = 400;
    throw err;
  }

  const pendingClaim = await Payment.findOne({
    group: gId,
    from: dId,
    to: cId,
    method: 'upi_direct',
    status: 'payer_claimed',
  }).select('_id');

  if (pendingClaim) {
    const err = new Error('This member has already claimed payment; please review their claim instead');
    err.status = 400;
    throw err;
  }

  const cutoff = new Date(asOfDate.getTime() - MANUAL_COOLDOWN_MS);
  const recentReminder = await Notification.findOne({
    recipient: dId,
    sender: cId,
    type: 'debt_reminder',
    'data.groupId': gId,
    createdAt: { $gte: cutoff },
  }).sort({ createdAt: -1 });

  if (recentReminder) {
    const nextAllowedAt = new Date(new Date(recentReminder.createdAt).getTime() + MANUAL_COOLDOWN_MS);
    const hoursRemaining = Math.max(1, Math.ceil((nextAllowedAt.getTime() - asOfDate.getTime()) / (60 * 60 * 1000)));
    const err = new Error(`Reminder already sent recently. Try again in ${hoursRemaining}h.`);
    err.status = 429;
    err.nextAllowedAt = nextAllowedAt.toISOString();
    throw err;
  }

  const creditorName = settlement.to?.name || ledger.nameMap?.[cId] || 'A group member';
  const debtorName = settlement.from?.name || ledger.nameMap?.[dId] || 'Member';
  const groupName = ledger.group?.name || 'your group';
  const amount = Number(settlement.amount);
  const ageDays = Number(settlement.ageDays || 0);

  let title = `Payment reminder in ${groupName}`;
  let body;
  if (ageDays >= 30) {
    const months = Math.floor(ageDays / 30);
    const label = months === 1 ? '1 month' : `${months} months`;
    title = `Reminder (${label} overdue): ${groupName}`;
    body = `${creditorName} reminded you: it's been ${label} (${ageDays} days) — you still owe ₹${amount.toFixed(2)} in ${groupName}.`;
  } else if (ageDays >= 15) {
    title = `Reminder (${ageDays}d overdue): ${groupName}`;
    body = `${creditorName} reminded you: it's been ${ageDays} days — you still owe ₹${amount.toFixed(2)} in ${groupName}.`;
  } else {
    body = `${creditorName} sent a friendly reminder to settle ₹${amount.toFixed(2)} in ${groupName}.`;
  }

  const minuteBucket = Math.floor(asOfDate.getTime() / 60000);
  const dedupeKey = `manual_reminder:${dId}:${cId}:${gId}:${minuteBucket}`;

  const notificationResult = await notificationService.createNotification({
    recipient: dId,
    sender: cId,
    type: 'debt_reminder',
    title,
    body,
    data: {
      groupId: gId,
      type: 'debt_reminder',
      amount,
    },
    dedupeKey,
    sendPush: true,
  });

  return {
    sent: Boolean(notificationResult && notificationResult.created !== false),
    pushSent: Boolean(notificationResult?.pushSent),
    message: `Reminder sent to ${debtorName}`,
    remindedAt: asOfDate.toISOString(),
  };
}

module.exports = {
  findOutstandingDebts,
  sendDebtReminders,
  ensureUserDebtReminders,
  sendManualDebtReminder,
  buildMilestoneReminder,
  __setIsJobRunning: (val) => { isJobRunning = val; },
  __getIsJobRunning: () => isJobRunning,
  __clearUserSweepCache: () => { lastUserSweepAt.clear(); activeUserSweeps.clear(); },
};
