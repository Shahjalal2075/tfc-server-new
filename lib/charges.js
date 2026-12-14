/** Advance payment, order splitting (Air / Sea) and the charges confirmed after weighing. */
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/** Money fields for an account order: the advance is paid online, the rest on delivery. */
function advanceFields(total, percent) {
    const advance = round2((Number(total) * percent) / 100);
    return { advancePercent: percent, advanceAmount: advance.toFixed(2), toPay: advance.toFixed(2) };
}

const needsSplit = (order) => !order.parentOrderId && new Set((order.products || []).map((p) => p.shipWay || 'air')).size > 1;

/** Returns the -A and -S orders. The discount is shared by product value. */
function splitOrder(order) {
    const { _id, ...base } = order;
    const sum = (list) => round2(list.reduce((s, p) => s + Number(p.totalPrice), 0));
    const subtotal = sum(order.products);
    const discount = Number(order.priceBreakdown?.discount) || 0;
    const airProducts = order.products.filter((p) => (p.shipWay || 'air') === 'air');
    const airDiscount = subtotal ? round2((discount * sum(airProducts)) / subtotal) : 0;
    const part = (suffix, shipWay, products, share) => {
        const total = round2(sum(products) - share);
        const weight = round2(products.reduce((s, p) => s + (Number(p.weight) || 0) * p.quantity, 0));
        const money = order.advancePercent ? advanceFields(total, order.advancePercent) : { toPay: total.toFixed(2) };
        return {
            ...base, ...money, orderId: `${order.orderId}-${suffix}`, parentOrderId: order.orderId, shipWay, products,
            totalPrice: total.toFixed(2),
            priceBreakdown: { subtotal: sum(products).toFixed(2), deliveryCharge: '0.00', discount: share.toFixed(2) },
            shipping: { ...order.shipping, totalWeight: weight, billableWeight: weight },
            weightMissing: products.some((p) => p.weightMissing),
        };
    };
    return [
        part('A', 'air', airProducts, airDiscount),
        part('S', 'sea', order.products.filter((p) => p.shipWay === 'sea'), round2(discount - airDiscount)),
    ];
}

/** Returns the stored charges, or null when a value is invalid. */
function buildCharges({ weightKg, ratePerKg, courierCharge } = {}, by) {
    const [weight, rate, courier] = [weightKg, ratePerKg, courierCharge].map((v) => (v === '' || v === undefined || v === null ? NaN : Number(v)));
    if (!(weight > 0 && weight <= 10000 && rate > 0 && rate <= 100000 && courier >= 0 && courier <= 1000000)) return null;
    return { weightKg: weight, ratePerKg: rate, shippingCharge: round2(weight * rate), courierCharge: courier, at: new Date().toISOString(), by };
}

module.exports = { advanceFields, needsSplit, splitOrder, buildCharges };
