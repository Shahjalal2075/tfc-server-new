const { round2 } = require('../lib/pricing');
const { timelineEntry } = require('../lib/orderStatus');

/** Admin: pricing + home settings, 1688 shipping cost view, and fixing missing weights. */
module.exports = function adminSettingsRoutes(app, ctx) {
    const { auth: { requireAdmin }, collections: { orders }, settings, pricing, helpers: { requireBody } } = ctx;

    app.get('/admin/settings', requireAdmin, async (_req, res) => {
        res.json({ pricing: await settings.getPricing(), home: await settings.getHome() });
    });

    app.put('/admin/settings/pricing', requireAdmin, async (req, res) => {
        if (!requireBody(req, res)) return;
        const result = await settings.setPricing(req.body, req.auth.email);
        if (result.errors) return res.status(400).json({ code: 'INVALID_INPUT', errors: result.errors });
        res.json(result.value);
    });

    app.put('/admin/settings/home', requireAdmin, async (req, res) => {
        if (!requireBody(req, res)) return;
        const result = await settings.setHome(req.body.sections, req.auth.email);
        if (result.errors) return res.status(400).json({ code: 'INVALID_INPUT', errors: result.errors });
        res.json(result.value);
    });

    // What 1688 charges to move this order's goods inside China. Only admins ever see this.
    app.get('/admin/orders/:orderId/china-shipping', requireAdmin, async (req, res) => {
        const order = await orders.findOne({ orderId: String(req.params.orderId) });
        if (!order) return res.status(404).json({ message: 'Order not found' });

        const config = await settings.getPricing();
        const groups = new Map();
        for (const p of order.products || []) {
            const g = groups.get(p.productId) || { productId: p.productId, title: p.title, quantity: 0, weightKg: 0 };
            g.quantity += Number(p.quantity) || 0;
            g.weightKg += (Number(p.weight) || 0) * (Number(p.quantity) || 0);
            groups.set(p.productId, g);
        }

        const lines = [];
        for (const g of groups.values()) {
            const weightKg = round2(g.weightKg);
            try {
                const fee = await pricing.chinaShipping({ productId: g.productId, quantity: g.quantity, weightKg, province: config.chinaProvince });
                lines.push({ ...g, weightKg, feeCny: fee.totalFeeCny, feeBdt: round2(fee.totalFeeCny * config.cnyToBdt) });
            } catch {
                lines.push({ ...g, weightKg, error: '1688 shipping fee is not available right now' });
            }
        }

        const totalCny = round2(lines.reduce((sum, l) => sum + (l.feeCny || 0), 0));
        res.json({
            province: config.chinaProvince,
            lines,
            totalCny,
            totalBdt: round2(totalCny * config.cnyToBdt),
            customerPays: Number(order.shipping?.cost ?? order.priceBreakdown?.deliveryCharge ?? 0),
        });
    });

    // Set the real weight (kg per piece) of items 1688 had no weight for. Shipping is recalculated.
    app.patch('/admin/orders/:orderId/weights', requireAdmin, async (req, res) => {
        if (!requireBody(req, res)) return;
        const order = await orders.findOne({ orderId: String(req.params.orderId) });
        if (!order) return res.status(404).json({ message: 'Order not found' });

        const updates = Array.isArray(req.body.weights) ? req.body.weights : [];
        const valid = updates.length > 0 && updates.every((u) => Number(u.weightKg) >= 0.001 && Number(u.weightKg) <= 1000 && u.productId && u.skuId);
        if (!valid) return res.status(400).json({ message: 'Enter a weight (kg per piece) for each item' });

        const previousTotal = Number(order.toPay) || 0;
        const products = (order.products || []).map((p) => {
            const u = updates.find((x) => String(x.productId) === String(p.productId) && String(x.skuId) === String(p.skuId));
            return u ? { ...p, weight: Number(u.weightKg), weightMissing: false } : p;
        });

        const snapshot = order.pricingSnapshot || {};
        const known = products.filter((p) => !p.weightMissing);
        const totalWeight = round2(known.reduce((sum, p) => sum + p.weight * p.quantity, 0));
        const mode = order.shipping?.mode || 'fixed';
        const billableWeight = known.length ? Math.max(totalWeight, snapshot.minBillableKg ?? 1) : 0;
        // The fixed rate is recalculated; a 1688-based fee stays what the customer was quoted.
        const cost = mode === 'fixed' ? round2(billableWeight * (snapshot.ratePerKg ?? 0)) : Number(order.shipping?.cost || 0);

        const subtotal = Number(order.priceBreakdown?.subtotal) || 0;
        const discount = Number(order.priceBreakdown?.discount) || 0;
        const total = round2(subtotal + cost - discount);
        const stillMissing = products.some((p) => p.weightMissing);

        await orders.updateOne({ orderId: order.orderId }, {
            $set: {
                products,
                shipping: { ...(order.shipping || {}), mode, cost, totalWeight, billableWeight, pending: stillMissing },
                'priceBreakdown': { ...order.priceBreakdown, deliveryCharge: cost.toFixed(2) },
                // new orders: money is fixed at order time, charges are confirmed separately
                ...(mode === 'later' ? {} : { totalPrice: total.toFixed(2), toPay: total.toFixed(2) }),
                weightMissing: stillMissing,
            },
            $push: {
                timeline: timelineEntry(order.orderStatus, {
                    by: req.auth.email, type: 'payment', label: 'Weight confirmed',
                    note: `Shipping is now ৳${cost.toFixed(2)} (${billableWeight} kg). Total ৳${total.toFixed(2)}.`,
                }),
            },
        });
        res.json({ ...(await orders.findOne({ orderId: order.orderId })), difference: round2(total - previousTotal) });
    });
};
