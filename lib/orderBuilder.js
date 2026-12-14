const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Turns a server-priced order into the parts stored on the order document.
 * Everything (title, picture, price, weight) comes from the server; only the customer's
 * short note per item is taken from the browser.
 */
const { advanceFields } = require('./charges');

function buildOrderParts(priced, clientProducts = []) {
    const notes = new Map(
        (Array.isArray(clientProducts) ? clientProducts : []).map((p) => [`${p?.productId}:${p?.skuId}`, String(p?.note || '').slice(0, 500)])
    );

    const products = priced.items.map((item) => ({
        productId: item.productId,
        skuId: item.skuId,
        shipWay: item.shipWay,
        title: item.title,
        img: item.image ? [item.image] : [],
        sku_image: item.image,
        option: item.option,
        moq: item.moq,
        quantity: item.quantity,
        price: item.price, // BDT per piece
        priceCny: item.priceCny, // admin only
        weight: item.weight, // kg per piece, null = not fixed yet
        weightMissing: item.weightMissing,
        unitPrice: priced.snapshot.ratePerKg, // shipping rate per kg (kept for old screens)
        totalPrice: item.totalPrice,
        note: notes.get(`${item.productId}:${item.skuId}`) || '',
    }));

    const total = priced.total.toFixed(2);
    return {
        products,
        totalPrice: total,
        toPay: total,
        ...advanceFields(total, priced.snapshot.advancePercent ?? 100),
        priceBreakdown: {
            subtotal: priced.subtotal.toFixed(2),
            deliveryCharge: priced.shippingCost.toFixed(2),
            discount: priced.discount.toFixed(2),
        },
        couponCode: priced.couponApplied,
        shipping: {
            mode: priced.shippingMode,
            cost: priced.shippingCost,
            totalWeight: priced.totalWeight,
            billableWeight: priced.billableWeight,
            pending: priced.shippingPending,
            note: priced.shippingNote,
        },
        weightMissing: priced.items.some((i) => i.weightMissing),
        pricingSnapshot: priced.snapshot,
    };
}

module.exports = { buildOrderParts, isObject };
