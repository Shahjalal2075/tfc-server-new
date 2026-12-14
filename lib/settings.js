/**
 * Shop settings the admin can change without a new deploy:
 *  - pricing: CNY->BDT rate, which tier price to use, discount %, shipping rules
 *  - home: the keyword lists behind the home page sections
 * Cached in memory for a short time so every request does not hit the database.
 */
const DEFAULT_PRICING = {
    cnyToBdt: 17.5, // placeholder: the admin must set the real rate (see `configured`)
    tierMode: 'max', // 'min' = lowest 1688 tier price, 'max' = highest (single piece) price
    discountPercent: 0, // taken off the chosen price
    shippingMode: 'fixed', // 'fixed' = ratePerKg x billable weight, 'api_1688' = 1688 shipping fee x factor
    ratePerKg: 750,
    minBillableKg: 1,
    apiShippingFactor: 1, // 1688 fee (in BDT) x this = what the customer pays
    chinaProvince: 'Guangdong', // where the 1688 supplier ships to (our China warehouse)
    configured: false,
    advancePercent: 100, // share of the product price paid with the order
    // Shipping ways. rates = BDT per kg (sea has one, a "starts from" rate). Minimums apply when ordering.
    ways: {
        air: { rates: [750], days: '12 - 20', discountPercent: 0, minKg: 0, minAmount: 0 },
        sea: { rates: [120], days: '30 - 45', discountPercent: 0, minKg: 0, minAmount: 0 },
    },
    weightNote: '*** উল্লেখিত পণ্যের ওজন সম্পূর্ণ সঠিক নয়, আনুমানিক মাত্র। বাংলাদেশে আসার পর পণ্যটির প্রকৃত ওজন মেপে শিপিং চার্জ হিসাব করা হবে।',
};

const SORTS = ['default', 'sales', 'price_up', 'price_down'];

const DEFAULT_HOME = {
    sections: [
        { key: 'today', title: "Today's Deals", enabled: true, rotate: true, sort: 'sales', freeShipping: false, priceStart: '',
            keywords: ['sunglasses', 'water bottle', 't-shirt', 'sneakers', 'kitchen organizer', 'hair accessories', 'usb cable'] },
        { key: 'super', title: 'Super Deals', enabled: true, rotate: false, sort: 'price_up', freeShipping: true, priceStart: '3',
            keywords: ['phone holder', 'mini fan', 'jewelry', 'socks', 'toys'] },
        { key: 'best', title: 'Best Deals', enabled: true, rotate: false, sort: 'sales', freeShipping: false, priceStart: '',
            keywords: ['bag', 'shoes', 'watch', 'headphones', 'lamp'] },
        { key: 'trending', title: 'Trending Now', enabled: true, rotate: false, sort: 'sales', freeShipping: false, priceStart: '',
            keywords: ['phone case', 'led light', 'wireless earbuds', 'smart watch', 'backpack'] },
    ],
};

const num = (value) => (value === '' || value === null || value === undefined ? NaN : Number(value));
const inRange = (n, min, max) => Number.isFinite(n) && n >= min && n <= max;

/** Returns { value } with the cleaned settings, or { errors } (field -> message). */
function validatePricing(input, current) {
    const errors = {};
    const next = { ...current };
    const set = (key, ok, message, convert = (v) => v) => {
        if (input[key] === undefined) return;
        if (ok(input[key])) next[key] = convert(input[key]);
        else errors[key] = message;
    };

    set('cnyToBdt', (v) => inRange(num(v), 0.01, 10000), 'Enter a rate between 0.01 and 10000', Number);
    set('tierMode', (v) => ['min', 'max'].includes(v), 'Choose min or max');
    set('discountPercent', (v) => inRange(num(v), 0, 90), 'Discount must be 0 to 90 %', Number);
    set('shippingMode', (v) => ['fixed', 'api_1688'].includes(v), 'Choose fixed or api_1688');
    set('ratePerKg', (v) => inRange(num(v), 0, 100000), 'Enter 0 to 100000', Number);
    set('minBillableKg', (v) => inRange(num(v), 0, 100), 'Enter 0 to 100', Number);
    set('apiShippingFactor', (v) => inRange(num(v), 0.01, 10), 'Enter 0.01 to 10', Number);
    set('chinaProvince', (v) => typeof v === 'string' && v.trim().length >= 2 && v.trim().length <= 40, 'Enter a province name', (v) => v.trim());

    set('advancePercent', (v) => inRange(v, 1, 100), 'Advance must be 1 to 100', Number);
    set('weightNote', (v) => typeof v === 'string' && v.length <= 600, 'Keep the note under 600 characters', (v) => v.trim());
    if (input.ways !== undefined) {
        next.ways = {};
        for (const key of ['air', 'sea']) {
            const way = input.ways?.[key] || {};
            const rates = String(way.rates ?? '').split(/[,/ ]+/).filter(Boolean).map(Number);
            const [discountPercent, minKg, minAmount] = [way.discountPercent, way.minKg, way.minAmount].map((v) => Number(v || 0));
            const ok = rates.length >= 1 && rates.length <= (key === 'sea' ? 1 : 5) && rates.every((r) => inRange(r, 1, 100000))
                && inRange(discountPercent, 0, 90) && inRange(minKg, 0, 10000) && inRange(minAmount, 0, 10000000);
            if (!ok) errors[key] = `Check the ${key} values (${key === 'sea' ? 'one rate' : 'up to 5 rates'}, discount 0-90, minimums 0 or more)`;
            next.ways[key] = { rates, days: String(way.days || '').slice(0, 20), discountPercent, minKg, minAmount };
        }
    }
    return Object.keys(errors).length ? { errors } : { value: next };
}

function validateHome(input) {
    if (!Array.isArray(input) || input.length === 0 || input.length > 8) return { errors: { sections: 'Add 1 to 8 sections' } };

    const sections = [];
    for (const [i, raw] of input.entries()) {
        const keywords = Array.isArray(raw?.keywords)
            ? raw.keywords.map((k) => String(k).trim()).filter(Boolean).slice(0, 20)
            : [];
        const title = String(raw?.title || '').trim();
        const key = String(raw?.key || '').trim().toLowerCase();
        if (!title || title.length > 40 || !/^[a-z0-9_-]{2,20}$/.test(key)) {
            return { errors: { [`section${i}`]: 'Each section needs a title (max 40) and a short key (letters, numbers, - _)' } };
        }
        if (keywords.some((k) => k.length > 60)) return { errors: { [`section${i}`]: 'Keywords can be 60 characters at most' } };
        const priceStart = raw.priceStart === '' || raw.priceStart === undefined ? '' : num(raw.priceStart);
        if (priceStart !== '' && !inRange(priceStart, 0, 100000)) return { errors: { [`section${i}`]: 'Minimum price must be a number' } };

        sections.push({
            key, title, keywords,
            enabled: raw.enabled !== false,
            rotate: Boolean(raw.rotate),
            sort: SORTS.includes(raw.sort) ? raw.sort : 'sales',
            freeShipping: Boolean(raw.freeShipping),
            priceStart: priceStart === '' ? '' : String(priceStart),
        });
    }
    if (new Set(sections.map((s) => s.key)).size !== sections.length) return { errors: { sections: 'Section keys must be different' } };
    return { value: sections };
}

function createSettings({ db, ttlMs = 30000, now = Date.now }) {
    const collection = db.collection('settings');
    const cache = {};

    async function load(id, defaults) {
        const hit = cache[id];
        if (hit && now() - hit.at < ttlMs) return hit.value;
        const doc = await collection.findOne({ _id: id });
        const value = { ...defaults, ...(doc?.value || {}) };
        cache[id] = { value, at: now() };
        return value;
    }

    async function save(id, value, by) {
        const stored = { ...value, updatedAt: new Date().toISOString(), updatedBy: by };
        const existing = await collection.findOne({ _id: id });
        if (existing) await collection.updateOne({ _id: id }, { $set: { value: stored } });
        else await collection.insertOne({ _id: id, value: stored });
        cache[id] = { value: stored, at: now() };
        return stored;
    }

    return {
        getPricing: () => load('pricing', DEFAULT_PRICING),
        getHome: () => load('home', DEFAULT_HOME),
        async setPricing(input, by) {
            const result = validatePricing(input, await load('pricing', DEFAULT_PRICING));
            if (result.errors) return result;
            return { value: await save('pricing', { ...result.value, configured: true }, by) };
        },
        async setHome(input, by) {
            const result = validateHome(input);
            if (result.errors) return result;
            return { value: await save('home', { sections: result.value }, by) };
        },
        clearCache: () => Object.keys(cache).forEach((k) => delete cache[k]),
    };
}

module.exports = { createSettings, DEFAULT_PRICING, DEFAULT_HOME, validatePricing, validateHome };
