const { ObjectId } = require('mongodb');
const { sanitizeUser } = require('../lib/auth');
const { isPremium, premiumPeriod } = require('../lib/premium');

module.exports = function premiumRoutes(app, ctx) {
    const {
        auth: { requireAuth, requireAdmin },
        collections: { users, premiumHistory },
        helpers: { requireBody },
    } = ctx;

    // Save the change on the account and return the fresh, safe user.
    const save = async (user, set) => {
        await users.updateOne({ _id: user._id }, { $set: set });
        return sanitizeUser(await users.findOne({ _id: user._id }));
    };
    const log = (user, action, by, extra = {}) =>
        premiumHistory.insertOne({ userCode: user.userCode, action, by, at: new Date().toISOString(), ...extra });
    const decided = (user, status) =>
        user.premiumRequest?.status === 'pending'
            ? { premiumRequest: { ...user.premiumRequest, status, decidedAt: new Date().toISOString() } }
            : {};

    app.post('/premium/apply', requireAuth, async (req, res) => {
        const user = await users.findOne({ _id: new ObjectId(req.auth.sub) });
        if (!user) return res.status(401).json({ message: 'Account no longer exists' });
        if (isPremium(user)) return res.status(409).json({ message: 'You are already a Premium member.' });
        if (user.premiumRequest?.status === 'pending') return res.json(sanitizeUser(user));
        res.status(201).json(await save(user, { premiumRequest: { status: 'pending', at: new Date().toISOString() } }));
    });

    const withCustomer = (handler) => async (req, res) => {
        const user = await users.findOne({ userCode: String(req.params.userCode) });
        if (!user) return res.status(404).json({ message: 'Customer not found' });
        return handler(req, res, user);
    };

    app.post('/admin/customers/:userCode/premium', requireAdmin, withCustomer(async (req, res, user) => {
        if (!requireBody(req, res)) return;
        const period = premiumPeriod(req.body);
        if (!period) return res.status(400).json({ message: 'Choose 1, 3, 6 or 12 months, a future date, or lifetime.' });
        const updated = await save(user, {
            premium: { active: true, since: new Date().toISOString(), until: period.until },
            ...decided(user, 'approved'),
        });
        await log(user, 'granted', req.auth.email, period);
        res.json(updated);
    }));

    app.delete('/admin/customers/:userCode/premium', requireAdmin, withCustomer(async (req, res, user) => {
        if (!user.premium?.active) return res.status(400).json({ message: 'This customer has no Premium to remove.' });
        const updated = await save(user, { premium: { ...user.premium, active: false } });
        await log(user, 'removed', req.auth.email);
        res.json(updated);
    }));

    app.post('/admin/customers/:userCode/premium/reject', requireAdmin, withCustomer(async (req, res, user) => {
        if (user.premiumRequest?.status !== 'pending') return res.status(400).json({ message: 'No pending application.' });
        const updated = await save(user, decided(user, 'rejected'));
        await log(user, 'rejected', req.auth.email);
        res.json(updated);
    }));
};
