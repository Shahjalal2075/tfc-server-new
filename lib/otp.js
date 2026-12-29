const crypto = require('crypto');

/** Accepts 01XXXXXXXXX, 8801XXXXXXXXX and +8801XXXXXXXXX. Returns 01XXXXXXXXX or null. */
function normalizePhone(value) {
    if (typeof value !== 'string') return null;
    const digits = value.replace(/[\s-]/g, '').replace(/^\+?88(?=01)/, '');
    return /^01[3-9]\d{8}$/.test(digits) ? digits : null;
}

const makeOtp = () => String(crypto.randomInt(100000, 1000000));
const digest = (secret, ...parts) => crypto.createHmac('sha256', secret).update(parts.join(':')).digest('hex');
const sameDigest = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

module.exports = { normalizePhone, makeOtp, digest, sameDigest };
