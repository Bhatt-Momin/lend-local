function signToken(userId) {
  const jwt = require('jsonwebtoken');
  const crypto = require('crypto');
  return jwt.sign(
    { id: userId, sessionId: crypto.randomUUID(), iatMs: Date.now() },
    process.env.JWT_SECRET,
    {
      expiresIn: process.env.JWT_EXPIRES_IN || '7d',
    }
  );
}

function getOverdueStage(ageDays) {
  const days = Number(ageDays) || 0;
  if (days >= 30) return '1m';
  if (days >= 15) return '15d';
  return 'none';
}

function getIdStr(entity) {
  if (!entity) return null;
  if (typeof entity === 'string') return entity;
  return (entity._id || entity.id || entity).toString();
}

function resolveExpenseAllocations(ex, strict = true) {
  const expenseAmountPaise = Math.round(Number(ex.amount || 0) * 100);

  let payersList = [];
  if (Array.isArray(ex.payers) && ex.payers.length > 0) {
    payersList = ex.payers
      .map((p) => ({
        userId: getIdStr(p.user),
        amountPaise: Math.round(Number(p.amount || 0) * 100),
      }))
      .filter((p) => p.userId && p.amountPaise > 0);
  }
  if (payersList.length === 0) {
    const payerId = getIdStr(ex.paidBy);
    if (payerId) {
      payersList = [{ userId: payerId, amountPaise: expenseAmountPaise }];
    }
  }

  if (!Array.isArray(ex.splits) || ex.splits.length === 0) {
    if (strict && expenseAmountPaise > 0) {
      throw new Error(
        `Data integrity error: Expense "${ex.description || ex._id || 'unknown'}" has no split allocations`
      );
    }
    return { expenseAmountPaise, payersList, splitSharesPaise: [] };
  }

  const splitSharesPaise = ex.splits.map((s) => Math.round(Number(s.share || 0) * 100));
  const totalSplitPaise = splitSharesPaise.reduce((acc, p) => acc + p, 0);

  const diff = expenseAmountPaise - totalSplitPaise;
  if (diff !== 0) {
    const activeSplits = ex.splits.filter((s) => Number(s.share || 0) > 0);
    const activeCount = activeSplits.length;
    const rawShares = activeSplits.map((s) => Number(s.share || 0));
    const maxShare = rawShares.length > 0 ? Math.max(...rawShares) : 0;
    const minShare = rawShares.length > 0 ? Math.min(...rawShares) : 0;
    const sharesVirtuallyEqual = (maxShare - minShare) <= 0.01 + 1e-9;
    const isLegacyEqual = (ex.splitType === 'equal' || !ex.splitType) && sharesVirtuallyEqual;

    if (isLegacyEqual && activeCount > 0 && Math.abs(diff) < activeCount) {
      const step = diff > 0 ? 1 : -1;
      let count = Math.abs(diff);
      for (let i = 0; i < ex.splits.length && count > 0; i++) {
        if (splitSharesPaise[i] > 0 && splitSharesPaise[i] + step >= 0) {
          splitSharesPaise[i] += step;
          count--;
        }
      }
      if (strict && count > 0) {
        throw new Error(
          `Data integrity error: Expense "${ex.description || ex._id || 'unknown'}" has unreconcilable allocations (allocated ₹${(totalSplitPaise / 100).toFixed(2)} of ₹${(expenseAmountPaise / 100).toFixed(2)})`
        );
      }
    } else if (strict) {
      throw new Error(
        `Data integrity error: Expense "${ex.description || ex._id || 'unknown'}" has unreconcilable allocations (allocated ₹${(totalSplitPaise / 100).toFixed(2)} of ₹${(expenseAmountPaise / 100).toFixed(2)})`
      );
    }
  }

  return { expenseAmountPaise, payersList, splitSharesPaise };
}

/**
 * Computes the oldest unpaid charge date per unordered user pair using FIFO settlement matching.
 * Supports single-payer, multi-payer, partial settlements, and direction reversals.
 */
function computePairwiseDebtAges({ expenses = [], payments = [], asOfDate = new Date() } = {}) {
  const MS_PER_DAY = 24 * 60 * 60 * 1000;
  const eventsByPair = new Map();

  const pushPairEvent = (fromId, toId, amountPaise, date, kind) => {
    if (!fromId || !toId || fromId === toId || amountPaise <= 0) return;
    const [u1, u2] = fromId < toId ? [fromId, toId] : [toId, fromId];
    const key = `${u1}:${u2}`;
    if (!eventsByPair.has(key)) eventsByPair.set(key, []);
    eventsByPair.get(key).push({
      dir: fromId === u1 ? 1 : -1, // 1 means u1 -> u2 obligation; -1 means u2 -> u1 obligation
      amountPaise,
      date,
      kind,
    });
  };

  for (const ex of expenses) {
    const rawDate = ex.date || ex.createdAt;
    const parsedDate = rawDate ? new Date(rawDate) : null;
    const validDate = parsedDate && !isNaN(parsedDate.getTime()) ? parsedDate : null;

    const { expenseAmountPaise, payersList, splitSharesPaise } = resolveExpenseAllocations(ex, false);
    if (!Array.isArray(ex.splits) || ex.splits.length === 0) continue;

    for (let i = 0; i < ex.splits.length; i++) {
      const splitUserId = getIdStr(ex.splits[i].user);
      const sharePaise = splitSharesPaise[i];
      if (!splitUserId || sharePaise <= 0) continue;

      if (payersList.length === 1) {
        const singlePayerId = payersList[0].userId;
        if (singlePayerId && splitUserId !== singlePayerId) {
          pushPairEvent(splitUserId, singlePayerId, sharePaise, validDate, 0);
        }
      } else if (payersList.length > 1 && expenseAmountPaise > 0) {
        for (const p of payersList) {
          if (p.userId && p.userId !== splitUserId && p.amountPaise > 0) {
            const portionPaise = Math.round(sharePaise * (p.amountPaise / expenseAmountPaise));
            if (portionPaise > 0) {
              pushPairEvent(splitUserId, p.userId, portionPaise, validDate, 0);
            }
          }
        }
      }
    }
  }

  for (const p of payments) {
    if (p.status !== 'paid' && p.status !== 'recipient_confirmed') continue;
    const fromId = getIdStr(p.from);
    const toId = getIdStr(p.to);
    const amtPaise = Math.round(Number(p.amount || 0) * 100);
    if (!fromId || !toId || fromId === toId || amtPaise <= 0) continue;

    const rawPayDate = p.confirmedAt || p.updatedAt || p.createdAt;
    const parsedPayDate = rawPayDate ? new Date(rawPayDate) : null;
    const validPayDate = parsedPayDate && !isNaN(parsedPayDate.getTime()) ? parsedPayDate : null;
    // Paying fromId -> toId offsets fromId's obligation to toId (same direction as toId charging fromId)
    pushPairEvent(toId, fromId, amtPaise, validPayDate, 1);
  }

  const refMs = asOfDate.getTime();
  const ageMap = new Map();

  for (const [key, events] of eventsByPair.entries()) {
    events.sort((a, b) => {
      const ta = a.date ? a.date.getTime() : 0;
      const tb = b.date ? b.date.getTime() : 0;
      return ta - tb || a.kind - b.kind;
    });

    const queue = [];
    let ownerDir = 0;

    for (const ev of events) {
      let rem = ev.amountPaise;
      if (queue.length === 0 || ownerDir === ev.dir) {
        ownerDir = ev.dir;
        queue.push({ date: ev.date, amountPaise: rem });
      } else {
        while (rem > 0 && queue.length > 0) {
          if (queue[0].amountPaise <= rem) {
            rem -= queue[0].amountPaise;
            queue.shift();
          } else {
            queue[0].amountPaise -= rem;
            rem = 0;
          }
        }
        if (queue.length === 0) {
          if (rem > 0) {
            ownerDir = ev.dir;
            queue.push({ date: ev.date, amountPaise: rem });
          } else {
            ownerDir = 0;
          }
        }
      }
    }

    if (queue.length > 0 && ownerDir !== 0) {
      const [u1, u2] = key.split(':');
      const debtorId = ownerDir === 1 ? u1 : u2;
      const creditorId = ownerDir === 1 ? u2 : u1;
      const oldestDate = queue[0].date;
      const ageDays = oldestDate
        ? Math.max(0, Math.floor((refMs - oldestDate.getTime()) / MS_PER_DAY))
        : 0;
      ageMap.set(`${debtorId}->${creditorId}`, {
        oldestUnpaidDate: oldestDate ? oldestDate.toISOString() : null,
        ageDays,
        overdueStage: getOverdueStage(ageDays),
      });
    }
  }

  return ageMap;
}

/**
 * Authoritative ledger calculation using exact integer paise arithmetic.
 * Accounting rule:
 * net = expense amounts paid − allocated expense shares
 *       + confirmed settlements sent − confirmed settlements received.
 *
 * Positive = member should receive money (creditor)
 * Negative = member owes money (debtor)
 * Net group balance sums identically to zero.
 */
function calculateLedger({ expenses = [], payments = [], members = [], nameMap = {}, asOfDate = new Date() }) {
  const netPaise = {};
  const pairwiseNetPaise = {};

  const getPairKey = (id1, id2) => (id1 < id2 ? `${id1}:${id2}` : `${id2}:${id1}`);

  const addDirectDebt = (debtorId, creditorId, amountPaise) => {
    if (!debtorId || !creditorId || debtorId === creditorId || amountPaise === 0) return;
    const key = getPairKey(debtorId, creditorId);
    if (pairwiseNetPaise[key] === undefined) pairwiseNetPaise[key] = 0;
    if (debtorId < creditorId) {
      pairwiseNetPaise[key] += amountPaise;
    } else {
      pairwiseNetPaise[key] -= amountPaise;
    }
  };

  members.forEach((m) => {
    const id = getIdStr(m);
    if (id) netPaise[id] = 0;
  });

  let totalSpentPaise = 0;

  for (const ex of expenses) {
    const { expenseAmountPaise, payersList, splitSharesPaise } = resolveExpenseAllocations(ex, true);
    totalSpentPaise += expenseAmountPaise;

    // Credit each payer with their contributed amount
    for (const p of payersList) {
      if (netPaise[p.userId] === undefined) netPaise[p.userId] = 0;
      netPaise[p.userId] += p.amountPaise;
    }

    if (!Array.isArray(ex.splits) || ex.splits.length === 0) {
      continue;
    }

    for (let i = 0; i < ex.splits.length; i++) {
      const s = ex.splits[i];
      const splitUserId = getIdStr(s.user);
      const sharePaise = splitSharesPaise[i];
      if (splitUserId) {
        if (netPaise[splitUserId] === undefined) netPaise[splitUserId] = 0;
        netPaise[splitUserId] -= sharePaise;

        // Direct debt: non-payer participant owes payer(s) their share (payer owes self creates no debt)
        if (payersList.length === 1) {
          const singlePayerId = payersList[0].userId;
          if (singlePayerId && splitUserId !== singlePayerId && sharePaise > 0) {
            addDirectDebt(splitUserId, singlePayerId, sharePaise);
          }
        } else if (payersList.length > 1 && sharePaise > 0 && expenseAmountPaise > 0) {
          for (const p of payersList) {
            if (p.userId && p.userId !== splitUserId && p.amountPaise > 0) {
              const portionPaise = Math.round(sharePaise * (p.amountPaise / expenseAmountPaise));
              if (portionPaise > 0) {
                addDirectDebt(splitUserId, p.userId, portionPaise);
              }
            }
          }
        }
      }
    }
  }

  for (const p of payments) {
    const status = p.status;
    if (status !== 'paid' && status !== 'recipient_confirmed') {
      continue;
    }

    const fromId = getIdStr(p.from);
    const toId = getIdStr(p.to);
    const amtPaise = Math.round(Number(p.amount || 0) * 100);

    if (fromId && toId && fromId !== toId && amtPaise > 0) {
      if (netPaise[fromId] === undefined) netPaise[fromId] = 0;
      if (netPaise[toId] === undefined) netPaise[toId] = 0;

      netPaise[fromId] += amtPaise;
      netPaise[toId] -= amtPaise;

      // Confirmed settlement: fromId pays toId, reducing direct debt from fromId to toId
      addDirectDebt(fromId, toId, -amtPaise);
    }
  }

  const balances = Object.entries(netPaise).map(([userId, paise]) => ({
    userId,
    name: nameMap[userId] || 'Unknown',
    net: paise / 100,
  }));

  const debtAges = computePairwiseDebtAges({ expenses, payments, asOfDate });

  // Direct pairwise settlements enriched with FIFO debt age metadata
  const settlements = [];

  for (const [key, netPaiseValue] of Object.entries(pairwiseNetPaise)) {
    if (netPaiseValue === 0) continue;
    const [u1, u2] = key.split(':');

    const debtorId = netPaiseValue > 0 ? u1 : u2;
    const creditorId = netPaiseValue > 0 ? u2 : u1;
    const absPaise = Math.abs(netPaiseValue);
    const ageInfo = debtAges.get(`${debtorId}->${creditorId}`) || {
      oldestUnpaidDate: null,
      ageDays: 0,
      overdueStage: 'none',
    };

    settlements.push({
      from: { id: debtorId, userId: debtorId, name: nameMap[debtorId] || 'Unknown' },
      to: { id: creditorId, userId: creditorId, name: nameMap[creditorId] || 'Unknown' },
      amount: absPaise / 100,
      oldestUnpaidDate: ageInfo.oldestUnpaidDate,
      ageDays: ageInfo.ageDays,
      overdueStage: ageInfo.overdueStage,
    });
  }

  // Sort settlements deterministically: amount desc, from.id asc, to.id asc
  settlements.sort((a, b) => {
    if (Math.round(b.amount * 100) !== Math.round(a.amount * 100)) {
      return Math.round(b.amount * 100) - Math.round(a.amount * 100);
    }
    if (a.from.id !== b.from.id) return a.from.id.localeCompare(b.from.id);
    return a.to.id.localeCompare(b.to.id);
  });

  return { balances, settlements, totalSpent: totalSpentPaise / 100 };
}

/**
 * Compute net balances from expenses and optional payments.
 * Authorized wrapper around calculateLedger.
 */
function computeBalances(expenses, members, payments = []) {
  const nameMap = {};
  members.forEach((m) => {
    const id = (m._id || m.id || m).toString();
    if (m.name) nameMap[id] = m.name;
  });
  expenses.forEach((ex) => {
    if (ex.paidBy && ex.paidBy.name) {
      nameMap[(ex.paidBy._id || ex.paidBy.id || ex.paidBy).toString()] = ex.paidBy.name;
    }
    if (Array.isArray(ex.payers)) {
      ex.payers.forEach((p) => {
        if (p.user && p.user.name) {
          nameMap[(p.user._id || p.user.id || p.user).toString()] = p.user.name;
        }
      });
    }
    if (Array.isArray(ex.splits)) {
      ex.splits.forEach((s) => {
        if (s.user && s.user.name) {
          nameMap[(s.user._id || s.user.id || s.user).toString()] = s.user.name;
        }
      });
    }
  });

  return calculateLedger({ expenses, payments, members, nameMap });
}

/**
 * Shared payment amount validation logic for both direct UPI and Razorpay.
 * Enforces integer paise arithmetic, positive numbers, min ₹0.01,
 * maximum of 2 decimal places, and caps at authorized settlement amount.
 */
function validatePaymentAmount(amount, authorizedAmount) {
  if (amount === undefined || amount === null || (typeof amount === 'string' && amount.trim() === '')) {
    return { valid: false, message: 'Payment amount is required' };
  }

  // Reject unsupported input types (e.g. booleans, arrays, objects)
  if (typeof amount !== 'number' && typeof amount !== 'string') {
    return { valid: false, message: 'Valid numeric amount is required' };
  }

  let numericAmount;

  if (typeof amount === 'string') {
    const trimmed = amount.trim();
    if (!/^-?\d+(\.\d+)?$/.test(trimmed)) {
      return { valid: false, message: 'Valid numeric amount is required' };
    }
    numericAmount = Number(trimmed);
  } else {
    if (!Number.isFinite(amount) || isNaN(amount)) {
      return { valid: false, message: 'Valid numeric amount is required' };
    }
    numericAmount = amount;
  }

  if (numericAmount < 0.01) {
    return { valid: false, message: 'Amount must be at least ₹0.01' };
  }

  // Check decimal places strictly (at most 2 decimal places)
  if (typeof amount === 'string') {
    const trimmed = amount.trim();
    const dotIndex = trimmed.indexOf('.');
    if (dotIndex !== -1 && trimmed.length - dotIndex - 1 > 2) {
      return { valid: false, message: 'Amount cannot have more than 2 decimal places' };
    }
  } else {
    const str = amount.toString();
    const dotIndex = str.indexOf('.');
    if (dotIndex !== -1 && str.length - dotIndex - 1 > 2) {
      const requestedPaise = Math.round(amount * 100);
      const diff = Math.abs(amount - requestedPaise / 100);
      if (diff > 1e-9) {
        return { valid: false, message: 'Amount cannot have more than 2 decimal places' };
      }
    }
  }

  const requestedPaise = Math.round(numericAmount * 100);

  if (authorizedAmount !== undefined && authorizedAmount !== null) {
    const authorizedPaise = Math.round(Number(authorizedAmount) * 100);
    if (requestedPaise > authorizedPaise) {
      return { valid: false, message: 'Payment exceeds authorized settlement amount' };
    }
  }

  return {
    valid: true,
    numericAmount: requestedPaise / 100,
    requestedPaise,
    paymentAmount: requestedPaise / 100
  };
}

module.exports = {
  signToken,
  computeBalances,
  getGroupLedger,
  getGroupLedgerWithBudget,
  checkParticipation,
  calculateLedger,
  computePairwiseDebtAges,
  getOverdueStage,
  validatePaymentAmount,
};

async function getGroupLedger(groupId) {
  const Group = require('../models/Group');
  const Expense = require('../models/Expense');
  const Payment = require('../models/payment');

  const group = await Group.findById(groupId).populate('members', 'name email');
  if (!group) throw new Error('Group not found');

  const expenses = await Expense.find({ group: groupId })
    .populate('paidBy', 'name')
    .populate('payers.user', 'name')
    .populate('splits.user', 'name');

  const payments = await Payment.find({ group: groupId, status: { $in: ['paid', 'recipient_confirmed'] } })
    .populate('from to');

  // Build a name dictionary fixing the departed member "Unknown" issue
  const nameMap = {};
  group.members.forEach((m) => {
    nameMap[m._id.toString()] = m.name;
  });
  expenses.forEach((ex) => {
    if (ex.paidBy) nameMap[(ex.paidBy._id || ex.paidBy).toString()] = ex.paidBy.name || 'Unknown';
    if (Array.isArray(ex.payers)) {
      ex.payers.forEach((p) => {
        if (p.user) nameMap[(p.user._id || p.user).toString()] = p.user.name || 'Unknown';
      });
    }
    if (ex.splits) {
      ex.splits.forEach((s) => {
        if (s.user) nameMap[(s.user._id || s.user).toString()] = s.user.name || 'Unknown';
      });
    }
  });
  payments.forEach((p) => {
    if (p.from) nameMap[(p.from._id || p.from).toString()] = p.from.name || 'Unknown';
    if (p.to) nameMap[(p.to._id || p.to).toString()] = p.to.name || 'Unknown';
  });

  const { balances, settlements, totalSpent } = calculateLedger({
    expenses,
    payments,
    members: group.members,
    nameMap,
  });

  return { group, expenses, payments, balances, settlements, totalSpent, nameMap };
}

async function getGroupLedgerWithBudget(groupId) {
  const ledger = await getGroupLedger(groupId);
  const now = new Date();
  const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const currentMonthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);

  const currentMonthExpenses = ledger.expenses.filter((ex) => {
    const d = new Date(ex.date);
    return d >= currentMonthStart && d < currentMonthEnd;
  });

  let monthlySpentPaise = 0;
  const categoryBreakdown = {};

  currentMonthExpenses.forEach((ex) => {
    const expenseAmountPaise = Math.round(Number(ex.amount || 0) * 100);
    monthlySpentPaise += expenseAmountPaise;
    const cat = (ex.category || 'General').trim() || 'General';
    categoryBreakdown[cat] = (categoryBreakdown[cat] || 0) + expenseAmountPaise;
  });

  const monthlyLimitPaise = Math.round(Number(ledger.group.budget?.monthlyLimit || 0) * 100);
  const percentageUsed = monthlyLimitPaise > 0
    ? Math.round((monthlySpentPaise / monthlyLimitPaise) * 100)
    : 0;

  return {
    ...ledger,
    monthlySpent: monthlySpentPaise / 100,
    monthlyLimit: ledger.group.budget?.monthlyLimit || 0,
    categoryBreakdown: Object.fromEntries(
      Object.entries(categoryBreakdown).map(([k, v]) => [k, v / 100])
    ),
    percentageUsed,
    alertsSent: ledger.group.budget?.alertsSent || [],
  };
}

async function checkParticipation(userId, groupId) {
  const Group = require('../models/Group');
  const Expense = require('../models/Expense');
  const Payment = require('../models/payment');

  const group = await Group.findById(groupId);
  if (!group) return { isActiveMember: false, isHistoricalParticipant: false };

  const uIdStr = userId.toString();
  const isActiveMember = group.members.some(m => m.toString() === uIdStr);

  if (isActiveMember) {
    return { isActiveMember, isHistoricalParticipant: true };
  }

  const hasExpense = await Expense.exists({
    group: groupId,
    $or: [{ paidBy: userId }, { 'payers.user': userId }, { 'splits.user': userId }]
  });
  if (hasExpense) {
    return { isActiveMember, isHistoricalParticipant: true };
  }

  const hasPayment = await Payment.exists({
    group: groupId,
    status: { $in: ['paid', 'recipient_confirmed'] },
    $or: [{ from: userId }, { to: userId }]
  });
  if (hasPayment) {
    return { isActiveMember, isHistoricalParticipant: true };
  }

  return { isActiveMember, isHistoricalParticipant: false };
}
