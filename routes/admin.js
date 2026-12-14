const { ObjectId } = require('mongodb');
const { needsSplit, splitOrder, buildCharges } = require('../lib/charges');
const { sanitizeUser } = require('../lib/auth');
const { ORDER_STATUSES, timelineEntry } = require('../lib/orderStatus');
const { round2 } = require('../lib/money');

const MAX_PAGE_SIZE = 100;
const MAX_BULK = 100;

// Orders/docs created before createdAt existed still have a timestamp inside their _id.
const createdTime = (doc) =>
    new Date(doc.createdAt || (doc._id ? new ObjectId(String(doc._id)).getTimestamp() : 0));

const newestFirst = (a, b) => createdTime(b) - createdTime(a);

function paginate(list, query) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || 20, 1), MAX_PAGE_SIZE);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    return {
        items: list.slice((page - 1) * limit, page * limit),
        page,
        limit,
        total: list.length,
        pages: Math.max(Math.ceil(list.length / limit), 1),
    };
}

const matchesText = (values, q) => {
    const needle = String(q || '').trim().toLowerCase();
    return !needle || values.some((v) => String(v ?? '').toLowerCase().includes(needle));
};

module.exports = function adminRoutes(app, ctx) {
    const {
        auth: { requireAdmin, signToken },
        collections: { users, orders, payments, reviews, walletTx, errorLogs, premiumHistory, dropship },
        helpers: { requireBody, requireObjectId, limiter, verifyPassword },
    } = ctx;

    const adminLoginLimiter = limiter(15 * 60 * 1000, 10, 'Too many login attempts. Try again later.');

    // ------------------------------------------------------------------- login
    app.post('/admin/login', adminLoginLimiter, async (req, res) => {
        if (!requireBody(req, res)) return;
        const { email, password } = req.body;
        if (typeof email !== 'string' || typeof password !== 'string') {
            return res.status(400).json({ message: 'Email and password are required' });
        }
        const user = await users.findOne({ email: email.trim() });
        // Same answer for "no such user", "wrong password" and "not an admin".
        if (!user || user.role !== 'admin' || !(await verifyPassword(user, password))) {
            return res.status(401).json({ code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' });
        }
        res.json({ token: signToken(user), user: sanitizeUser(user) });
    });

    app.get('/admin/me', requireAdmin, async (req, res) => {
        const user = await users.findOne({ _id: new ObjectId(req.auth.sub) });
        if (!user || user.role !== 'admin') return res.status(401).json({ message: 'Not an admin' });
        res.json(sanitizeUser(user));
    });

    // ------------------------------------------------------------------- stats
    app.get('/admin/stats', requireAdmin, async (_req, res) => {
        const [allOrders, allUsers, pendingErrors] = await Promise.all([
            orders.find().toArray(),
            users.find({ role: 'user' }).toArray(),
            errorLogs.find({ resolved: false }).toArray(),
        ]);

        const byStatus = {};
        const byPayment = {};
        const daily = {};
        const monthly = {};
        let revenue = 0;
        const since = Date.now() - 30 * 24 * 60 * 60 * 1000;

        for (const order of allOrders) {
            byStatus[order.orderStatus] = (byStatus[order.orderStatus] || 0) + 1;
            byPayment[order.paymentStatus] = (byPayment[order.paymentStatus] || 0) + 1;
            const total = Number(order.toPay) || 0;
            if (order.paymentStatus === 'Paid') revenue += total;

            const at = createdTime(order);
            const month = at.toISOString().slice(0, 7);
            monthly[month] = monthly[month] || { month, orders: 0, revenue: 0 };
            monthly[month].orders += 1;
            if (order.paymentStatus === 'Paid') monthly[month].revenue += total;

            if (at.getTime() >= since) {
                const day = at.toISOString().slice(0, 10);
                daily[day] = daily[day] || { day, orders: 0, revenue: 0 };
                daily[day].orders += 1;
                if (order.paymentStatus === 'Paid') daily[day].revenue += total;
            }
        }

        res.json({
            totals: {
                customers: allUsers.length,
                orders: allOrders.length,
                revenue: round2(revenue),
                paymentsToVerify: byPayment.Pending || 0,
                pendingApproval: byStatus.Pending || 0,
                directOrders: allOrders.filter((o) => o.orderType === 'direct').length,
                weightAlerts: allOrders.filter((o) => o.weightMissing && !['Cancelled', 'Delivered'].includes(o.orderStatus)).length,
                openErrors: pendingErrors.length,
                dropshipNew: (await dropship.find({ status: 'new' }).toArray()).length,
                premiumRequests: allUsers.filter((u) => u.premiumRequest?.status === 'pending').length,
            },
            ordersByStatus: byStatus,
            ordersByPayment: byPayment,
            daily: Object.values(daily).sort((a, b) => a.day.localeCompare(b.day)),
            monthly: Object.values(monthly).sort((a, b) => a.month.localeCompare(b.month)),
        });
    });

    // ------------------------------------------------------------------ orders
    // Name + phone shown in lists: guests carry their own details, customers come from their account.
    const contactOf = (order, usersByCode) => {
        if (order.orderType === 'direct') {
            return { name: order.guest?.name || '', phone: order.guest?.phone || '', district: order.guest?.district || '' };
        }
        const user = usersByCode.get(order.userCode);
        return { name: user?.name || '', phone: user?.phone || '', district: '' };
    };

    app.get('/admin/orders', requireAdmin, async (req, res) => {
        const { status, paymentStatus, orderType, q, weightMissing } = req.query;
        const filter = {};
        if (typeof status === 'string' && status) filter.orderStatus = status;
        if (typeof paymentStatus === 'string' && paymentStatus) filter.paymentStatus = paymentStatus;

        let list = await orders.find(filter).toArray();
        if (weightMissing === 'true') list = list.filter((o) => o.weightMissing && !['Cancelled', 'Delivered'].includes(o.orderStatus));
        if (orderType === 'direct') list = list.filter((o) => o.orderType === 'direct');
        if (orderType === 'account') list = list.filter((o) => o.orderType !== 'direct');
        if (q) {
            list = list.filter((o) =>
                matchesText([o.orderId, o.userCode, o.address, o.guest?.name, o.guest?.phone], q));
        }
        list.sort(newestFirst);

        const page = paginate(list, req.query);
        const codes = [...new Set(page.items.filter((o) => o.userCode).map((o) => o.userCode))];
        const found = await Promise.all(codes.map((code) => users.findOne({ userCode: code })));
        const usersByCode = new Map(found.filter(Boolean).map((u) => [u.userCode, u]));
        const latestPayments = await Promise.all(page.items.map(async (o) => {
            const all = await payments.find({ orderId: o.orderId }).toArray();
            return all.sort(newestFirst)[0] || null;
        }));

        res.json({
            ...page,
            items: page.items.map((o, i) => ({
                ...o,
                orderType: o.orderType || 'account',
                contact: contactOf(o, usersByCode),
                latestPayment: latestPayments[i]
                    ? {
                        paymentMethod: latestPayments[i].paymentMethod,
                        transactionId: latestPayments[i].details?.transactionId || '',
                        submittedAt: latestPayments[i].timestamp || latestPayments[i].createdAt,
                    }
                    : null,
            })),
        });
    });

    app.get('/admin/orders/:orderId', requireAdmin, async (req, res) => {
        const order = await orders.findOne({ orderId: String(req.params.orderId) });
        if (!order) return res.status(404).json({ message: 'Order not found' });
        const [account, orderPayments, orderReviews] = await Promise.all([
            order.userCode ? users.findOne({ userCode: order.userCode }) : null,
            Promise.all([order.orderId, order.parentOrderId].filter(Boolean).map((orderId) => payments.find({ orderId }).toArray())).then((l) => l.flat()),
            reviews.find({ orderId: order.orderId }).toArray(),
        ]);
        const direct = order.orderType === 'direct';
        res.json({
            order: { ...order, orderType: order.orderType || 'account' },
            customer: direct
                ? { guest: true, name: order.guest?.name, phone: order.guest?.phone, email: '', userCode: null, district: order.guest?.district }
                : sanitizeUser(account),
            payments: orderPayments,
            reviews: orderReviews,
        });
    });

    async function applyStatus(orderId, status, note, by) {
        const order = await orders.findOne({ orderId: String(orderId) });
        if (!order) return null;
        // Air and Sea travel separately: split when the order is approved.
        if (status === 'Order Placed' && needsSplit(order)) {
            if (order.paymentStatus === 'Pending') return { blocked: 'Approve or reject the payment first, then approve the order.' };
            const parts = splitOrder(order);
            for (const part of parts) {
                part.orderStatus = status;
                part.timeline = [...(order.timeline || []), timelineEntry(status, { note: `${note || 'Approved'} (split from ${order.orderId})`, by })];
            }
            await orders.updateOne({ orderId: order.orderId }, { $set: parts[0] });
            await orders.insertOne(parts[1]);
            return { ...(await orders.findOne({ orderId: parts[0].orderId })), splitInto: parts.map((p) => p.orderId) };
        }
        const update = {
            $set: { orderStatus: status, ...(status === 'Delivered' ? { deliveredAt: new Date().toISOString() } : {}) },
            $push: { timeline: timelineEntry(status, { note, by }) },
        };
        await orders.updateOne({ orderId: order.orderId }, update);
        return orders.findOne({ orderId: order.orderId });
    }

    const validStatus = (value) => typeof value === 'string' && ORDER_STATUSES.includes(value);

    app.patch('/admin/orders/:orderId/status', requireAdmin, async (req, res) => {
        if (!requireBody(req, res)) return;
        if (!validStatus(req.body.status)) return res.status(400).json({ message: 'Invalid order status' });
        const order = await applyStatus(req.params.orderId, req.body.status, req.body.note, req.auth.email);
        if (!order) return res.status(404).json({ message: 'Order not found' });
        if (order.blocked) return res.status(409).json({ message: order.blocked });
        res.json(order);
    });

    app.patch('/admin/orders/:orderId/charges', requireAdmin, async (req, res) => {
        const order = await orders.findOne({ orderId: String(req.params.orderId) });
        if (!order) return res.status(404).json({ message: 'Order not found' });
        if (['Pending', 'Cancelled'].includes(order.orderStatus) || needsSplit(order)) return res.status(409).json({ message: 'Approve the order first.' });
        const charges = buildCharges(req.body, req.auth.email);
        if (!charges) return res.status(400).json({ message: 'Enter the weight, rate per kg and courier charge (0 is allowed).' });
        await orders.updateOne({ orderId: order.orderId }, {
            $set: { charges, weightMissing: false },
            $push: { timeline: timelineEntry(order.orderStatus, { by: req.auth.email, type: 'payment', label: 'Charges confirmed', note: `${charges.weightKg} kg x ৳${charges.ratePerKg} + courier ৳${charges.courierCharge}` }) },
        });
        res.json(await orders.findOne({ orderId: order.orderId }));
    });

    // Shipment batches: move many orders to the same stage at once.
    app.post('/admin/orders/bulk-status', requireAdmin, async (req, res) => {
        if (!requireBody(req, res)) return;
        const { orderIds, status, note } = req.body;
        if (!validStatus(status) || !Array.isArray(orderIds) || orderIds.length === 0 || orderIds.length > MAX_BULK) {
            return res.status(400).json({ message: 'Invalid bulk update' });
        }
        const updated = [];
        const missing = [];
        for (const orderId of orderIds) {
            const order = await applyStatus(orderId, status, note, req.auth.email);
            (order && !order.blocked ? updated : missing).push(String(orderId));
        }
        res.json({ updated, missing });
    });

    // Manual payment decision: approve -> Paid, reject -> Rejected, pending -> Pending (under review).
    const PAYMENT_ACTIONS = {
        approve: { paymentStatus: 'Paid', verification: 'Verified', label: 'Payment approved' },
        reject: { paymentStatus: 'Rejected', verification: 'Rejected', label: 'Payment rejected' },
        pending: { paymentStatus: 'Pending', verification: 'Pending', label: 'Payment marked pending' },
    };

    app.patch('/admin/orders/:orderId/payment', requireAdmin, async (req, res) => {
        if (!requireBody(req, res)) return;
        const { action, note } = req.body;
        const decision = PAYMENT_ACTIONS[action];
        if (!decision) return res.status(400).json({ message: 'Invalid action' });

        const order = await orders.findOne({ orderId: String(req.params.orderId) });
        if (!order) return res.status(404).json({ message: 'Order not found' });

        const cleanNote = String(note || '').slice(0, 500);
        const now = new Date().toISOString();
        await orders.updateOne({ orderId: order.orderId }, {
            $set: { paymentStatus: decision.paymentStatus, paymentNote: cleanNote, paymentUpdatedAt: now },
            $push: { timeline: timelineEntry(order.orderStatus, { note: cleanNote, by: req.auth.email, label: decision.label, type: 'payment' }) },
        });

        const latest = (await payments.find({ orderId: order.orderId }).toArray()).sort(newestFirst)[0];
        if (latest) {
            await payments.updateOne(
                { _id: latest._id },
                { $set: { verification: decision.verification, verifiedAt: now, verifiedBy: req.auth.email } }
            );
        }
        res.json(await orders.findOne({ orderId: order.orderId }));
    });

    // --------------------------------------------------------------- customers
    app.get('/admin/customers', requireAdmin, async (req, res) => {
        const [allUsers, allOrders] = await Promise.all([users.find().toArray(), orders.find().toArray()]);
        const counts = {};
        for (const order of allOrders) counts[order.userCode] = (counts[order.userCode] || 0) + 1;

        let list = allUsers.map((u) => ({ ...sanitizeUser(u), orderCount: counts[u.userCode] || 0, walletBalance: round2(Number(u.walletBalance) || 0) }));
        if (req.query.q) list = list.filter((u) => matchesText([u.name, u.email, u.phone, u.userCode], req.query.q));
        list.sort(newestFirst);
        const byFilter = {
            premium: (u) => u.isPremium,
            expired: (u) => u.premium?.active && !u.isPremium,
            applications: (u) => u.premiumRequest?.status === 'pending',
        };
        const premiumCounts = Object.fromEntries(Object.entries(byFilter).map(([key, test]) => [key, list.filter(test).length]));
        if (Object.hasOwn(byFilter, req.query.premium)) list = list.filter(byFilter[req.query.premium]);
        if (req.query.premium === 'applications') list.sort((a, b) => b.premiumRequest.at.localeCompare(a.premiumRequest.at));
        res.json({ ...paginate(list, req.query), premiumCounts });
    });

    app.get('/admin/customers/:userCode', requireAdmin, async (req, res) => {
        const user = await users.findOne({ userCode: String(req.params.userCode) });
        if (!user) return res.status(404).json({ message: 'Customer not found' });
        const [customerOrders, transactions, history] = await Promise.all([
            orders.find({ userCode: user.userCode }).toArray(),
            walletTx.find({ userCode: user.userCode }).toArray(),
            premiumHistory.find({ userCode: user.userCode }).toArray(),
        ]);
        res.json({
            customer: { ...sanitizeUser(user), walletBalance: round2(Number(user.walletBalance) || 0) },
            orders: customerOrders.sort(newestFirst),
            premiumHistory: history.reverse().map(({ _id, ...entry }) => entry),
            transactions: transactions.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).map(({ _id, ...tx }) => tx),
        });
    });

    // ----------------------------------------------------------------- reviews
    app.get('/admin/reviews', requireAdmin, async (req, res) => {
        let list = await reviews.find().toArray();
        if (req.query.hidden === 'true' || req.query.hidden === 'false') {
            list = list.filter((r) => Boolean(r.hidden) === (req.query.hidden === 'true'));
        }
        if (req.query.q) list = list.filter((r) => matchesText([r.productTitle, r.userName, r.orderId, r.comment], req.query.q));
        list.sort(newestFirst);
        res.json(paginate(list, req.query));
    });

    app.patch('/admin/reviews/:id', requireAdmin, async (req, res) => {
        if (!requireObjectId(req, res) || !requireBody(req, res)) return;
        if (typeof req.body.hidden !== 'boolean') return res.status(400).json({ message: 'hidden must be true or false' });
        const result = await reviews.updateOne({ _id: new ObjectId(req.params.id) }, { $set: { hidden: req.body.hidden } });
        if (!result.matchedCount) return res.status(404).json({ message: 'Review not found' });
        res.json({ ok: true });
    });

    app.delete('/admin/reviews/:id', requireAdmin, async (req, res) => {
        if (!requireObjectId(req, res)) return;
        res.json(await reviews.deleteOne({ _id: new ObjectId(req.params.id) }));
    });

    // -------------------------------------------------------------- error logs
    app.get('/admin/errors', requireAdmin, async (req, res) => {
        let list = await errorLogs.find().toArray();
        if (req.query.resolved === 'true' || req.query.resolved === 'false') {
            list = list.filter((e) => Boolean(e.resolved) === (req.query.resolved === 'true'));
        }
        if (req.query.source === 'client' || req.query.source === 'server') {
            list = list.filter((e) => e.source === req.query.source);
        }
        list.sort(newestFirst);
        res.json(paginate(list, req.query));
    });

    app.patch('/admin/errors/:id', requireAdmin, async (req, res) => {
        if (!requireObjectId(req, res) || !requireBody(req, res)) return;
        if (typeof req.body.resolved !== 'boolean') return res.status(400).json({ message: 'resolved must be true or false' });
        const result = await errorLogs.updateOne({ _id: new ObjectId(req.params.id) }, { $set: { resolved: req.body.resolved } });
        if (!result.matchedCount) return res.status(404).json({ message: 'Not found' });
        res.json({ ok: true });
    });

    app.delete('/admin/errors/:id', requireAdmin, async (req, res) => {
        if (!requireObjectId(req, res)) return;
        res.json(await errorLogs.deleteOne({ _id: new ObjectId(req.params.id) }));
    });
};
