const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { ObjectId } = require('mongodb');
const { normalizePhone } = require('./lib/otp');
const { createAuth, sanitizeUser } = require('./lib/auth');
const { createPricing, PricingError } = require('./lib/pricing');
const { createSettings } = require('./lib/settings');
const { timelineEntry } = require('./lib/orderStatus');
const { buildOrderParts, isObject } = require('./lib/orderBuilder');

const OBJECT_ID_RE = /^[a-f\d]{24}$/i;
const NAME_RE = /^[A-Za-z\s]{3,}$/;
const PHONE_RE = /^[0-9]{11}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BCRYPT_ROUNDS = 10;

// A customer may not move an order's payment status away from these values.
const LOCKED_PAYMENT_STATUSES = ['Paid'];
// The only payment status a customer may set themselves (after submitting payment info).
const CUSTOMER_PAYMENT_STATUS = 'Pending';

const limiter = (windowMs, limit, message) =>
    rateLimit({
        windowMs,
        limit,
        standardHeaders: true,
        legacyHeaders: false,
        message: { message },
    });

const withoutId = ({ _id, ...rest }) => rest; // eslint-disable-line no-unused-vars
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest();

function createApp({ db, config, pricing: pricingOverride, settings: settingsOverride, sms }) {
    const app = express();
    const auth = createAuth({ jwtSecret: config.jwtSecret, jwtExpiresIn: config.jwtExpiresIn });
    const { signToken, optionalAuth, requireAuth, requireAdmin, isAdmin, canAccessUserCode } = auth;

    const users = db.collection('users');
    const products = db.collection('products');
    const orders = db.collection('orders');
    const payments = db.collection('payment');
    const carts = db.collection('carts');
    const address = db.collection('address');
    const reviews = db.collection('reviews');
    const walletTx = db.collection('wallet_transactions');
    const errorLogs = db.collection('error_logs');
    const premiumHistory = db.collection('premium_history');
    const dropship = db.collection('dropship_applications');
    const settings = settingsOverride || createSettings({ db });
    const pricing = pricingOverride || createPricing({
        productApiUrl: config.productApiUrl,
        internalKey: config.internalApiKey,
        settings,
    });

    // ---------------------------------------------------------------- middleware
    app.set('trust proxy', 1);
    app.disable('x-powered-by');
    app.use(helmet());
    app.use(
        cors({
            origin(origin, callback) {
                // Non-browser clients (curl, server-to-server) send no Origin header.
                if (!origin || config.allowedOrigins.includes(origin)) return callback(null, true);
                return callback(null, false);
            },
        })
    );
    app.use(express.json({ limit: '1mb' }));
    app.use(limiter(60 * 1000, 600, 'Too many requests, please slow down.'));

    const loginLimiter = limiter(15 * 60 * 1000, 20, 'Too many login attempts. Try again later.');
    const registerLimiter = limiter(60 * 60 * 1000, 20, 'Too many sign-up attempts. Try again later.');
    const uploadLimiter = limiter(10 * 60 * 1000, 30, 'Too many uploads. Try again later.');

    // ------------------------------------------------------------------- helpers
    const requireBody = (req, res) => {
        if (!isObject(req.body)) {
            res.status(400).json({ message: 'Request body must be a JSON object' });
            return false;
        }
        return true;
    };

    const requireObjectId = (req, res) => {
        if (!OBJECT_ID_RE.test(req.params.id)) {
            res.status(400).json({ message: 'Invalid id' });
            return false;
        }
        return true;
    };

    async function verifyPassword(user, plain) {
        const stored = user.password;
        if (typeof stored !== 'string') return false;

        if (stored.startsWith('$2')) return bcrypt.compare(plain, stored);

        // Legacy plain-text password: compare safely, then upgrade it to a hash.
        const ok = crypto.timingSafeEqual(sha256(stored), sha256(plain));
        if (ok) {
            const hash = await bcrypt.hash(plain, BCRYPT_ROUNDS);
            await users.updateOne({ _id: user._id }, { $set: { password: hash } });
        }
        return ok;
    }

    async function generateUserCode() {
        for (let i = 0; i < 20; i += 1) {
            const code = String(crypto.randomInt(100000, 1000000));
            if (!(await users.findOne({ userCode: code }, { projection: { _id: 1 } }))) return code;
        }
        throw new Error('Could not generate a unique user code');
    }

    // Owner-or-admin guard for documents that carry a userCode.
    async function loadOwnedDoc(collection, req, res) {
        if (!requireObjectId(req, res)) return null;
        const doc = await collection.findOne({ _id: new ObjectId(req.params.id) });
        if (!doc) {
            res.status(404).json({ message: 'Not found' });
            return null;
        }
        if (!canAccessUserCode(req, doc.userCode)) {
            res.status(403).json({ message: 'Forbidden' });
            return null;
        }
        return doc;
    }

    // ---------------------------------------------------------------------- auth
    app.post('/auth/login', loginLimiter, async (req, res) => {
        if (!requireBody(req, res)) return;
        const { password } = req.body;
        // "identifier" is an email or a mobile number. "email" still works for older clients.
        const identifier = String(req.body.identifier ?? req.body.email ?? '').trim();
        if (!identifier || typeof password !== 'string' || !password) {
            return res.status(400).json({ code: 'MISSING_FIELDS', message: 'Email or mobile number and password are required' });
        }

        let candidates = [];
        if (identifier.includes('@')) {
            const found = await users.findOne({ email: identifier });
            candidates = found ? [found] : [];
        } else {
            const phone = normalizePhone(identifier);
            candidates = phone ? await users.find({ phone }).toArray() : [];
        }
        if (!candidates.length) {
            return res.status(404).json({ code: 'USER_NOT_FOUND', message: 'No account found with this email or mobile number.' });
        }

        // one number can belong to more than one old account: log in to the one whose password matches
        let user = null;
        for (const candidate of candidates) {
            if (await verifyPassword(candidate, password)) {
                user = candidate;
                break;
            }
        }
        if (!user) {
            return res.status(401).json({ code: 'INVALID_PASSWORD', message: 'Password does not match.' });
        }

        res.json({ token: signToken(user), user: sanitizeUser(user) });
    });

    app.get('/auth/me', requireAuth, async (req, res) => {
        const user = await users.findOne({ _id: new ObjectId(req.auth.sub) });
        if (!user) return res.status(401).json({ message: 'Account no longer exists' });
        res.json(sanitizeUser(user));
    });

    // --------------------------------------------------------------------- users
    app.post('/user-list', registerLimiter, async (req, res) => {
        if (!config.allowDirectSignup) {
            return res.status(410).json({ message: 'Sign up now needs a mobile verification code.' })
        };
        if (!requireBody(req, res)) return;
        const { name, phone, email, password } = req.body;
        const valid =
            typeof name === 'string' && NAME_RE.test(name) &&
            typeof phone === 'string' && PHONE_RE.test(phone) &&
            typeof email === 'string' && EMAIL_RE.test(email) &&
            typeof password === 'string' && password.length >= 6 && password.length <= 128;
        if (!valid) return res.status(400).json({ code: 'INVALID_INPUT', message: 'Invalid registration details' });

        const cleanEmail = email.trim();
        if (await users.findOne({ email: cleanEmail }, { projection: { _id: 1 } })) {
            return res.status(409).json({ code: 'USER_EXISTS', message: 'This email is already registered.' });
        }

        const now = new Date();
        const result = await users.insertOne({
            name: name.trim(),
            phone,
            email: cleanEmail,
            password: await bcrypt.hash(password, BCRYPT_ROUNDS),
            userCode: await generateUserCode(),
            role: 'user', // never trust a client-supplied role
            tempOtp: String(crypto.randomInt(100000, 1000000)),
            otpSetTime: now.toLocaleString('en-US', {
                year: 'numeric', month: '2-digit', day: '2-digit',
                hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
            }),
            gender: '',
            country: '',
            joined: now.toLocaleString('en-US', { month: 'long', year: 'numeric' }),
            dob: '',
        });
        res.status(201).json({ acknowledged: result.acknowledged, insertedId: result.insertedId });
    });

    app.get('/user-list', optionalAuth, async (req, res) => {
        if (!isAdmin(req) && !config.legacyPublicUserList) {
            return res.status(req.auth ? 403 : 401).json({ message: 'Admin access required' });
        }
        const list = await users.find().toArray();
        res.json(list.map(sanitizeUser));
    });

    app.get('/user-list/:email', requireAuth, async (req, res) => {
        const key = req.params.email;
        const user = await users.findOne(key.includes('@') ? { email: key } : { phone: key });
        if (!user) return res.json(null);
        if (!isAdmin(req) && user.email !== req.auth.email) return res.status(403).json({ message: 'Forbidden' });
        res.json(sanitizeUser(user));
    });

    app.delete('/user-list/:id', requireAdmin, async (req, res) => {
        if (!requireObjectId(req, res)) return;
        res.json(await users.deleteOne({ _id: new ObjectId(req.params.id) }));
    });

    // ------------------------------------------------------------------ products
    app.get('/products', async (_req, res) => res.json(await products.find().toArray()));

    app.get('/products/:id', async (req, res) =>
        res.json(await products.findOne({ productId: String(req.params.id) })));

    app.post('/products', requireAdmin, async (req, res) => {
        if (!requireBody(req, res)) return;
        res.status(201).json(await products.insertOne(withoutId(req.body)));
    });

    app.delete('/products/:id', requireAdmin, async (req, res) => {
        if (!requireObjectId(req, res)) return;
        res.json(await products.deleteOne({ _id: new ObjectId(req.params.id) }));
    });

    // -------------------------------------------------------------------- orders
    app.get('/order-list', requireAdmin, async (_req, res) => res.json(await orders.find().toArray()));

    const ORDER_ID_RE = /^\d{8}$/;
    const PICKUP_TYPES = ['Courier', 'Office Pickup'];

    async function pickOrderId(preferred) {
        if (ORDER_ID_RE.test(String(preferred)) && !(await orders.findOne({ orderId: String(preferred) }, { projection: { _id: 1 } }))) {
            return String(preferred);
        }
        for (let i = 0; i < 20; i += 1) {
            const id = String(crypto.randomInt(10000000, 100000000));
            if (!(await orders.findOne({ orderId: id }, { projection: { _id: 1 } }))) return id;
        }
        throw new Error('Could not generate a unique order id');
    }

    // Prices, weights, shipping and discounts are ALWAYS recomputed on the server.
    app.post('/order-list', requireAuth, async (req, res) => {
        if (!requireBody(req, res)) return;
        const body = req.body;

        let priced;
        try {
            priced = await pricing.priceOrder(body.products, body.couponCode);
        } catch (err) {
            if (err instanceof PricingError) return res.status(err.status).json({ code: err.code, message: err.message });
            throw err;
        }

        if (priced.minimumError) return res.status(400).json({ code: 'MIN_NOT_MET', message: priced.minimumError });

        const order = {
            orderId: await pickOrderId(body.orderId),
            orderType: 'account',
            userCode: req.auth.userCode, // orders always belong to the signed-in user
            pickupType: PICKUP_TYPES.includes(body.pickupType) ? body.pickupType : 'Courier',
            address: String(body.address || '').slice(0, 500),
            ...buildOrderParts(priced, body.products),
            orderTimeAndDate: new Date().toLocaleString('en-GB', { timeZone: 'Asia/Dhaka' }),
            paymentStatus: 'Due',
            orderStatus: 'Pending', // an admin has to approve it first
            selectedAddressDetails: isObject(body.selectedAddressDetails) ? body.selectedAddressDetails : null,
            timeline: [timelineEntry('Pending', { by: 'customer', label: 'Order received' })],
            createdAt: new Date().toISOString(),
        };

        const result = await orders.insertOne({ ...order });
        res.status(201).json({ acknowledged: result.acknowledged, insertedId: result.insertedId, order });
    });

    // One order (owner or admin), including its tracking timeline.
    app.get('/orders/:orderId', requireAuth, async (req, res) => {
        const order = await orders.findOne({ orderId: String(req.params.orderId) });
        if (!order) return res.status(404).json({ message: 'Order not found' });
        if (!canAccessUserCode(req, order.userCode)) return res.status(403).json({ message: 'Forbidden' });
        res.json(order);
    });

    // Used by checkout to pick a unique order id.
    app.get('/order-id', requireAuth, async (_req, res) => {
        const list = await orders.find({}, { projection: { orderId: 1, _id: 0 } }).toArray();
        res.json(list.map((item) => item.orderId));
    });

    app.get('/order-list/:id', requireAdmin, async (req, res) =>
        res.json(await orders.findOne({ productId: String(req.params.id) })));

    app.get('/user-order-list/:userCode', requireAuth, async (req, res) => {
        if (!canAccessUserCode(req, req.params.userCode)) return res.status(403).json({ message: 'Forbidden' });
        res.json(await orders.find({ userCode: req.params.userCode }).toArray());
    });

    app.patch('/order-list/:id', requireAuth, async (req, res) => {
        if (!requireBody(req, res)) return;
        const { paymentStatus } = req.body;
        if (typeof paymentStatus !== 'string' || !paymentStatus) {
            return res.status(400).json({ message: 'paymentStatus is required' });
        }

        const order = await orders.findOne({ orderId: String(req.params.id) });
        if (!order) return res.status(404).json({ message: 'Order not found' });

        if (!isAdmin(req)) {
            if (order.userCode !== req.auth.userCode) return res.status(403).json({ message: 'Forbidden' });
            if (paymentStatus !== CUSTOMER_PAYMENT_STATUS || LOCKED_PAYMENT_STATUSES.includes(order.paymentStatus)) {
                return res.status(403).json({ message: 'You cannot set this payment status' });
            }
        }
        res.json(await orders.updateOne({ orderId: order.orderId }, { $set: { paymentStatus } }));
    });

    app.delete('/order-list/:id', requireAdmin, async (req, res) => {
        if (!requireObjectId(req, res)) return;
        res.json(await orders.deleteOne({ _id: new ObjectId(req.params.id) }));
    });

    // ------------------------------------------------------------------ payments
    app.get('/payment', requireAdmin, async (_req, res) => res.json(await payments.find().toArray()));

    app.post('/payment', requireAuth, async (req, res) => {
        if (!requireBody(req, res)) return;
        if (typeof req.body.orderId !== 'string') return res.status(400).json({ message: 'orderId is required' });

        const order = await orders.findOne({ orderId: req.body.orderId });
        if (!order || (!isAdmin(req) && order.userCode !== req.auth.userCode)) {
            return res.status(404).json({ message: 'Order not found' });
        }
        res.status(201).json(await payments.insertOne({
            ...withoutId(req.body),
            userCode: order.userCode,
            orderId: order.orderId,
            totalPayable: order.toPay, // amount comes from the order, never from the browser
            verification: 'Pending',
            createdAt: new Date().toISOString(),
        }));
    });

    app.get('/payment/:id', requireAdmin, async (req, res) =>
        res.json(await payments.findOne({ productId: String(req.params.id) })));

    app.delete('/payment/:id', requireAdmin, async (req, res) => {
        if (!requireObjectId(req, res)) return;
        res.json(await payments.deleteOne({ _id: new ObjectId(req.params.id) }));
    });

    // ---------------------------------------------------------------------- cart
    app.get('/cart', requireAdmin, async (_req, res) => res.json(await carts.find().toArray()));

    app.post('/cart', requireAuth, async (req, res) => {
        if (!requireBody(req, res)) return;
        res.status(201).json(await carts.insertOne({ ...withoutId(req.body), userCode: req.auth.userCode }));
    });

    app.get('/cart/:id', requireAuth, async (req, res) => {
        if (!canAccessUserCode(req, req.params.id)) return res.status(403).json({ message: 'Forbidden' });
        res.json(await carts.find({ userCode: req.params.id }).toArray());
    });

    app.delete('/cart/:id', requireAuth, async (req, res) => {
        const item = await loadOwnedDoc(carts, req, res);
        if (!item) return;
        res.json(await carts.deleteOne({ _id: item._id }));
    });

    // ------------------------------------------------------------------- address
    app.get('/address', requireAdmin, async (_req, res) => res.json(await address.find().toArray()));

    app.post('/address', requireAuth, async (req, res) => {
        if (!requireBody(req, res)) return;
        res.status(201).json(await address.insertOne({ ...withoutId(req.body), userCode: req.auth.userCode }));
    });

    app.get('/address/:id', requireAuth, async (req, res) => {
        if (!canAccessUserCode(req, req.params.id)) return res.status(403).json({ message: 'Forbidden' });
        res.json(await address.find({ userCode: req.params.id }).toArray());
    });

    // ------------------------------------------------------------- image uploads
    // The ImgBB key lives only on the server; the browser never sees it.
    const upload = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: 4 * 1024 * 1024, files: 1 },
        fileFilter: (_req, file, cb) =>
            cb(null, ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(file.mimetype)),
    });

    app.post('/upload-image', uploadLimiter, upload.single('image'), async (req, res) => {
        if (!config.imgbbApiKey) return res.status(503).json({ success: false, message: 'Uploads are not configured' });
        if (!req.file) return res.status(400).json({ success: false, message: 'A valid image file is required' });

        const form = new FormData();
        form.append('image', req.file.buffer.toString('base64'));
        const response = await fetch(
            `https://api.imgbb.com/1/upload?key=${encodeURIComponent(config.imgbbApiKey)}`,
            { method: 'POST', body: form }
        );
        const data = await response.json().catch(() => ({}));
        if (!data.success) return res.json({ success: false });
        res.json({ success: true, url: data.data.url });
    });

    // ---------------------------------------------------- feature route modules
    const routeContext = {
        config,
        db,
        sms,
        auth,
        collections: { users, orders, payments, reviews, walletTx, errorLogs, premiumHistory, address, dropship },
        pricing,
        settings,
        helpers: { requireBody, requireObjectId, limiter, verifyPassword, pickOrderId, generateUserCode },
    };
    require('./routes/wallet')(app, routeContext);
    require('./routes/reviews')(app, routeContext);
    require('./routes/logs')(app, routeContext);
    require('./routes/pricing')(app, routeContext);
    require('./routes/adminSettings')(app, routeContext);
    require('./routes/direct')(app, routeContext);
    require('./routes/premium')(app, routeContext);
    require('./routes/account')(app, routeContext);
    require('./routes/dropship')(app, routeContext);
    require('./routes/otp')(app, routeContext);

    // ------------------------------------------------------------ misc / errors
    app.get('/', (_req, res) => res.send('TFC Server Running.'));

    app.use((_req, res) => res.status(404).json({ message: 'Not found' }));

    // eslint-disable-next-line no-unused-vars
    app.use(async (err, req, res, _next) => {
        if (err.type === 'entity.parse.failed') return res.status(400).json({ message: 'Invalid JSON' });
        if (err.type === 'entity.too.large' || err.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({ message: 'Payload too large' });
        }
        console.error(err.message); // never echo internals to the client
        try {
            await errorLogs.insertOne({
                source: 'server',
                message: String(err.message).slice(0, 500),
                stack: String(err.stack || '').slice(0, 4000),
                method: req.method,
                url: req.path,
                userCode: req.auth?.userCode || null,
                resolved: false,
                createdAt: new Date().toISOString(),
                createdAtDate: new Date(),
            });
        } catch {
            /* logging must never break the response */
        }
        res.status(500).json({ message: 'Something went wrong' });
    });

    return app;
}

module.exports = { createApp };
