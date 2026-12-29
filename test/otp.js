// Run with: node test/otp.js
const { createApp } = require('../app');
const { createFakeDb } = require('./fakeDb');
const { createSms } = require('../lib/sms');
const { normalizePhone } = require('../lib/otp');

const db = createFakeDb();
const config = { jwtSecret: 'x'.repeat(40), jwtExpiresIn: '1h', allowedOrigins: [], imgbbApiKey: '', directOrdersPerHour: 100, productApiUrl: 'http://product.test', internalApiKey: '', legacyPublicUserList: false, otpResendSeconds: 60, otpExpiresMinutes: 5, otpIpPerHour: 1000, allowDirectSignup: false };
const sent = [];
let smsDown = false;
const sms = { async send(phone, message) { if (smsDown) throw new Error('down'); sent.push({ phone, code: message.match(/\d{6}/)[0], message }); } };
const app = createApp({ db, config, sms });

let passed = 0;
const failures = [];
const check = (name, cond) => { if (cond) passed += 1; else failures.push(name); };

(async () => {
    const server = app.listen(0);
    const base = `http://localhost:${server.address().port}`;
    const call = async (path, body) => {
        const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { s: res.status, j: await res.json().catch(() => ({})) };
    };
    const requests = db.collection('otp_requests');
    const users = db.collection('users');
    const form = { name: 'Rahim Uddin', phone: '01712345678', email: 'rahim@x.com', password: 'secret12' };
    const age = (kind, phone, ms) => requests.findOne({ kind, phone }).then((d) => requests.updateOne({ _id: d._id }, { $set: { lastSentAt: d.lastSentAt - ms } }));

    check('phone formats', normalizePhone('+8801712345678') === '01712345678' && normalizePhone('017 1234-5678') === '01712345678' && normalizePhone('01212345678') === null && normalizePhone('1234') === null);

    // ---- signup
    let r = await call('/user-list', form);
    check('old sign-up is closed', r.s === 410 && (await users.find({}).toArray()).length === 0);
    r = await call('/auth/signup/start', { ...form, phone: '12345' });
    check('bad phone rejected', r.s === 400 && sent.length === 0);
    r = await call('/auth/signup/start', form);
    check('start sends a code, resend wait 60s', r.s === 200 && r.j.resendIn === 60 && sent.length === 1 && sent[0].phone === '01712345678');
    check('no account before the code', (await users.find({}).toArray()).length === 0);
    check('code is stored hashed, password hashed', !JSON.stringify(await requests.findOne({ kind: 'signup' })).includes(sent[0].code) && !JSON.stringify(await requests.findOne({ kind: 'signup' })).includes(form.password));
    r = await call('/auth/signup/resend', { phone: form.phone });
    check('resend too soon is refused', r.s === 429 && r.j.retryAfter > 0 && sent.length === 1);
    await age('signup', form.phone, 61000);
    r = await call('/auth/signup/resend', { phone: form.phone });
    check('resend after 60s', r.s === 200 && sent.length === 2);
    r = await call('/auth/signup/verify', { phone: form.phone, otp: sent[0].code });
    check('old code stops working after resend', r.s === 400 && r.j.code === 'OTP_WRONG' && r.j.triesLeft === 4);
    r = await call('/auth/signup/verify', { phone: form.phone, otp: sent[1].code });
    check('right code creates the account', r.s === 201 && r.j.token && r.j.user.phoneVerified === true && r.j.user.email === form.email && !r.j.user.password);
    const created = await users.findOne({ email: form.email });
    check('user saved with hashed password', created.role === 'user' && created.password.startsWith('$2') && created.userCode);
    check('pending request removed', (await requests.find({ kind: 'signup' }).toArray()).length === 0);
    r = await call('/auth/login', { email: form.email, password: form.password });
    check('can log in', r.s === 200);
    r = await call('/auth/signup/start', { ...form, email: 'other@x.com' });
    check('number already used', r.s === 409 && r.j.code === 'PHONE_EXISTS');
    r = await call('/auth/signup/start', { ...form, phone: '01812345678' });
    check('email already used', r.s === 409 && r.j.code === 'USER_EXISTS');

    // wrong codes lock the code, expiry
    const other = { name: 'Karim Ali', phone: '01912345678', email: 'k@x.com', password: 'secret12' };
    await call('/auth/signup/start', other);
    const code = sent.at(-1).code;
    for (let i = 0; i < 5; i += 1) await call('/auth/signup/verify', { phone: other.phone, otp: '000000' === code ? '111111' : '000000' });
    r = await call('/auth/signup/verify', { phone: other.phone, otp: code });
    check('5 wrong tries lock the code', r.s === 429 && r.j.code === 'TOO_MANY_TRIES');
    await age('signup', other.phone, 61000);
    await call('/auth/signup/resend', { phone: other.phone });
    const doc = await requests.findOne({ kind: 'signup', phone: other.phone });
    await requests.updateOne({ _id: doc._id }, { $set: { expiresAt: Date.now() - 1 } });
    r = await call('/auth/signup/verify', { phone: other.phone, otp: sent.at(-1).code });
    check('expired code', r.s === 400 && r.j.code === 'OTP_EXPIRED');
    smsDown = true;
    await age('signup', other.phone, 61000);
    r = await call('/auth/signup/resend', { phone: other.phone });
    check('SMS failure is reported, wait not used up', r.s === 503);
    smsDown = false;
    r = await call('/auth/signup/resend', { phone: other.phone });
    check('retry works right after a failed SMS', r.s === 200);

    // hourly limit per number
    const spam = { name: 'Spam Person', phone: '01512345678', email: 's@x.com', password: 'secret12' };
    await call('/auth/signup/start', spam);
    let last;
    for (let i = 0; i < 5; i += 1) { await age('signup', spam.phone, 61000); last = await call('/auth/signup/resend', { phone: spam.phone }); }
    check('max 5 SMS per number per hour', last.s === 429 && last.j.code === 'TOO_MANY_SMS');

    // ---- forgot password
    r = await call('/auth/forgot/start', { phone: '01612345678' });
    check('no account for this number', r.s === 404 && r.j.code === 'NO_ACCOUNT');
    const before = sent.length;
    r = await call('/auth/forgot/start', { phone: '+8801712345678' });
    check('code sent to an existing number', r.s === 200 && sent.length === before + 1 && sent.at(-1).phone === '01712345678');
    r = await call('/auth/forgot/reset', { phone: form.phone, resetToken: 'x'.repeat(48), password: 'newpass1' });
    check('cannot reset without the code', r.s === 400);
    r = await call('/auth/forgot/verify', { phone: form.phone, otp: '999999' });
    check('wrong reset code', r.s === 400);
    r = await call('/auth/forgot/verify', { phone: form.phone, otp: sent.at(-1).code });
    check('right code gives a reset token', r.s === 200 && r.j.resetToken.length === 48);
    const { resetToken } = r.j;
    r = await call('/auth/forgot/reset', { phone: form.phone, resetToken, password: '123' });
    check('short password refused', r.s === 400);
    r = await call('/auth/forgot/reset', { phone: form.phone, resetToken: 'a'.repeat(48), password: 'newpass1' });
    check('wrong token refused', r.s === 400);
    r = await call('/auth/forgot/reset', { phone: form.phone, resetToken, password: 'newpass1' });
    check('password changed', r.s === 200);
    r = await call('/auth/login', { email: form.email, password: 'newpass1' });
    check('new password works', r.s === 200);
    r = await call('/auth/login', { email: form.email, password: form.password });
    check('old password stops working', r.s === 401);
    r = await call('/auth/forgot/reset', { phone: form.phone, resetToken, password: 'another1' });
    check('token works only once', r.s === 400);
    await users.insertOne({ name: 'Twin', phone: '01412345678', email: 't1@x.com', password: 'x', userCode: '700001', role: 'user' });
    await users.insertOne({ name: 'Twin 2', phone: '01412345678', email: 't2@x.com', password: 'x', userCode: '700002', role: 'user' });
    r = await call('/auth/forgot/start', { phone: '01412345678' });
    check('two accounts on one number: contact support', r.s === 409 && r.j.code === 'MULTIPLE_ACCOUNTS');

    // ---- login with a mobile number
    r = await call('/auth/login', { identifier: '+8801712345678', password: 'newpass1' });
    check('login with mobile number', r.s === 200 && r.j.user.email === form.email && r.j.token);
    r = await call('/auth/login', { identifier: '01712-345678', password: 'newpass1' });
    check('number written with a dash', r.s === 200);
    r = await call('/auth/login', { identifier: '01712345678', password: 'wrong-pass' });
    check('wrong password with a number', r.s === 401);
    r = await call('/auth/login', { identifier: '01312345678', password: 'newpass1' });
    check('unknown number', r.s === 404);
    r = await call('/auth/login', { identifier: form.email, password: 'newpass1' });
    check('email login still works', r.s === 200);
    r = await call('/auth/login', { email: form.email, password: 'newpass1' });
    check('old "email" field still works', r.s === 200);
    r = await call('/auth/login', { identifier: '01412345678', password: 'x' });
    check('same number on two old accounts: password picks the account', r.s === 200 && r.j.user.email === 't1@x.com');

    // ---- BulkSMSBD request
    const calls = [];
    const fake = (code) => async (url, init) => { calls.push({ url, body: Object.fromEntries(init.body) }); return { status: 200, json: async () => ({ response_code: code }) }; };
    await createSms({ bulksmsApiKey: 'KEY', bulksmsSenderId: 'SID' }, fake(202)).send('01712345678', 'hi');
    check('BulkSMSBD request', calls[0].url === 'https://bulksmsbd.net/api/smsapi' && calls[0].body.api_key === 'KEY' && calls[0].body.senderid === 'SID' && calls[0].body.number === '8801712345678' && calls[0].body.type === 'text');
    let threw = false;
    try { await createSms({ bulksmsApiKey: 'KEY' }, fake(1007)).send('01712345678', 'hi'); } catch { threw = true; }
    check('BulkSMSBD error code is an error', threw);

    server.close();
    console.log(`passed ${passed}, failed ${failures.length}`);
    failures.forEach((f) => console.log('FAIL:', f));
    process.exit(failures.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
