require('dotenv').config();

const DEFAULT_ORIGINS = [
    'https://takefromchina.com',
    'https://www.takefromchina.com',
    'http://localhost:5173',
    'http://localhost:5174',
];

const list = (value, fallback) =>
    value ? value.split(',').map((s) => s.trim()).filter(Boolean) : fallback;

function loadConfig(env = process.env) {
    const missing = ['DB_USER', 'DB_PASS', 'JWT_SECRET'].filter((k) => !env[k]);
    if (missing.length) {
        throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
    }
    if (env.JWT_SECRET.length < 32) {
        throw new Error('JWT_SECRET must be at least 32 characters long');
    }

    return {
        port: env.PORT || 5000,
        dbUser: env.DB_USER,
        dbPass: env.DB_PASS,
        jwtSecret: env.JWT_SECRET,
        jwtExpiresIn: env.JWT_EXPIRES_IN || '7d',
        allowedOrigins: list(env.ALLOWED_ORIGINS, DEFAULT_ORIGINS),
        imgbbApiKey: env.IMGBB_API_KEY || '',
        // Orders a single connection (IP) may send without an account per hour.
        directOrdersPerHour: Number(env.DIRECT_ORDERS_PER_HOUR) || 15,
        productApiUrl: (env.PRODUCT_API_URL || 'https://product.takefromchina.com').replace(/\/+$/, ''),
        // Lets this server skip the product-server rate limit when checking prices.
        internalApiKey: env.INTERNAL_API_KEY || '',
        // The old admin panel had no login. Only set this to "true" while it is still deployed.
        // SMS (BulkSMSBD) and one-time codes
        bulksmsApiKey: env.BULKSMSBD_API_KEY || '',
        bulksmsSenderId: env.BULKSMSBD_SENDER_ID || '',
        otpResendSeconds: Number(env.OTP_RESEND_SECONDS) || 60,
        otpExpiresMinutes: Number(env.OTP_EXPIRES_MINUTES) || 5,
        otpIpPerHour: Number(env.OTP_IP_PER_HOUR) || 10, // SMS requests one connection may make per hour
        // The old sign-up (no phone check). Keep it "false" on the live site; "true" only for local tests.
        allowDirectSignup: (env.ALLOW_DIRECT_SIGNUP || 'false') === 'true',
        legacyPublicUserList: (env.LEGACY_PUBLIC_USER_LIST || 'false') === 'true',
    };
}

module.exports = { loadConfig };
