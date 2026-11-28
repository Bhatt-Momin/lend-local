const express = require('express');
const Group = require('../models/Group');
const User = require('../models/User');
const Expense = require('../models/Expense');
const { protect } = require('../middleware/auth');
const { getGroupLedger, checkParticipation } = require('../utils/helpers');
const Payment = require('../models/payment');

const router = express.Router();

router.use(protect);

// List groups for current user (with summary balances)
router.get('/', async (req, res) => {
  try {
    const expenseGroupIds = await Expense.distinct('group', {
      $or: [{ paidBy: req.user._id }, { 'payers.user': req.user._id }, { 'splits.user': req.user._id }],
    });
    const paymentGroupIds = await Payment.distinct('group', { $or: [{ from: req.user._id }, { to: req.user._id }] });

    const groups = await Group.find({
      $or: [
        { members: req.user._id },
        { _id: { $in: [...expenseGroupIds, ...paymentGroupIds] } }
      ]
    })
      .populate('members', 'name email')
      .populate('createdBy', 'name email')
      .sort({ updatedAt: -1 });

    const enriched = await Promise.all(
      groups.map(async (g) => {
        const ledger = await getGroupLedger(g._id);
        const mine = ledger.balances.find((b) => b.userId === req.user._id.toString());
        const isActiveMember = g.members.some(m => m._id.equals(req.user._id));

        const myBalance = mine ? mine.net : 0;
        const uIdStr = req.user._id.toString();
        const hasDirectDebt = ledger.settlements.some(s => s.from.id === uIdStr || s.to.id === uIdStr);

        if (!isActiveMember && Math.abs(myBalance) < 0.01 && !hasDirectDebt) {
          return null; // Skip if departed and no outstanding balance or direct debts
        }

        const settlements = isActiveMember
          ? ledger.settlements
          : ledger.settlements.filter(s => s.from.id === uIdStr || s.to.id === uIdStr);

        let visibleExpenseCount = ledger.expenses.length;
        if (!isActiveMember) {
          visibleExpenseCount = ledger.expenses.filter(e =>
            (e.paidBy && e.paidBy._id.toString() === uIdStr) ||
            (e.splits && e.splits.some(s => s.user && s.user._id.toString() === uIdStr))
          ).length;
        }

        return {
          id: g._id,
          name: g.name,
          description: g.description,
          memberCount: g.members.length,
          members: g.members.map((m) => {
            const memberObj = {
              id: m._id,
              name: m.name,
            };
            if (isActiveMember) {
              memberObj.email = m.email;
            }
            return memberObj;
          }),
          createdBy: isActiveMember ? g.createdBy : {
            _id: g.createdBy._id,
            name: g.createdBy.name
          },
          myBalance,
          settlements,
          expenseCount: visibleExpenseCount,
          updatedAt: g.updatedAt,
          createdAt: g.createdAt,
          isActiveMember,
          hasOutstandingBalance: Math.abs(myBalance) >= 0.01 || hasDirectDebt
        };
      })
    );

    res.json({ groups: enriched.filter(g => g !== null) });
  } catch (err) {
    res.status(500).json({ message: err.message || 'Failed to load groups' });
  }
});

// Create group
router.post('/', async (req, res) => {
  try {
    const { name, description, memberEmails } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ message: 'Group name is required' });
    }

    const memberIds = new Set([req.user._id.toString()]);

    if (Array.isArray(memberEmails) && memberEmails.length) {
      const emails = memberEmails
        .map((e) => String(e).toLowerCase().trim())
        .filter(Boolean);

      const users = await User.find({ email: { $in: emails } });
      const found = new Set(users.map((u) => u.email));
      const missing = emails.filter((e) => !found.has(e));

      if (missing.length) {
        return res.status(400).json({
          message: `No account found for: ${missing.join(', ')}. Ask them to register first.`,
        });
      }

      users.forEach((u) => memberIds.add(u._id.toString()));
    }

    const group = await Group.create({
      name: name.trim(),
      description: (description || '').trim(),
      createdBy: req.user._id,
      members: [...memberIds],
    });

    const populated = await Group.findById(group._id)
      .populate('members', 'name email')
      .populate('createdBy', 'name email');

    res.status(201).json({
      group: {
        id: populated._id,
        name: populated.name,
        description: populated.description,
        members: populated.members.map((m) => ({
          id: m._id,
          name: m.name,
          email: m.email,
        })),
        createdBy: populated.createdBy,
      },
    });
  } catch (err) {
    res.status(500).json({ message: err.message || 'Failed to create group' });
  }
});

// Get single group
router.get('/:id', async (req, res) => {
  try {
    const group = await Group.findById(req.params.id)
      .populate('members', 'name email')
      .populate('createdBy', 'name email');

    if (!group) {
      return res.status(404).json({ message: 'Group not found' });
    }

    const { isActiveMember, isHistoricalParticipant } = await checkParticipation(req.user._id, req.params.id);

    if (!isHistoricalParticipant) {
      return res.status(403).json({ message: 'You are not a member of this group' });
    }

    let membersData = group.members.map((m) => ({
      id: m._id,
      name: m.name,
      email: m.email,
    }));

    let createdByData = {
      id: group.createdBy._id,
      name: group.createdBy.name,
      email: group.createdBy.email,
    };

    if (!isActiveMember) {
      membersData = group.members.map(m => ({ id: m._id, name: m.name, email: "" }));
      createdByData = {
        id: group.createdBy._id,
        name: group.createdBy.name
      };
    }

    res.json({
      group: {
        id: group._id,
        name: group.name,
        description: group.description,
        members: membersData,
        createdBy: createdByData,
        updatedAt: group.updatedAt,
        createdAt: group.createdAt,
        isActiveMember
      },
    });
  } catch (err) {
    res.status(500).json({ message: err.message || 'Server Error' });
  }
});

// Add member by email
router.post('/:id/members', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ message: 'Email is required' });
    }

    const group = await Group.findById(req.params.id);
    if (!group) {
      return res.status(404).json({ message: 'Group not found' });
    }

    if (!group.members.some((m) => m.equals(req.user._id))) {
      return res.status(403).json({ message: 'You are not a member of this group' });
    }

    const user = await User.findOne({ email: email.toLowerCase().trim() });
    if (!user) {
      return res.status(404).json({ message: 'No user registered with that email' });
    }

    if (group.members.some((m) => m.equals(user._id))) {
      return res.status(400).json({ message: 'User is already a member' });
    }

    group.members.push(user._id);
    await group.save();

    res.json({
      message: 'Member added successfully',
      member: {
        id: user._id,
        name: user.name,
        email: user.email,
      },
    });
  } catch (err) {
    res.status(500).json({ message: err.message || 'Failed to add member' });
  }
});

// =====================================================
// LEAVE GROUP
// =====================================================

router.delete('/:id/members/me', async (req, res) => {
  try {
    const group = await Group.findById(req.params.id);

    if (!group) {
      return res.status(404).json({ message: 'Group not found' });
    }

    if (!group.members.some((m) => m.equals(req.user._id))) {
      return res.status(403).json({ message: 'You are not a member of this group' });
    }

    if (group.createdBy.equals(req.user._id)) {
      return res.status(400).json({ message: 'Group creator cannot leave' });
    }

    const ledger = await getGroupLedger(group._id);
    const userIdStr = req.user._id.toString();
    const hasUnsettledDirectDebts = ledger.settlements.some(
      (s) => s.from.id === userIdStr || s.to.id === userIdStr
    );

    if (hasUnsettledDirectDebts) {
      return res.status(400).json({ message: 'You must settle your balance before leaving the group.' });
    }

    group.members.pull(req.user._id);
    await group.save();

    res.json({ message: 'Successfully left the group' });
  } catch (err) {
    res.status(500).json({ message: err.message || 'Failed to leave group' });
  }
});


// =====================================================
// DELETE GROUP
// =====================================================

router.delete('/:id', async (req, res) => {
  try {
    const group = await Group.findById(req.params.id);

    if (!group) {
      return res.status(404).json({ message: 'Group not found' });
    }

    if (!group.createdBy.equals(req.user._id)) {
      return res.status(403).json({ message: 'Only the group creator can delete this group.' });
    }

    const ledger = await getGroupLedger(group._id);
    const hasUnsettled = ledger.balances.some((b) => Math.abs(b.net) >= 0.01);

    if (hasUnsettled) {
      return res.status(400).json({ message: 'All balances must be settled before deleting the group.' });
    }

    await Expense.deleteMany({ group: group._id });
    await Payment.deleteMany({ group: group._id });
    await Group.findByIdAndDelete(group._id);

    res.json({ message: 'Group and all associated records permanently deleted.' });
  } catch (err) {
    res.status(500).json({ message: err.message || 'Failed to delete group' });
  }
});
// =====================================================
// RENAME / UPDATE GROUP
// =====================================================

const handleRenameGroup = async (req, res) => {
  try {
    const { name } = req.body;
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ message: 'Group name is required' });
    }

    const trimmedName = name.trim();
    if (trimmedName.length > 100) {
      return res.status(400).json({ message: 'Group name must be 100 characters or less' });
    }

    const group = await Group.findById(req.params.id);
    if (!group) {
      return res.status(404).json({ message: 'Group not found' });
    }

    if (!group.createdBy.equals(req.user._id)) {
      return res.status(403).json({ message: 'Only the group creator can rename this group.' });
    }

    group.name = trimmedName;
    group.updatedAt = new Date();
    await group.save();

    res.json({
      message: 'Group renamed successfully',
      group: {
        id: group._id,
        name: group.name,
        description: group.description,
        updatedAt: group.updatedAt,
      },
    });
  } catch (err) {
    res.status(500).json({ message: err.message || 'Failed to rename group' });
  }
};

// =====================================================
// BUDGET MANAGEMENT
// =====================================================

router.get('/:id/budget', async (req, res) => {
  try {
    const groupId = req.params.id;
    const { isActiveMember, isHistoricalParticipant } = await checkParticipation(req.user._id, groupId);
    if (!isHistoricalParticipant) {
      return res.status(403).json({ message: 'You are not a member of this group' });
    }

    const group = await Group.findById(groupId);
    if (!group) {
      return res.status(404).json({ message: 'Group not found' });
    }

    const now = new Date();
    const currentMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const currentMonthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);

    const currentMonthExpenses = await Expense.find({
      group: groupId,
      date: { $gte: currentMonthStart, $lt: currentMonthEnd },
    });

    let monthlySpentPaise = 0;
    const categoryBreakdown = {};

    currentMonthExpenses.forEach((ex) => {
      const expenseAmountPaise = Math.round(Number(ex.amount || 0) * 100);
      monthlySpentPaise += expenseAmountPaise;
      const cat = (ex.category || 'General').trim() || 'General';
      categoryBreakdown[cat] = (categoryBreakdown[cat] || 0) + expenseAmountPaise;
    });

    const monthlyLimitPaise = Math.round(Number(group.budget?.monthlyLimit || 0) * 100);
    const percentageUsed = monthlyLimitPaise > 0
      ? Math.round((monthlySpentPaise / monthlyLimitPaise) * 100)
      : 0;

    const catLimitsObj = group.budget?.categoryLimits ? Object.fromEntries(group.budget.categoryLimits) : {};

    res.json({
      monthlyLimit: group.budget?.monthlyLimit || 0,
      categoryLimits: catLimitsObj,
      currentMonthSpent: monthlySpentPaise / 100,
      categoryBreakdown: Object.entries(categoryBreakdown).map(([cat, paise]) => {
        const catLimitPaise = Math.round(Number(catLimitsObj[cat] || 0) * 100);
        return {
          category: cat,
          amount: paise / 100,
          percentageUsed: catLimitPaise > 0 ? Math.round((paise / catLimitPaise) * 100) : 0,
        };
      }),
      percentageUsed,
      alertsSent: group.budget?.alertsSent || [],
    });
  } catch (err) {
    res.status(500).json({ message: err.message || 'Failed to load group budget' });
  }
});

router.put('/:id/budget', async (req, res) => {
  try {
    const groupId = req.params.id;
    const group = await Group.findById(groupId);
    if (!group) {
      return res.status(404).json({ message: 'Group not found' });
    }

    if (!group.members.some((m) => m.equals(req.user._id))) {
      return res.status(403).json({ message: 'You are not a member of this group' });
    }

    const { monthlyLimit, categoryLimits } = req.body;

    if (monthlyLimit !== undefined) {
      const limitNum = Number(monthlyLimit);
      if (isNaN(limitNum) || limitNum < 0) {
        return res.status(400).json({ message: 'Monthly limit must be a non-negative number' });
      }
      if (Math.round(limitNum * 100) !== Number((limitNum * 100).toFixed(0))) {
        return res.status(400).json({ message: 'Monthly limit cannot have more than 2 decimal places' });
      }
      if (!group.budget) group.budget = {};
      group.budget.monthlyLimit = limitNum;
    }

    if (categoryLimits !== undefined && typeof categoryLimits === 'object' && categoryLimits !== null) {
      if (!group.budget) group.budget = {};
      const catMap = new Map();
      for (const [cat, limit] of Object.entries(categoryLimits)) {
        const catNum = Number(limit);
        if (isNaN(catNum) || catNum < 0) {
          return res.status(400).json({ message: `Limit for ${cat} must be a non-negative number` });
        }
        catMap.set(cat, catNum);
      }
      group.budget.categoryLimits = catMap;
    }

    group.updatedAt = new Date();
    await group.save();

    res.json({
      message: 'Budget updated successfully',
      budget: {
        monthlyLimit: group.budget.monthlyLimit || 0,
        categoryLimits: group.budget.categoryLimits ? Object.fromEntries(group.budget.categoryLimits) : {},
      },
    });
  } catch (err) {
    res.status(500).json({ message: err.message || 'Failed to update budget' });
  }
});

router.patch('/:id', handleRenameGroup);
router.put('/:id', handleRenameGroup);

module.exports = router;
