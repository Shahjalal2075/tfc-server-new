/**
 * Server-side price calculation. The browser is never trusted for prices:
 * every price, weight, minimum quantity and shipping cost is recomputed here from the
 * product data (product-server, which reads 1688) and the admin's settings.
 */
const COUPONS = {
    new: { minPurchase: 100, maxDiscount: 50, rate: 0.1 },
    ok: { minPurchase: 500, maxDiscount: 60, rate: 0.2 },
};

const PRODUCT_ID_RE = /^\d{6,20}$/;
const MAX_ITEMS = 50;
const MAX_QUANTITY = 100000;

class PricingError extends Error {
    constructor(code, message, status = 400) {
        super(message);
        this.code = code;
        this.status = status;
    }
}

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

/** BDT price of ONE piece of a SKU, using the admin's tier choice, rate and discount. */
function unitPriceBdt(product, sku, settings) {
    const { min, max } = product.priceCny || {};
    // SKU prices are the single-piece (highest tier) prices; "min" scales them to the lowest tier.
    const ratio = settings.tierMode === 'min' && max > 0 && min > 0 ? min / max : 1;
    const cny = sku.priceCny * ratio;
    return round2(cny * settings.cnyToBdt * (1 - settings.discountPercent / 100));
}

/** Fixed shipping: total weight (kg) of everything with a known weight, at least minBillableKg. */
function fixedShipping(lines, settings) {
    const knownWeight = lines.reduce((sum, l) => sum + (l.weightMissing ? 0 : l.lineWeight), 0);
    const anyKnown = lines.some((l) => !l.weightMissing);
    const billableWeight = anyKnown ? Math.max(round2(knownWeight), settings.minBillableKg) : 0;
    return { totalWeight: round2(knownWeight), billableWeight, cost: round2(billableWeight * settings.ratePerKg) };
}

function couponDiscount(subtotal, code) {
    const coupon = COUPONS[String(code || '').toLowerCase().trim()];
    if (!coupon || subtotal < coupon.minPurchase) return 0;
    return Math.min(subtotal * coupon.rate, coupon.maxDiscount);
}

// Picks the picture that belongs to a SKU's chosen options (e.g. the colour photo).
function skuImage(product, sku) {
    for (const pair of String(sku.propIds || '').split(';')) {
        const [pid, vid] = pair.split(':');
        const value = product.options?.find((o) => o.id === pid)?.values.find((v) => v.id === vid);
        if (value?.image) return value.image;
    }
    return product.images?.[0] || '';
}

function createPricing({ productApiUrl, internalKey = '', settings, fetchImpl = fetch, ttlMs = 60 * 1000 }) {
    const cache = new Map();

    async function fromProductServer(path) {
        let res;
        try {
            res = await fetchImpl(`${productApiUrl}${path}`, {
                headers: internalKey ? { 'x-internal-key': internalKey } : {},
                signal: AbortSignal.timeout(25000),
            });
        } catch (err) {
            console.error('Product lookup failed:', err.message);
            throw new PricingError('PRICING_UNAVAILABLE', 'Could not verify product prices right now. Please try again.', 503);
        }
        if (res.status === 400 || res.status === 404) {
            throw new PricingError('PRODUCT_UNAVAILABLE', 'A product in your order is no longer available.', 409);
        }
        if (!res.ok) {
            console.error('Product lookup status', res.status);
            throw new PricingError('PRICING_UNAVAILABLE', 'Could not verify product prices right now. Please try again.', 503);
        }
        return res.json();
    }

    async function loadProduct(productId) {
        const hit = cache.get(productId);
        if (hit && Date.now() - hit.at < ttlMs) return hit.value;
        const product = await fromProductServer(`/api/products/${productId}`);
        if (!product?.id || !Array.isArray(product.skus)) {
            throw new PricingError('PRODUCT_UNAVAILABLE', 'A product in your order is no longer available.', 409);
        }
        cache.set(productId, { at: Date.now(), value: product });
        return product;
    }

    /** 1688 domestic shipping fee for one product (CNY). Used by "api_1688" mode and the admin view. */
    async function chinaShipping({ productId, quantity, weightKg, province }) {
        const query = new URLSearchParams({ item_id: productId, province, total_quantity: String(quantity) });
        if (weightKg > 0) query.set('total_weight', String(weightKg));
        return fromProductServer(`/api/internal/shipping?${query}`);
    }

    function validateItems(items) {
        if (!Array.isArray(items) || items.length === 0 || items.length > MAX_ITEMS) {
            throw new PricingError('INVALID_ITEMS', 'Your order has no valid items.');
        }
        for (const item of items) {
            const quantity = Number(item?.quantity);
            const valid = Number.isInteger(quantity) && quantity >= 1 && quantity <= MAX_QUANTITY;
            if (!PRODUCT_ID_RE.test(String(item?.productId)) || !item?.skuId || String(item.skuId).length > 40 || !valid) {
                throw new PricingError('INVALID_ITEMS', 'Your order has an invalid item.');
            }
        }
    }

    /** Price an order from client-supplied items [{productId, skuId, quantity}]. */
    async function priceOrder(items, couponCode) {
        validateItems(items);
        const config = await settings.getPricing();

        const ids = [...new Set(items.map((item) => String(item.productId)))];
        const products = new Map(await Promise.all(ids.map(async (id) => [id, await loadProduct(id)])));

        // Minimum order quantity (MOQ) of each product, counted over all its options.
        const perProduct = new Map();
        for (const item of items) {
            const id = String(item.productId);
            perProduct.set(id, (perProduct.get(id) || 0) + Number(item.quantity));
        }
        for (const [id, total] of perProduct) {
            const product = products.get(id);
            if (product.isSoldOut) throw new PricingError('PRODUCT_UNAVAILABLE', 'A product in your order is currently unavailable.', 409);
            if (product.supportMix !== false && total < product.moq) {
                throw new PricingError('MOQ_NOT_MET', `Minimum order for this product is ${product.moq} pieces.`, 400);
            }
        }

        let subtotal = 0;
        const lines = items.map((item) => {
            const product = products.get(String(item.productId));
            const sku = product.skus.find((s) => s.id === String(item.skuId));
            if (!sku) throw new PricingError('SKU_UNAVAILABLE', 'A selected product option is no longer available.', 409);

            const quantity = Number(item.quantity);
            if (product.supportMix === false && quantity < product.moq) {
                throw new PricingError('MOQ_NOT_MET', `Minimum order for this option is ${product.moq} pieces.`, 400);
            }

            const unit = unitPriceBdt(product, sku, config);
            const lineTotal = round2(unit * quantity);
            subtotal += lineTotal;
            const weight = Number(sku.weightKg) > 0 ? Number(sku.weightKg) : 0;
            const image = skuImage(product, sku);

            return {
                productId: String(item.productId),
                skuId: sku.id,
                title: product.title,
                image,
                option: sku.label || '',
                moq: product.moq,
                quantity,
                price: unit.toFixed(2),
                priceCny: sku.priceCny, // admin only: the 1688 price
                weight: weight || null, // kg per piece; null = not fixed yet
                weightMissing: weight === 0,
                lineWeight: round2(weight * quantity),
                totalPrice: lineTotal.toFixed(2),
            };
        });

        subtotal = round2(subtotal);
        let shipping = fixedShipping(lines, config);
        let shippingMode = 'fixed';
        let shippingNote = '';

        if (config.shippingMode === 'api_1688') {
            try {
                // One request per product: its total quantity and (known) weight over all options.
                let costBdt = 0;
                for (const [id, total] of perProduct) {
                    const productLines = lines.filter((l) => l.productId === id);
                    const weightKg = round2(productLines.reduce((sum, l) => sum + l.lineWeight, 0));
                    const fee = await chinaShipping({ productId: id, quantity: total, weightKg, province: config.chinaProvince });
                    if (!Number.isFinite(Number(fee.totalFeeCny))) throw new Error('no fee');
                    costBdt += Number(fee.totalFeeCny) * config.cnyToBdt * config.apiShippingFactor;
                }
                shipping = { ...shipping, cost: round2(costBdt) };
                shippingMode = 'api_1688';
            } catch (err) {
                if (err instanceof PricingError && err.code === 'PRICING_UNAVAILABLE') {
                    console.error('1688 shipping unavailable, fixed rate used');
                } else {
                    console.error('1688 shipping failed:', err.message);
                }
                shippingNote = '1688 shipping fee was unavailable, the fixed rate was used.';
            }
        }

        const discount = round2(couponDiscount(subtotal, couponCode));
        const total = round2(subtotal + shipping.cost - discount);

        return {
            items: lines,
            subtotal,
            shippingCost: shipping.cost,
            deliveryCharge: shipping.cost, // old name, kept for existing screens
            discount,
            total,
            couponApplied: discount > 0 ? String(couponCode).toLowerCase().trim() : null,
            totalWeight: shipping.totalWeight,
            billableWeight: shipping.billableWeight,
            shippingMode,
            shippingNote,
            shippingPending: lines.some((l) => l.weightMissing),
            snapshot: {
                cnyToBdt: config.cnyToBdt,
                tierMode: config.tierMode,
                discountPercent: config.discountPercent,
                shippingMode: config.shippingMode,
                ratePerKg: config.ratePerKg,
                minBillableKg: config.minBillableKg,
                apiShippingFactor: config.apiShippingFactor,
            },
        };
    }

    return { priceOrder, chinaShipping, loadProduct };
}

module.exports = { createPricing, PricingError, unitPriceBdt, fixedShipping, couponDiscount, skuImage, round2, COUPONS };
