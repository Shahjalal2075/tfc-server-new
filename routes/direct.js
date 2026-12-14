const { PricingError } = require('../lib/pricing');
const { findDistrict } = require('../lib/districts');
const { buildOrderParts } = require('../lib/orderBuilder');
const { timelineEntry } = require('../lib/orderStatus');

const NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M}\s.'-]{2,79}$/u;
const MOBILE_RE = /^01[3-9]\d{8}$/;
const MAX_ORDERS_PER_PHONE_PER_DAY = 10;

// "+880 1712-345678", "8801712345678" and "01712345678" all become "01712345678".
function normalizeMobile(value) {
    let digits = String(value || '').replace(/[\s\-()]/g, '');
    if (digits.startsWith('+88')) digits = digits.slice(3);
    else if (digits.startsWith('88') && digits.length === 13) digits = digits.slice(2);
    return digits;
}

/**
 * "Direct order": a visitor without an account sends name, phone, address and district.
 * The order is created as Pending and shows up in the admin panel's Direct orders.
 */
module.exports = function directOrderRoutes(app, ctx) {
    const { config, collections: { orders }, pricing, helpers: { requireBody, limiter, pickOrderId } } = ctx;
    const directLimiter = limiter(60 * 60 * 1000, config.directOrdersPerHour, 'Too many orders from this connection. Please try again later.');

    app.post('/orders/direct', directLimiter, async (req, res) => {
        if (!requireBody(req, res)) return;
        const body = req.body;

        // Hidden form field: real people never fill it, bots usually do.
        if (body.website) return res.status(400).json({ code: 'INVALID_INPUT', message: 'Invalid request' });

        const name = String(body.name || '').trim().replace(/\s+/g, ' ');
        const phone = normalizeMobile(body.phone);
        const district = findDistrict(body.district);
        const address = String(body.address || '').trim();

        const errors = {};
        if (!NAME_RE.test(name)) errors.name = 'Please enter your full name.';
        if (!MOBILE_RE.test(phone)) errors.phone = 'Please enter a valid 11 digit mobile number.';
        if (!district) errors.district = 'Please choose your district.';
        if (address.length < 5 || address.length > 300) errors.address = 'Please enter your full address (5-300 characters).';
        if (Object.keys(errors).length) {
            return res.status(400).json({ code: 'INVALID_INPUT', message: 'Please check your details.', errors });
        }

        const since = Date.now() - 24 * 60 * 60 * 1000;
        const recent = (await orders.find({ guestPhone: phone }).toArray())
            .filter((o) => new Date(o.createdAt).getTime() >= since);
        if (recent.length >= MAX_ORDERS_PER_PHONE_PER_DAY) {
            return res.status(429).json({ code: 'TOO_MANY_ORDERS', message: 'Too many orders from this number today. Please call us.' });
        }

        let priced;
        try {
            priced = await pricing.priceOrder(body.products, body.couponCode);
        } catch (err) {
            if (err instanceof PricingError) return res.status(err.status).json({ code: err.code, message: err.message });
            throw err;
        }

        const fullAddress = `${address}, ${district}`;
        if (priced.minimumError) return res.status(400).json({ code: 'MIN_NOT_MET', message: priced.minimumError });
        const order = {
            orderId: await pickOrderId(),
            orderType: 'direct',
            userCode: null,
            guest: { name, phone, district, address },
            guestPhone: phone,
            pickupType: 'Courier',
            address: fullAddress,
            ...buildOrderParts(priced, body.products),
            advancePercent: 0,
            advanceAmount: "0.00",
            toPay: priced.total.toFixed(2),
            orderTimeAndDate: new Date().toLocaleString('en-GB', { timeZone: 'Asia/Dhaka' }),
            paymentStatus: 'Due',
            orderStatus: 'Pending', // an admin has to approve it
            selectedAddressDetails: { fullName: name, mobile: phone, district, fullAddress },
            timeline: [timelineEntry('Pending', { by: 'guest', label: 'Direct order received' })],
            createdAt: new Date().toISOString(),
        };

        await orders.insertOne({ ...order });
        // Only what the visitor needs to see: no internal fields.
        res.status(201).json({
            order: {
                orderId: order.orderId,
                toPay: order.toPay,
                priceBreakdown: order.priceBreakdown,
                orderStatus: order.orderStatus,
                shippingPending: order.weightMissing,
                phone,
            },
        });
    });
};
