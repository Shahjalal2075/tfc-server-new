const { round2 } = require('../lib/money');

const REASONS = ['Top-up', 'Refund', 'Adjustment', 'Bonus'];
const MAX_AMOUNT = 10000000;

module.exports = function walletRoutes(app, ctx) {
    const { auth: { requireAuth, requireAdmin }, collections: { users, walletTx }, helpers: { requireBody } } = ctx;

    const sortNewest = (list) => [...list].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    // Customer: own balance + real transaction history.
    app.get('/wallet', requireAuth, async (req, res) => {
        const user = await users.findOne({ userCode: req.auth.userCode });
        const transactions = await walletTx.find({ userCode: req.auth.userCode }).toArray();
        res.json({
            balance: round2(Number(user?.walletBalance) || 0),
            transactions: sortNewest(transactions).map(({ _id, ...tx }) => tx),
        });
    });

    // Admin: add or deduct wallet money (top-up, refund, adjustment).
    app.post('/admin/customers/:userCode/wallet', requireAdmin, async (req, res) => {
        if (!requireBody(req, res)) return;
        const { type, reason, note } = req.body;
        const amount = round2(Number(req.body.amount));

        if (!['credit', 'debit'].includes(type) || !REASONS.includes(reason) ||
            !Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT) {
            return res.status(400).json({ code: 'INVALID_INPUT', message: 'Invalid wallet transaction' });
        }

        const { userCode } = req.params;
        if (!(await users.findOne({ userCode }))) return res.status(404).json({ message: 'Customer not found' });

        const filter = type === 'debit' ? { userCode, walletBalance: { $gte: amount } } : { userCode };
        const update = { $inc: { walletBalance: type === 'debit' ? -amount : amount } };
        const result = await users.updateOne(filter, update);
        if (!result.matchedCount) {
            return res.status(409).json({ code: 'INSUFFICIENT_BALANCE', message: 'Customer wallet balance is too low' });
        }

        const after = await users.findOne({ userCode });
        const transaction = {
            txId: `TX${Date.now().toString(36).toUpperCase()}${Math.floor(Math.random() * 1000)}`,
            userCode,
            type,
            amount,
            reason,
            note: String(note || '').slice(0, 300),
            status: 'Success',
            balanceAfter: round2(Number(after.walletBalance) || 0),
            createdBy: req.auth.email,
            createdAt: new Date().toISOString(),
        };
        await walletTx.insertOne({ ...transaction });
        res.status(201).json(transaction);
    });
};
