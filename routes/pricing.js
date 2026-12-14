const { PricingError } = require('../lib/pricing');

/** Public: what the storefront needs to show prices, and a server-side price quote. */
module.exports = function pricingRoutes(app, ctx) {
    const { pricing, settings, helpers: { requireBody, limiter } } = ctx;
    const quoteLimiter = limiter(60 * 1000, 40, 'Too many price checks, please slow down.');

    // Values for showing a price on listing / product pages. The server still recalculates at order time.
    app.get('/pricing/config', async (_req, res) => {
        const p = await settings.getPricing();
        res.set('Cache-Control', 'public, max-age=60');
        res.json({
            cnyToBdt: p.cnyToBdt,
            tierMode: p.tierMode,
            discountPercent: p.ways.air.discountPercent, // listings show the By Air price
            shippingMode: p.shippingMode,
            ratePerKg: p.ratePerKg,
            minBillableKg: p.minBillableKg,
            ways: p.ways,
            advancePercent: p.advancePercent,
            weightNote: p.weightNote,
        });
    });

    app.get('/home-config', async (_req, res) => {
        const home = await settings.getHome();
        res.set('Cache-Control', 'public, max-age=120');
        res.json({ sections: home.sections.filter((s) => s.enabled && s.keywords.length > 0) });
    });

    // Prices, weight and shipping for a cart / checkout. Nothing is stored.
    app.post('/pricing/quote', quoteLimiter, async (req, res) => {
        if (!requireBody(req, res)) return;
        try {
            const priced = await pricing.priceOrder(req.body.products, req.body.couponCode);
            res.json({
                items: priced.items.map(({ priceCny, ...item }) => item), // eslint-disable-line no-unused-vars
                subtotal: priced.subtotal,
                shippingCost: priced.shippingCost,
                discount: priced.discount,
                total: priced.total,
                couponApplied: priced.couponApplied,
                totalWeight: priced.totalWeight,
                billableWeight: priced.billableWeight,
                shippingPending: priced.shippingPending,
                shippingNote: priced.shippingNote,
                minimumError: priced.minimumError,
            });
        } catch (err) {
            if (err instanceof PricingError) return res.status(err.status).json({ code: err.code, message: err.message });
            throw err;
        }
    });
};
