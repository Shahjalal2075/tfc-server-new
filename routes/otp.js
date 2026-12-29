const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { sanitizeUser } = require('../lib/auth');
const { createSms } = require('../lib/sms');
const { normalizePhone, makeOtp, digest, sameDigest } = require('../lib/otp');

const NAME_RE = /^[A-Za-z\s]{3,60}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_TRIES = 5;
const MAX_SMS_PER_HOUR = 5;
const HOUR = 60 * 60 * 1000;

module.exports = function otpRoutes(app, ctx) {
    const { config, db, auth, collections: { users }, helpers: { requireBody, limiter, generateUserCode } } = ctx;
    const sms = ctx.sms || createSms(config);
    const requests = db.collection('otp_requests');
    const resendMs = (config.otpResendSeconds || 60) * 1000;
    const expiresMs = (config.otpExpiresMinutes || 5) * 60 * 1000;
    if (typeof requests.createIndex === 'function') requests.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 }).catch(() => {});

    const sendLimit = limiter(HOUR, config.otpIpPerHour || 10, 'Too many SMS requests from this connection. Try again later.');
    const verifyLimit = limiter(15 * 60 * 1000, 40, 'Too many attempts. Try again later.');
    const fail = (res, status, code, message, extra = {}) => res.status(status).json({ code, message, ...extra });

    /** Sends a fresh code for a pending request, enforcing the resend wait and the hourly SMS limit. */
    async function issue(res, doc, text) {
        const now = Date.now();
        const sends = (doc.sends || []).filter((t) => now - t < HOUR);
        const wait = doc.lastSentAt ? doc.lastSentAt + resendMs - now : 0;
        if (wait > 0) return fail(res, 429, 'TOO_SOON', `Please wait ${Math.ceil(wait / 1000)} seconds before asking for a new code.`, { retryAfter: Math.ceil(wait / 1000) });
        if (sends.length >= MAX_SMS_PER_HOUR) return fail(res, 429, 'TOO_MANY_SMS', 'Too many codes sent to this number. Try again in an hour.');
        const otp = makeOtp();
        try {
            await sms.send(doc.phone, `Your Take From China ${text} code is ${otp}. Valid for ${expiresMs / 60000} minutes. Do not share it.`);
        } catch (err) {
            console.error('SMS error:', err.message);
            return fail(res, 503, 'SMS_FAILED', 'Could not send the SMS right now. Please try again.');
        }
        await requests.updateOne({ _id: doc._id }, {
            $set: { otpHash: digest(config.jwtSecret, doc.kind, doc.phone, otp), expiresAt: now + expiresMs, tries: 0, lastSentAt: now, sends: [...sends, now], purgeAt: new Date(now + HOUR), resetHash: null },
        });
        return res.json({ phone: doc.phone, resendIn: resendMs / 1000, expiresIn: expiresMs / 1000 });
    }

    /** Checks the code. Returns the stored request, or sends the error response and returns null. */
    async function checkOtp(req, res, kind) {
        const phone = normalizePhone(req.body.phone);
        const otp = String(req.body.otp || '');
        const doc = phone && (await requests.findOne({ kind, phone }));
        if (!doc || !doc.otpHash) { fail(res, 400, 'NO_REQUEST', 'Ask for a new code first.'); return null; }
        if (Date.now() > doc.expiresAt) { fail(res, 400, 'OTP_EXPIRED', 'This code has expired. Ask for a new one.'); return null; }
        if (doc.tries >= MAX_TRIES) { fail(res, 429, 'TOO_MANY_TRIES', 'Too many wrong codes. Ask for a new one.'); return null; }
        if (!/^\d{6}$/.test(otp) || !sameDigest(doc.otpHash, digest(config.jwtSecret, kind, phone, otp))) {
            const tries = doc.tries + 1;
            await requests.updateOne({ _id: doc._id }, { $set: { tries } });
            fail(res, 400, 'OTP_WRONG', 'The code is not correct.', { triesLeft: MAX_TRIES - tries });
            return null;
        }
        return doc;
    }

    // ------------------------------------------------------------------- signup
    app.post('/auth/signup/start', sendLimit, async (req, res) => {
        if (!requireBody(req, res)) return;
        const { name, email, password } = req.body;
        const phone = normalizePhone(req.body.phone);
        const valid = typeof name === 'string' && NAME_RE.test(name.trim()) && phone && typeof email === 'string' && EMAIL_RE.test(email.trim())
            && typeof password === 'string' && password.length >= 6 && password.length <= 128;
        if (!valid) return fail(res, 400, 'INVALID_INPUT', 'Please check your name, mobile number, email and password.');
        if (await users.findOne({ email: email.trim() })) return fail(res, 409, 'USER_EXISTS', 'This email is already registered.');
        if (await users.findOne({ phone })) return fail(res, 409, 'PHONE_EXISTS', 'This mobile number is already registered.');

        const fields = { name: name.trim(), email: email.trim(), passwordHash: await bcrypt.hash(password, 10) };
        let doc = await requests.findOne({ kind: 'signup', phone });
        if (doc) {
            await requests.updateOne({ _id: doc._id }, { $set: fields });
            doc = { ...doc, ...fields };
        } else {
            const { insertedId } = await requests.insertOne({ kind: 'signup', phone, ...fields, sends: [], tries: 0 });
            doc = { _id: insertedId, kind: 'signup', phone, sends: [], ...fields };
        }
        return issue(res, doc, 'verification');
    });

    app.post('/auth/signup/resend', sendLimit, async (req, res) => {
        if (!requireBody(req, res)) return;
        const phone = normalizePhone(req.body.phone);
        const doc = phone && (await requests.findOne({ kind: 'signup', phone }));
        if (!doc) return fail(res, 400, 'NO_REQUEST', 'Please fill in the sign-up form again.');
        return issue(res, doc, 'verification');
    });

    app.post('/auth/signup/verify', verifyLimit, async (req, res) => {
        if (!requireBody(req, res)) return;
        const doc = await checkOtp(req, res, 'signup');
        if (!doc) return;
        if (await users.findOne({ email: doc.email })) return fail(res, 409, 'USER_EXISTS', 'This email is already registered.');
        if (await users.findOne({ phone: doc.phone })) return fail(res, 409, 'PHONE_EXISTS', 'This mobile number is already registered.');
        const now = new Date();
        const user = {
            name: doc.name, phone: doc.phone, email: doc.email, password: doc.passwordHash, userCode: await generateUserCode(),
            role: 'user', phoneVerified: true, gender: '', country: '', dob: '',
            joined: now.toLocaleString('en-US', { month: 'long', year: 'numeric' }),
        };
        const { insertedId } = await users.insertOne(user);
        await requests.deleteOne({ _id: doc._id });
        const saved = { ...user, _id: insertedId };
        res.status(201).json({ token: auth.signToken(saved), user: sanitizeUser(saved) });
    });

    // ---------------------------------------------------------- forgot password
    app.post('/auth/forgot/start', sendLimit, async (req, res) => {
        if (!requireBody(req, res)) return;
        const phone = normalizePhone(req.body.phone);
        if (!phone) return fail(res, 400, 'INVALID_INPUT', 'Enter a valid Bangladeshi mobile number.');
        const matches = await users.find({ phone }).toArray();
        if (matches.length === 0) return fail(res, 404, 'NO_ACCOUNT', 'No account found with this mobile number.');
        if (matches.length > 1) return fail(res, 409, 'MULTIPLE_ACCOUNTS', 'More than one account uses this number. Please contact support.');
        let doc = await requests.findOne({ kind: 'reset', phone });
        if (!doc) {
            const { insertedId } = await requests.insertOne({ kind: 'reset', phone, sends: [], tries: 0 });
            doc = { _id: insertedId, kind: 'reset', phone, sends: [] };
        }
        return issue(res, doc, 'password reset');
    });

    app.post('/auth/forgot/verify', verifyLimit, async (req, res) => {
        if (!requireBody(req, res)) return;
        const doc = await checkOtp(req, res, 'reset');
        if (!doc) return;
        const resetToken = crypto.randomBytes(24).toString('hex');
        await requests.updateOne({ _id: doc._id }, { $set: { otpHash: null, resetHash: digest(config.jwtSecret, 'token', doc.phone, resetToken), resetUntil: Date.now() + 10 * 60 * 1000 } });
        res.json({ resetToken });
    });

    app.post('/auth/forgot/reset', verifyLimit, async (req, res) => {
        if (!requireBody(req, res)) return;
        const phone = normalizePhone(req.body.phone);
        const { resetToken, password } = req.body;
        if (typeof password !== 'string' || password.length < 6 || password.length > 128) return fail(res, 400, 'INVALID_INPUT', 'Password must be 6 to 128 characters.');
        const doc = phone && typeof resetToken === 'string' && (await requests.findOne({ kind: 'reset', phone }));
        if (!doc || !doc.resetHash || Date.now() > doc.resetUntil || !sameDigest(doc.resetHash, digest(config.jwtSecret, 'token', phone, resetToken))) {
            return fail(res, 400, 'RESET_EXPIRED', 'This reset has expired. Please start again.');
        }
        const matches = await users.find({ phone }).toArray();
        if (matches.length !== 1) return fail(res, 409, 'MULTIPLE_ACCOUNTS', 'Please contact support.');
        await users.updateOne({ _id: matches[0]._id }, { $set: { password: await bcrypt.hash(password, 10) } });
        await requests.deleteOne({ _id: doc._id });
        res.json({ message: 'Password changed. Please sign in.' });
    });
};
