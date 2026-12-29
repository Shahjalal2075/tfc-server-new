const assert = require('assert');
const { createApp } = require('../app');
const { createPricing } = require('../lib/pricing');
const { createSettings } = require('../lib/settings');
const { createFakeDb } = require('./fakeDb');

const db = createFakeDb();
const config = {
    jwtSecret: 'x'.repeat(40), jwtExpiresIn: '1h', allowedOrigins: ['https://takefromchina.com'],
    imgbbApiKey: '', directOrdersPerHour: 1000, productApiUrl: 'http://product.test', internalApiKey: '', legacyPublicUserList: false,
    allowDirectSignup: true,
};

// Fake product-server: normalised 1688 products (prices in CNY, weight in kg).
let catalogueDown = false;
let shippingDown = false;
const sku = (id, priceCny, weightKg) => ({ id, priceCny, label: `Option ${id}`, propIds: '0:1', stock: 5, weightKg });
const product = (id, title, extra) => ({
    id, title, images: ['http://img/main.jpg'], options: [{ id: '0', name: 'Colour', values: [{ id: '1', name: 'Red', image: 'http://img/red.jpg' }] }],
    priceCny: { min: 8, max: 10 }, moq: 1, supportMix: true, isSoldOut: false, ...extra,
});
const catalogue = {
    1005001: product('1005001', 'Test Watch', { skus: [sku('A', 10, 0.5), sku('B', 10, 0)] }), // B has no weight
    1005002: product('1005002', 'Bulk Item', { moq: 5, skus: [sku('M1', 10, 0.2)] }),
    1005003: product('1005003', 'Sold Out Item', { isSoldOut: true, skus: [sku('S1', 10, 0.2)] }),
    1005004: product('1005004', 'Light Item', { skus: [sku('W1', 10, 0.3)] }),
};
const shippingCalls = [];
const fetchImpl = async (url) => {
    if (catalogueDown) throw new Error('down');
    const u = new URL(url);
    if (u.pathname === '/api/internal/shipping') {
        shippingCalls.push(Object.fromEntries(u.searchParams));
        if (shippingDown) return { ok: false, status: 503, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ totalFeeCny: 16, unit: 'kg' }) };
    }
    const found = catalogue[u.pathname.split('/').pop()];
    return found ? { ok: true, status: 200, json: async () => found } : { ok: false, status: 404, json: async () => ({}) };
};
const settings = createSettings({ db, ttlMs: 0 });
const pricing = createPricing({ productApiUrl: config.productApiUrl, fetchImpl, settings, ttlMs: 0 });
const app = createApp({ db, config, pricing, settings });

let passed = 0;
const failures = [];
const check = (name, cond) => { if (cond) passed += 1; else failures.push(name); };

(async () => {
    const server = app.listen(0);
    const base = `http://localhost:${server.address().port}`;
    const call = async (method, path, body, token, headers = {}) => {
        const res = await fetch(base + path, {
            method,
            headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
            body: body ? JSON.stringify(body) : undefined,
        });
        let json = null;
        try { json = await res.json(); } catch { /* empty body */ }
        return { s: res.status, j: json, h: res.headers };
    };
    const users = db.collection('users');
    const orders = db.collection('orders');
    await settings.setPricing({ cnyToBdt: 20, tierMode: 'max', discountPercent: 0, shippingMode: 'fixed', ratePerKg: 750, minBillableKg: 1 }, 'test');

    await users.insertOne({ name: 'Old User', email: 'old@x.com', password: 'secret1', userCode: '111111', role: 'user' });
    await users.insertOne({ name: 'Admin', email: 'admin@x.com', password: 'adminpw1234', userCode: '999999', role: 'admin' });

    // ---- accounts
    let r = await call('POST', '/user-list', { name: 'New Person', phone: '01712345678', email: 'n@x.com', password: 'abcdef', role: 'admin' });
    check('register', r.s === 201);
    const nu = await users.findOne({ email: 'n@x.com' });
    check('password hashed', nu.password.startsWith('$2'));
    check('role forced to user', nu.role === 'user');
    r = await call('POST', '/user-list', { name: 'New Person', phone: '01712345678', email: 'n@x.com', password: 'abcdef' });
    check('duplicate email 409', r.s === 409);
    r = await call('POST', '/auth/login', { email: { $ne: null }, password: { $ne: null } });
    check('nosql injection blocked', r.s === 400);
    r = await call('POST', '/auth/login', { email: 'n@x.com', password: 'wrong' });
    check('wrong password 401', r.s === 401 && r.j.code === 'INVALID_PASSWORD');
    r = await call('POST', '/auth/login', { email: 'n@x.com', password: 'abcdef' });
    const tNew = r.j.token; const codeNew = r.j.user.userCode;
    check('login', r.s === 200 && !r.j.user.password);
    r = await call('POST', '/auth/login', { email: 'old@x.com', password: 'secret1' });
    const tOld = r.j.token;
    check('legacy password upgraded', (await users.findOne({ email: 'old@x.com' })).password.startsWith('$2'));

    // ---- admin login
    r = await call('POST', '/admin/login', { email: 'n@x.com', password: 'abcdef' });
    check('customer cannot use admin login', r.s === 401);
    r = await call('POST', '/admin/login', { email: 'admin@x.com', password: 'bad' });
    check('admin wrong password 401', r.s === 401);
    r = await call('POST', '/admin/login', { email: 'admin@x.com', password: 'adminpw1234' });
    const tAdmin = r.j.token;
    check('admin login', r.s === 200 && r.j.user.role === 'admin' && !r.j.user.password);
    r = await call('GET', '/admin/me', null, tAdmin);
    check('admin me', r.s === 200);
    r = await call('GET', '/admin/me', null, tNew);
    check('customer token rejected on admin', r.s === 403);
    r = await call('GET', '/user-list');
    check('user-list closed by default', r.s === 401);
    r = await call('GET', '/user-list', null, tAdmin);
    check('user-list admin ok', r.s === 200 && r.j.every((u) => !u.password));

    // ---- server-side pricing
    const item = { productId: '1005001', skuId: 'A', quantity: 2 };
    const tampered = {
        orderId: '12345678', pickupType: 'Courier', address: 'Dhaka',
        totalPrice: '1.00', toPay: '1.00',
        products: [{ ...item, price: '1', weight: '0', unitPrice: 0, totalPrice: '2', title: 'Fake', note: 'hello' }],
        couponCode: '',
    };
    r = await call('POST', '/order-list', tampered, tNew);
    check('order created', r.s === 201);
    const o = r.j.order;
    check('price recomputed from CNY (2 x 10 CNY x 20 = 400)', o.priceBreakdown.subtotal === '400.00');
    check('no shipping in the order yet', o.priceBreakdown.deliveryCharge === '0.00');
    check('total = products only, not the browser value', o.toPay === '400.00' && o.totalPrice === '400.00');
    check('product fields from server', o.products[0].price === '200.00' && o.products[0].title === 'Test Watch' && o.products[0].unitPrice === 750 && o.products[0].weight === 0.5 && o.products[0].weightMissing === false && o.products[0].img[0] === 'http://img/red.jpg');
    check('note kept', o.products[0].note === 'hello');
    check('order owned by caller', o.userCode === codeNew && o.paymentStatus === 'Due' && o.orderStatus === 'Pending');
    check('timeline starts as Pending', o.timeline.length === 1 && o.timeline[0].status === 'Pending' && o.orderType === 'account');

    r = await call('POST', '/order-list', { ...tampered, orderId: '12345678', couponCode: 'ok' }, tNew);
    check('duplicate order id replaced', r.s === 201 && r.j.order.orderId !== '12345678');
    check('duplicate id order has no coupon (subtotal below minimum)', r.j.order.priceBreakdown.discount === '0.00');
    r = await call('POST', '/order-list', { ...tampered, products: [{ ...item, quantity: 3 }], couponCode: 'ok' }, tNew);
    check('coupon ok capped at 60', r.j.order.priceBreakdown.discount === '60.00' && r.j.order.toPay === '540.00');
    r = await call('POST', '/order-list', { ...tampered, discount: '9999', priceBreakdown: { discount: '9999' }, couponCode: 'fake' }, tNew);
    check('fake coupon gives no discount', r.j.order.priceBreakdown.discount === '0.00');
    r = await call('POST', '/order-list', { ...tampered, products: [{ ...item, skuId: 'B' }] }, tNew);
    check('item without weight: flagged, shipping not charged yet', r.j.order.weightMissing === true && r.j.order.products[0].weightMissing === true && r.j.order.priceBreakdown.deliveryCharge === '0.00' && r.j.order.shipping.pending === true);
    r = await call('POST', '/order-list', { ...tampered, products: [{ ...item, quantity: -5 }] }, tNew);
    check('negative quantity rejected', r.s === 400);
    r = await call('POST', '/order-list', { ...tampered, products: [{ ...item, quantity: 1.5 }] }, tNew);
    check('fractional quantity rejected', r.s === 400);
    r = await call('POST', '/order-list', { ...tampered, products: [{ ...item, skuId: 'ZZ' }] }, tNew);
    check('unknown sku 409', r.s === 409);
    r = await call('POST', '/order-list', { ...tampered, products: [{ ...item, productId: '999999' }] }, tNew);
    check('unknown product 409', r.s === 409);
    r = await call('POST', '/order-list', { ...tampered, products: [] }, tNew);
    check('empty order rejected', r.s === 400);
    catalogueDown = true;
    r = await call('POST', '/order-list', tampered, tNew);
    check('price service down -> 503, order NOT accepted', r.s === 503);
    catalogueDown = false;
    r = await call('POST', '/order-list', tampered);
    check('order needs login', r.s === 401);
    const orderId = o.orderId;

    // ---- payments
    r = await call('POST', '/payment', { orderId, totalPayable: '1', paymentMethod: 'bkash' }, tOld);
    check('payment on someone else order 404', r.s === 404);
    r = await call('POST', '/payment', { orderId, totalPayable: '1', paymentMethod: 'bkash' }, tNew);
    check('payment created', r.s === 201);
    check('payment amount from order', db.cols.payment.docs[0].totalPayable === '400.00');
    r = await call('PATCH', `/order-list/${orderId}`, { paymentStatus: 'Paid' }, tNew);
    check('customer cannot mark Paid', r.s === 403);
    r = await call('PATCH', `/order-list/${orderId}`, { paymentStatus: 'Pending' }, tNew);
    check('customer sets Pending', r.s === 200);

    // ---- admin: payment verification + tracking
    r = await call('PATCH', `/admin/orders/${orderId}/payment`, { action: 'approve' }, tNew);
    check('customer cannot verify payment', r.s === 403);
    r = await call('PATCH', `/admin/orders/${orderId}/payment`, { action: 'reject', note: 'Wrong trx id' }, tAdmin);
    check('reject -> Rejected', r.s === 200 && r.j.paymentStatus === 'Rejected' && r.j.paymentNote === 'Wrong trx id');
    check('payment decision recorded as payment note in timeline', r.j.timeline.at(-1).type === 'payment' && r.j.timeline.at(-1).label === 'Payment rejected');
    r = await call('PATCH', `/order-list/${orderId}`, { paymentStatus: 'Pending' }, tNew);
    check('customer can pay again after a rejection', r.s === 200);
    r = await call('PATCH', `/admin/orders/${orderId}/payment`, { action: 'pending' }, tAdmin);
    check('admin can mark payment pending', r.j.paymentStatus === 'Pending');
    r = await call('PATCH', `/admin/orders/${orderId}/payment`, { action: 'approve' }, tAdmin);
    check('approve -> Paid, order stage not changed by payment', r.j.paymentStatus === 'Paid' && r.j.orderStatus === 'Pending');
    r = await call('PATCH', `/admin/orders/${orderId}/payment`, { action: 'maybe' }, tAdmin);
    check('invalid payment action rejected', r.s === 400);
    r = await call('PATCH', `/admin/orders/${orderId}/status`, { status: 'Order Placed', note: 'Approved' }, tAdmin);
    check('admin approves order -> Order Placed', r.s === 200 && r.j.orderStatus === 'Order Placed');
    check('payment doc verified', db.cols.payment.docs[0].verification === 'Verified');
    r = await call('PATCH', `/admin/orders/${orderId}/status`, { status: 'Payment Confirmed' }, tAdmin);
    check('old stage name no longer accepted', r.s === 400);
    r = await call('PATCH', `/admin/orders/${orderId}/status`, { status: 'Flying' }, tAdmin);
    check('invalid status rejected', r.s === 400);
    r = await call('PATCH', `/admin/orders/${orderId}/status`, { status: 'Purchased', note: 'Bought on 1688' }, tAdmin);
    check('status update', r.s === 200 && r.j.orderStatus === 'Purchased');
    r = await call('PATCH', `/admin/orders/${orderId}/status`, { status: 'Purchased' }, tNew);
    check('customer cannot change status', r.s === 403);
    r = await call('GET', `/orders/${orderId}`, null, tNew);
    check('owner sees timeline', r.s === 200 && r.j.timeline.length >= 4 && r.j.timeline.at(-1).note === 'Bought on 1688');
    r = await call('GET', `/orders/${orderId}`, null, tOld);
    check('other customer cannot see order', r.s === 403);
    r = await call('POST', '/admin/orders/bulk-status', { orderIds: [orderId, '00000000'], status: 'In China Warehouse' }, tAdmin);
    check('bulk status', r.s === 200 && r.j.updated.length === 1 && r.j.missing.length === 1);

    // ---- reviews (only after delivery)
    const review = { orderId, productId: '1005001', rating: 5, comment: 'Great' };
    r = await call('POST', '/reviews', review, tNew);
    check('review blocked before delivery', r.s === 403 && r.j.code === 'ORDER_NOT_DELIVERED');
    await call('PATCH', `/admin/orders/${orderId}/status`, { status: 'Delivered' }, tAdmin);
    r = await call('POST', '/reviews', { ...review, rating: 9 }, tNew);
    check('bad rating rejected', r.s === 400);
    r = await call('POST', '/reviews', review, tOld);
    check('other customer cannot review', r.s === 404);
    r = await call('POST', '/reviews', { ...review, productId: '777777' }, tNew);
    check('product must be in order', r.s === 404);
    r = await call('POST', '/reviews', review, tNew);
    check('review after delivery', r.s === 201 && r.j.userName === 'New Person' && r.j.productTitle === 'Test Watch');
    r = await call('POST', '/reviews', review, tNew);
    check('only one review per product', r.s === 409);
    r = await call('GET', '/reviews/mine', null, tNew);
    check('my reviews', r.s === 200 && r.j.length === 1);
    r = await call('GET', '/admin/reviews', null, tAdmin);
    check('admin sees reviews', r.s === 200 && r.j.total === 1);
    r = await call('GET', '/admin/reviews', null, tNew);
    check('customer cannot list all reviews', r.s === 403);
    const reviewDoc = db.cols.reviews.docs[0];
    r = await call('PATCH', `/admin/reviews/${reviewDoc._id}`, { hidden: true }, tAdmin);
    check('admin hides review', r.s === 200 && reviewDoc.hidden === true);

    // ---- wallet
    r = await call('POST', `/admin/customers/${codeNew}/wallet`, { type: 'credit', amount: 500, reason: 'Top-up' }, tNew);
    check('customer cannot credit wallet', r.s === 403);
    r = await call('POST', `/admin/customers/${codeNew}/wallet`, { type: 'credit', amount: 500, reason: 'Top-up', note: 'bKash' }, tAdmin);
    check('wallet credit', r.s === 201 && r.j.balanceAfter === 500);
    r = await call('POST', `/admin/customers/${codeNew}/wallet`, { type: 'debit', amount: 200.5, reason: 'Adjustment' }, tAdmin);
    check('wallet debit', r.s === 201 && r.j.balanceAfter === 299.5);
    r = await call('POST', `/admin/customers/${codeNew}/wallet`, { type: 'debit', amount: 1000, reason: 'Refund' }, tAdmin);
    check('overdraft blocked', r.s === 409 && r.j.code === 'INSUFFICIENT_BALANCE');
    r = await call('POST', `/admin/customers/${codeNew}/wallet`, { type: 'credit', amount: -5, reason: 'Top-up' }, tAdmin);
    check('negative amount rejected', r.s === 400);
    r = await call('GET', '/wallet', null, tNew);
    check('customer wallet history', r.s === 200 && r.j.balance === 299.5 && r.j.transactions.length === 2 && r.j.transactions[0].type === 'debit');
    r = await call('GET', '/wallet', null, tOld);
    check('other customer sees own empty wallet', r.j.balance === 0 && r.j.transactions.length === 0);
    r = await call('GET', '/wallet');
    check('wallet needs login', r.s === 401);

    // ---- admin lists / stats / errors
    r = await call('GET', '/admin/orders?status=Delivered', null, tAdmin);
    check('admin order list filter', r.s === 200 && r.j.total === 1);
    r = await call('GET', '/admin/orders?q=' + orderId, null, tAdmin);
    check('admin order search', r.j.total === 1);
    r = await call('GET', '/admin/orders', null, tNew);
    check('customer cannot list admin orders', r.s === 403);
    r = await call('GET', `/admin/orders/${orderId}`, null, tAdmin);
    check('admin order detail', r.s === 200 && r.j.customer.email === 'n@x.com' && !r.j.customer.password && r.j.payments.length === 1);
    r = await call('GET', `/admin/orders?q=${orderId}`, null, tAdmin);
    check('admin list shows contact + latest payment', r.j.items[0].contact.name === 'New Person' && r.j.items[0].latestPayment.paymentMethod === 'bkash');
    r = await call('GET', '/admin/payments', null, tAdmin);
    check('old payments endpoint removed', r.s === 404);
    r = await call('GET', '/admin/customers', null, tAdmin);
    check('admin customers', r.s === 200 && r.j.items.every((u) => !u.password));
    r = await call('GET', `/admin/customers/${codeNew}`, null, tAdmin);
    check('admin customer detail', r.s === 200 && r.j.transactions.length === 2 && r.j.orders.length >= 1);
    r = await call('GET', '/admin/stats', null, tAdmin);
    check('admin stats', r.s === 200 && r.j.totals.orders >= 1 && r.j.totals.revenue === 400 && r.j.totals.customers === 2);
    r = await call('POST', '/log/error', { message: 'boom', stack: 'at x', url: '/cart' }, tNew);
    check('client error logged', r.s === 204 && db.cols.error_logs.docs[0].userCode === codeNew);
    r = await call('GET', '/admin/errors', null, tAdmin);
    check('admin sees error log', r.s === 200 && r.j.total === 1);
    r = await call('PATCH', `/admin/errors/${db.cols.error_logs.docs[0]._id}`, { resolved: true }, tAdmin);
    check('resolve error', r.s === 200);
    r = await call('GET', '/admin/errors', null, tNew);
    check('customer cannot read error logs', r.s === 403);

    // ---- direct orders (no account)
    const direct = {
        name: 'Karim Hossain', phone: '+880 1812-345678', district: 'dhaka', address: 'House 5, Road 3, Mirpur',
        products: [{ productId: '1005001', skuId: 'A', quantity: 3, price: '1', title: 'x', img: ['http://x/a.jpg'] }],
    };
    r = await call('POST', '/orders/direct', direct);
    check('direct order needs no login', r.s === 201 && r.j.order.orderId);
    const dOrder = await orders.findOne({ orderId: r.j.order.orderId });
    check('direct order is Pending, unpaid and marked direct', dOrder.orderStatus === 'Pending' && dOrder.paymentStatus === 'Due' && dOrder.orderType === 'direct' && dOrder.userCode === null);
    check('phone normalised, district canonical', dOrder.guest.phone === '01812345678' && dOrder.guest.district === 'Dhaka');
    check('direct order priced by server', dOrder.toPay === '600.00');
    check('response exposes only safe fields', Object.keys(r.j.order).sort().join() === 'orderId,orderStatus,phone,priceBreakdown,shippingPending,toPay');
    check('admin address fields present', dOrder.selectedAddressDetails.fullName === 'Karim Hossain' && dOrder.address.includes('Mirpur, Dhaka'));
    r = await call('POST', '/orders/direct', { ...direct, name: 'রহিম উদ্দিন', phone: '01912345678' });
    check('bangla name accepted', r.s === 201);
    r = await call('POST', '/orders/direct', { ...direct, phone: '12345' });
    check('bad phone rejected', r.s === 400 && r.j.errors.phone);
    r = await call('POST', '/orders/direct', { ...direct, district: 'Atlantis' });
    check('unknown district rejected', r.s === 400 && r.j.errors.district);
    r = await call('POST', '/orders/direct', { ...direct, address: 'x' });
    check('short address rejected', r.s === 400 && r.j.errors.address);
    r = await call('POST', '/orders/direct', { ...direct, name: '1' });
    check('bad name rejected', r.s === 400 && r.j.errors.name);
    r = await call('POST', '/orders/direct', { ...direct, website: 'http://spam' });
    check('honeypot catches bots', r.s === 400);
    r = await call('POST', '/orders/direct', { ...direct, products: [{ productId: '1005001', skuId: 'A', quantity: -1 }] });
    check('direct order: bad quantity rejected', r.s === 400);
    r = await call('POST', '/orders/direct', { ...direct, products: [{ productId: '999999', skuId: 'A', quantity: 1 }] });
    check('direct order: unknown product rejected', r.s === 409);
    catalogueDown = true;
    r = await call('POST', '/orders/direct', direct);
    check('direct order refused when prices cannot be verified', r.s === 503);
    catalogueDown = false;
    r = await call('GET', `/orders/${dOrder.orderId}`);
    check('guest order cannot be read without admin', r.s === 401);
    r = await call('GET', `/orders/${dOrder.orderId}`, null, tNew);
    check('customers cannot read a guest order', r.s === 403);
    r = await call('GET', '/admin/orders?orderType=direct', null, tAdmin);
    check('admin filter: direct orders', r.j.total === 2 && r.j.items.every((o) => o.orderType === 'direct') && r.j.items.some((o) => o.contact.name === 'Karim Hossain'));
    r = await call('GET', '/admin/orders?orderType=account', null, tAdmin);
    check('admin filter: account orders', r.j.items.every((o) => o.orderType === 'account'));
    r = await call('GET', '/admin/orders?q=01812345678', null, tAdmin);
    check('admin can search direct orders by phone', r.j.total === 1);
    r = await call('GET', `/admin/orders/${dOrder.orderId}`, null, tAdmin);
    check('admin detail shows guest info', r.j.customer.guest === true && r.j.customer.name === 'Karim Hossain' && r.j.customer.phone === '01812345678');
    r = await call('PATCH', `/admin/orders/${dOrder.orderId}/status`, { status: 'Order Placed' }, tAdmin);
    check('admin approves direct order', r.j.orderStatus === 'Order Placed');
    r = await call('PATCH', `/admin/orders/${dOrder.orderId}/payment`, { action: 'approve' }, tAdmin);
    check('admin marks direct order payment', r.j.paymentStatus === 'Paid');
    r = await call('GET', '/admin/stats', null, tAdmin);
    check('stats: pending approval + direct count', r.j.totals.directOrders === 2 && typeof r.j.totals.pendingApproval === 'number');
    for (let i = 0; i < 12; i += 1) await call('POST', '/orders/direct', { ...direct, phone: '01712000000' });
    r = await call('POST', '/orders/direct', { ...direct, phone: '01712000000' });
    check('per-phone daily limit', r.s === 429);

    // ---- pricing rules, settings and weights
    const adminPut = (path, body) => call('PUT', path, body, tAdmin);
    const orderWith = (products, extra = {}) => call('POST', '/order-list', { ...tampered, products, ...extra }, tNew);
    const baseSettings = { cnyToBdt: 20, tierMode: 'max', discountPercent: 0, shippingMode: 'fixed', ratePerKg: 750, minBillableKg: 1, apiShippingFactor: 1 };

    r = await call('GET', '/pricing/config');
    check('public pricing config', r.s === 200 && r.j.cnyToBdt === 20 && r.j.tierMode === 'max' && r.j.ratePerKg === 750 && r.j.chinaProvince === undefined && r.j.apiShippingFactor === undefined);
    r = await adminPut('/admin/settings/pricing', { cnyToBdt: 20 });
    check('admin can save pricing settings', r.s === 200 && r.j.configured === true);
    r = await call('PUT', '/admin/settings/pricing', { cnyToBdt: 1 }, tNew);
    check('customers cannot change pricing', r.s === 403);
    r = await adminPut('/admin/settings/pricing', { cnyToBdt: -3, tierMode: 'median', discountPercent: 95, shippingMode: 'free', ratePerKg: 'abc' });
    check('bad settings rejected with field errors', r.s === 400 && r.j.errors.cnyToBdt && r.j.errors.tierMode && r.j.errors.discountPercent && r.j.errors.shippingMode && r.j.errors.ratePerKg);
    r = await call('GET', '/admin/settings', null, tAdmin);
    check('admin reads settings', r.s === 200 && r.j.pricing.cnyToBdt === 20 && r.j.home.sections.length >= 4);

    // tier price: min / max and discount %
    await adminPut('/admin/settings/pricing', { tierMode: 'min' });
    r = await orderWith([{ productId: '1005001', skuId: 'A', quantity: 1 }]);
    check('tier "min": 10 CNY x (8/10) x 20 = 160', r.j.order.products[0].price === '160.00' && r.j.order.products[0].priceCny === 10);
    await adminPut('/admin/settings/pricing', { tierMode: 'max', ways: { air: { rates: '750', discountPercent: 10 }, sea: { rates: '120' } } });
    r = await orderWith([{ productId: '1005001', skuId: 'A', quantity: 1 }]);
    check('discount 10% on top of the chosen price (200 -> 180)', r.j.order.products[0].price === '180.00');
    await adminPut('/admin/settings/pricing', { tierMode: 'min', ways: { air: { rates: '750', discountPercent: 10 }, sea: { rates: '120' } } });
    r = await orderWith([{ productId: '1005001', skuId: 'A', quantity: 1 }]);
    check('min tier + 10% discount (160 -> 144)', r.j.order.products[0].price === '144.00');
    await adminPut('/admin/settings/pricing', baseSettings);

    // CNY rate
    await adminPut('/admin/settings/pricing', { cnyToBdt: 17.25, ways: { air: { rates: '750' }, sea: { rates: '120' } } });
    r = await orderWith([{ productId: '1005001', skuId: 'A', quantity: 1 }]);
    check('CNY rate set by admin (10 x 17.25 = 172.50)', r.j.order.products[0].price === '172.50');
    await adminPut('/admin/settings/pricing', baseSettings);

    // billable weight rules
    r = await orderWith([{ productId: '1005004', skuId: 'W1', quantity: 1 }]);
    check('300 g still', r.j.order.shipping.billableWeight === 1 && r.j.order.priceBreakdown.deliveryCharge === '0.00');
    r = await orderWith([{ productId: '1005004', skuId: 'W1', quantity: 2 }]);
    check('2 x 300 g', r.j.order.shipping.billableWeight === 1 && r.j.order.priceBreakdown.deliveryCharge === '0.00');
    r = await orderWith([{ productId: '1005004', skuId: 'W1', quantity: 4 }]);
    check('4 x 300 g', r.j.order.shipping.billableWeight === 1.2 && r.j.order.priceBreakdown.deliveryCharge === '0.00');
    r = await orderWith([{ productId: '1005004', skuId: 'W1', quantity: 2 }, { productId: '1005001', skuId: 'B', quantity: 1 }]);
    check('known + unknown', r.j.order.weightMissing === true && r.j.order.priceBreakdown.deliveryCharge === '0.00');

    // minimum order quantity, sold out
    r = await orderWith([{ productId: '1005002', skuId: 'M1', quantity: 3 }]);
    check('one piece is enough', r.s === 201);
    r = await orderWith([{ productId: '1005002', skuId: 'M1', quantity: 5 }]);
    check('MOQ reached', r.s === 201);
    r = await orderWith([{ productId: '1005003', skuId: 'S1', quantity: 1 }]);
    check('sold out product refused', r.s === 409);
    r = await orderWith([{ productId: '1005004', skuId: 'W1', quantity: 5000 }]);
    check('no stock limit on quantity', r.s === 201);

    // quote endpoint (cart / checkout)
    r = await call('POST', '/pricing/quote', { products: [{ productId: '1005004', skuId: 'W1', quantity: 4 }], couponCode: '' });
    check('quote works without login', r.s === 200 && r.j.shippingCost === 0 && r.j.total === 800 && r.j.totalWeight === 1.2);
    check('quote hides the 1688 price', r.j.items[0].priceCny === undefined);
    r = await call('POST', '/pricing/quote', { products: [{ productId: '1005002', skuId: 'M1', quantity: 1 }] });
    check('quote has no MOQ error', r.s === 200 && r.j.minimumError === '');
    r = await call('POST', '/pricing/quote', { products: [{ productId: '1005001', skuId: 'B', quantity: 1 }] });
    check('quote shows weight not fixed', r.j.shippingPending === true && r.j.items[0].weightMissing === true && r.j.items[0].weight === null);

    // shipping from 1688 x factor
    await adminPut('/admin/settings/pricing', { shippingMode: 'api_1688', apiShippingFactor: 0.8, chinaProvince: 'Zhejiang' });
    shippingDown = false;

    // admin: 1688 shipping cost (never shown to customers)
    const chinaOrder = (await orderWith([{ productId: '1005004', skuId: 'W1', quantity: 4 }])).j.order.orderId;
    r = await call('GET', `/admin/orders/${chinaOrder}/china-shipping`, null, tAdmin);
    check('admin sees 1688 shipping cost', r.s === 200 && r.j.province === 'Zhejiang' && r.j.lines[0].feeCny === 16 && r.j.lines[0].feeBdt === 320 && r.j.totalBdt === 320 && r.j.customerPays === 0);
    r = await call('GET', `/admin/orders/${chinaOrder}/china-shipping`, null, tNew);
    check('customer cannot see 1688 shipping cost', r.s === 403);
    await adminPut('/admin/settings/pricing', baseSettings);
    await adminPut('/admin/settings/pricing', { chinaProvince: 'Guangdong' });

    // weight alerts + admin sets the weight
    const wOrder = (await orderWith([{ productId: '1005001', skuId: 'B', quantity: 2 }])).j.order.orderId;
    r = await call('GET', '/admin/stats', null, tAdmin);
    check('stats count weight alerts', r.j.totals.weightAlerts >= 1);
    r = await call('GET', '/admin/orders?weightMissing=true', null, tAdmin);
    check('admin can list orders with missing weight', r.j.items.some((o) => o.orderId === wOrder) && r.j.items.every((o) => o.weightMissing));
    r = await call('PATCH', `/admin/orders/${wOrder}/weights`, { weights: [{ productId: '1005001', skuId: 'B', weightKg: 0.9 }] }, tNew);
    check('customer cannot set weights', r.s === 403);
    r = await call('PATCH', `/admin/orders/${wOrder}/weights`, { weights: [{ productId: '1005001', skuId: 'B', weightKg: -2 }] }, tAdmin);
    check('bad weight rejected', r.s === 400);
    r = await call('PATCH', `/admin/orders/${wOrder}/weights`, { weights: [{ productId: '1005001', skuId: 'B', weightKg: 0.9 }] }, tAdmin);
    check('weight saved, shipping charge left for later', r.s === 200 && r.j.priceBreakdown.deliveryCharge === '0.00' && r.j.toPay === '400.00' && r.j.weightMissing === false && r.j.products[0].weight === 0.9);
    check('weight change recorded on timeline', r.j.timeline.at(-1).label === 'Weight confirmed' && r.j.difference === 0);

    // home sections (admin keyword lists)
    r = await call('GET', '/home-config');
    check('public home sections', r.s === 200 && r.j.sections.length >= 4 && r.j.sections[0].keywords.length > 0);
    r = await adminPut('/admin/settings/home', { sections: [{ key: 'today', title: "Today's Deals", enabled: true, rotate: true, sort: 'sales', keywords: [' watch ', 'bag', ''] }, { key: 'hidden', title: 'Hidden', enabled: false, keywords: ['x'] }] });
    check('admin saves home sections (keywords cleaned)', r.s === 200 && r.j.sections[0].keywords.join() === 'watch,bag');
    r = await call('GET', '/home-config');
    check('disabled sections are not public', r.j.sections.length === 1 && r.j.sections[0].key === 'today');
    r = await adminPut('/admin/settings/home', { sections: [{ key: 'A B', title: '', keywords: [] }] });
    check('bad home section rejected', r.s === 400);
    r = await call('PUT', '/admin/settings/home', { sections: [] }, tNew);
    check('customers cannot edit home sections', r.s === 403);

    // ---- premium
    await call('POST', '/user-list', { name: 'Pre Mium', phone: '01712345679', email: 'p@x.com', password: 'abcdef' });
    const tP = (await call('POST', '/auth/login', { email: 'p@x.com', password: 'abcdef' })).j.token;
    const code = (await users.findOne({ email: 'p@x.com' })).userCode;
    const path = `/admin/customers/${code}/premium`;
    r = await call('POST', '/premium/apply');
    check('apply needs login', r.s === 401);
    r = await call('POST', '/premium/apply', {}, tP);
    check('apply', r.s === 201 && r.j.premiumRequest.status === 'pending' && r.j.isPremium === false);
    r = await call('POST', '/premium/apply', {}, tP);
    check('second apply does nothing', r.s === 200);
    r = await call('GET', '/admin/customers?premium=applications', null, tAdmin);
    check('admin sees applications', r.j.total === 1 && r.j.items[0].userCode === code && r.j.premiumCounts.applications === 1);
    r = await call('GET', '/admin/stats', null, tAdmin);
    check('application counted', r.j.totals.premiumRequests === 1);
    r = await call('POST', path, { months: 3 }, tP);
    check('customer cannot grant premium', r.s === 403);
    r = await call('POST', `${path}/reject`, {}, tAdmin);
    check('reject', r.s === 200 && r.j.premiumRequest.status === 'rejected');
    r = await call('POST', '/premium/apply', {}, tP);
    check('can apply again after reject', r.s === 201);
    for (const bad of [{ months: 2 }, { until: '2000-01-01' }, { until: '2099-02-31' }, {}]) {
        r = await call('POST', path, bad, tAdmin);
        check(`bad period ${JSON.stringify(bad)}`, r.s === 400);
    }
    r = await call('POST', path, { months: 3 }, tAdmin);
    check('grant 3 months', r.s === 200 && r.j.isPremium && r.j.premiumRequest.status === 'approved' && new Date(r.j.premium.until) - Date.now() > 85 * 864e5);
    r = await call('GET', '/auth/me', null, tP);
    check('customer sees premium', r.j.isPremium === true);
    r = await call('POST', '/premium/apply', {}, tP);
    check('premium member cannot apply', r.s === 409);
    await users.updateOne({ userCode: code }, { $set: { premium: { active: true, until: '2001-01-01T00:00:00.000Z' } } });
    r = await call('GET', '/auth/me', null, tP);
    check('premium expires by itself', r.j.isPremium === false);
    r = await call('GET', '/admin/customers?premium=expired', null, tAdmin);
    check('expired list', r.j.total === 1);
    r = await call('POST', path, { lifetime: true }, tAdmin);
    check('lifetime', r.j.isPremium && r.j.premium.until === null);
    r = await call('DELETE', path, null, tAdmin);
    check('remove', r.s === 200 && r.j.isPremium === false);
    r = await call('GET', `/admin/customers/${code}`, null, tAdmin);
    check('history kept', r.j.premiumHistory.map((h) => h.action).join() === 'removed,granted,granted,rejected');

    // ---- account
    r = await call('PATCH', '/account/profile', { name: 'New Name', gender: 'Male', email: 'hack@x.com', userCode: '1', joined: 'x', role: 'admin' }, tP);
    check('profile saved', r.s === 200 && r.j.name === 'New Name' && r.j.gender === 'Male');
    check('email, id, joined, role locked', r.j.email === 'p@x.com' && r.j.userCode === code && r.j.joined !== 'x' && r.j.role === 'user');
    r = await call('PATCH', '/account/profile', { photoURL: 'javascript:alert(1)' }, tP);
    check('bad photo url', r.s === 400);
    const home = { fullName: 'P', mobile: '01712345678', district: 'Jashore', area: 'Sadar', address: 'Road 1' };
    r = await call('POST', '/account/address', home, tP);
    check('first address is default', r.s === 201 && r.j[0].isDefault);
    r = await call('POST', '/account/address', { ...home, address: 'Road 2', isDefault: true }, tP);
    check('one default only', r.j.filter((a) => a.isDefault).length === 1 && r.j[1].isDefault);
    const [first] = r.j;
    r = await call('DELETE', `/account/address/${first._id}`, null, tAdmin);
    check('cannot delete another user address', r.s === 404);
    r = await call('PUT', `/account/address/${first._id}`, { ...home, area: 'New' }, tP);
    check('edit address', r.s === 200 && r.j[0].area === 'New');
    r = await call('DELETE', `/account/address/${first._id}`, null, tP);
    check('delete address', r.j.length === 1);

    // ---- shipping ways
    const ways = { air: { rates: '770, 1170', days: '12 - 20', discountPercent: 5, minKg: 0, minAmount: 0 }, sea: { rates: '120', discountPercent: 10, minKg: 2, minAmount: 1000 } };
    r = await adminPut('/admin/settings/pricing', { ways: { ...ways, sea: { rates: '1, 2' } } });
    check('sea takes one rate only', r.s === 400 && r.j.errors.sea);
    r = await adminPut('/admin/settings/pricing', { ways });
    check('admin saves ways', r.s === 200 && r.j.ways.air.rates.join() === '770,1170');
    const line = (shipWay, quantity) => ({ productId: '1005004', skuId: 'W1', quantity, shipWay });
    r = await call('POST', '/pricing/quote', { products: [line('air', 1), line('sea', 1)] });
    check('discount per way (200 -> 190 air, 180 sea)', r.j.total === 370);
    check('sea minimums reported', r.j.minimumError.includes('By Sea') && r.j.minimumError.includes('kg') && !r.j.minimumError.includes('By Air'));
    r = await call('POST', '/order-list', { products: [line('sea', 6)] }, tP);
    check('amount met but not weight: blocked', r.s === 400 && r.j.code === 'MIN_NOT_MET');
    r = await call('POST', '/order-list', { products: [line('sea', 7)] }, tP);
    check('both minimums met', r.s === 201 && r.j.order.products[0].shipWay === 'sea');

    // ---- advance, split, charges
    await adminPut('/admin/settings/pricing', { advancePercent: 70 });
    r = await call('POST', '/order-list', { products: [line('air', 2), line('sea', 7)] }, tP);
    const both = r.j.order;
    const want = (Number(both.totalPrice) * 0.7).toFixed(2);
    check('advance is 70%', r.s === 201 && both.toPay === want && both.advanceAmount === want);
    r = await call('PATCH', `/admin/orders/${both.orderId}/charges`, { weightKg: 1, ratePerKg: 770, courierCharge: 0 }, tAdmin);
    check('no charges before approval', r.s === 409);
    r = await call('PATCH', `/admin/orders/${both.orderId}/status`, { status: 'Order Placed' }, tAdmin);
    check('split into -A and -S', r.s === 200 && r.j.splitInto.join() === `${both.orderId}-A,${both.orderId}-S`);
    const air = (await orders.findOne({ orderId: `${both.orderId}-A` }));
    const sea = (await orders.findOne({ orderId: `${both.orderId}-S` }));
    check('products separated', air.products.every((p) => p.shipWay === 'air') && sea.products.every((p) => p.shipWay === 'sea'));
    check('money adds up', Math.abs(Number(air.totalPrice) + Number(sea.totalPrice) - Number(both.totalPrice)) < 0.01);
    r = await call('PATCH', `/admin/orders/${air.orderId}/charges`, { weightKg: 1.5, ratePerKg: 999, courierCharge: 120 }, tAdmin);
    check('custom rate and courier saved', r.s === 200 && r.j.charges.shippingCharge === 1498.5 && r.j.charges.courierCharge === 120 && r.j.toPay === air.toPay);
    r = await call('PATCH', `/admin/orders/${air.orderId}/charges`, { weightKg: 1 }, tAdmin);
    check('missing values rejected', r.s === 400);

    // ---- dropshipping
    r = await call('POST', '/dropship/apply', { name: 'A', phone: '1' });
    check('dropship needs name and phone', r.s === 400);
    const applicant = { name: 'Karim', phone: '01712-345678', page: 'fb.com/k', status: 'approved' };
    r = await call('POST', '/dropship/apply', applicant);
    await call('POST', '/dropship/apply', applicant);
    check('visitor can apply', r.s === 201);
    r = await call('GET', '/admin/dropship', null, tP);
    check('dropship list is admin only', r.s === 403);
    r = await call('GET', '/admin/dropship', null, tAdmin);
    check('stored once, status forced to new', r.j.total === 1 && r.j.items[0].status === 'new' && r.j.items[0].phone === '01712345678');
    const appId = r.j.items[0]._id;
    r = await call('GET', '/admin/stats', null, tAdmin);
    check('new application counted', r.j.totals.dropshipNew === 1);
    r = await call('PATCH', `/admin/dropship/${appId}`, { status: 'x' }, tAdmin);
    check('bad dropship status', r.s === 400);
    r = await call('PATCH', `/admin/dropship/${appId}`, { status: 'contacted' }, tAdmin);
    check('status saved', r.s === 200 && r.j.status === 'contacted');

    // ---- misc
    r = await call('GET', '/products', null, null, { Origin: 'https://evil.com' });
    check('evil origin not allowed', !r.h.get('access-control-allow-origin'));
    r = await call('GET', '/user-info/x');
    check('removed endpoint 404', r.s === 404);

    server.close();
    console.log(`passed ${passed}, failed ${failures.length}`);
    if (failures.length) { console.log(failures.join('\n')); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
