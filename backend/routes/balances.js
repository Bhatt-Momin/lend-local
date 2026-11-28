const express = require('express');
const { protect } = require('../middleware/auth');
const { getGroupLedger, checkParticipation } = require('../utils/helpers');
const Notification = require('../models/Notification');

const router = express.Router();

router.use(protect);

router.get('/:groupId', async (req, res) => {
  try {
    const { isActiveMember, isHistoricalParticipant } = await checkParticipation(req.user._id, req.params.groupId);

    if (!isHistoricalParticipant) {
      return res.status(403).json({ message: 'You are not a member of this group' });
    }

    const ledger = await getGroupLedger(req.params.groupId);

    let balances = ledger.balances;
    let settlements = ledger.settlements;
    let visibleTotalSpent = ledger.totalSpent;
    let visibleExpenseCount = ledger.expenses.length;

    if (!isActiveMember) {
      const uIdStr = req.user._id.toString();
      balances = balances.filter(b => b.userId === uIdStr);
      settlements = settlements.filter(s => s.from.id === uIdStr || s.to.id === uIdStr);

      const visibleExpenses = ledger.expenses.filter(e =>
        (e.paidBy && e.paidBy._id.toString() === uIdStr) ||
        (Array.isArray(e.payers) && e.payers.some(p => p.user && p.user._id.toString() === uIdStr)) ||
        (e.splits && e.splits.some(s => s.user && s.user._id.toString() === uIdStr))
      );

      visibleExpenseCount = visibleExpenses.length;
      visibleTotalSpent = visibleExpenses.reduce((sum, ex) => sum + Number(ex.amount), 0);
    }

    // Attach latest reminder timestamp within the 24h cooldown window per pair (non-fatal)
    if (settlements.length > 0) {
      try {
        const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const recentReminders = await Notification.find({
          type: 'debt_reminder',
          'data.groupId': String(req.params.groupId),
          createdAt: { $gte: cutoff },
        })
          .sort({ createdAt: -1 })
          .select('recipient sender createdAt')
          .lean();

        const remindedMap = new Map();
        for (const r of recentReminders) {
          if (!r.recipient || !r.sender) continue;
          const key = `${r.recipient}->${r.sender}`;
          if (!remindedMap.has(key)) {
            remindedMap.set(key, r.createdAt);
          }
        }

        settlements = settlements.map((s) => {
          const remindedAt = remindedMap.get(`${s.from.id}->${s.to.id}`) || null;
          return remindedAt ? { ...s, lastRemindedAt: new Date(remindedAt).toISOString() } : s;
        });
      } catch (remErr) {
        console.warn('Reminder timestamp lookup failed (non-fatal):', remErr?.message);
      }
    }

    res.json({
      groupId: ledger.group._id,
      groupName: ledger.group.name,
      totalSpent: visibleTotalSpent,
      expenseCount: visibleExpenseCount,
      balances,
      settlements,
    });
  } catch (err) {
    console.error('Balance error:', err);
    res.status(500).json({ message: err.message || 'Failed to compute balances' });
  }
});

module.exports = router;
