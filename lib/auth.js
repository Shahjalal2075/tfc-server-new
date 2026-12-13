const jwt = require('jsonwebtoken');
const { isPremium } = require('./premium');

const PRIVATE_USER_FIELDS = ['password', 'tempOtp', 'otpSetTime'];

/** Remove secrets from a user document before it leaves the server. */
function sanitizeUser(user) {
    if (!user) return user;
    const safe = { ...user };
    PRIVATE_USER_FIELDS.forEach((field) => delete safe[field]);
    safe.isPremium = isPremium(user);
    return safe;
}

function createAuth({ jwtSecret, jwtExpiresIn }) {
    const signToken = (user) =>
        jwt.sign(
            {
                sub: String(user._id),
                email: user.email,
                userCode: user.userCode,
                role: user.role || 'user',
            },
            jwtSecret,
            { expiresIn: jwtExpiresIn }
        );

    const readToken = (req) => {
        const header = req.headers.authorization || '';
        const [scheme, token] = header.split(' ');
        if (scheme !== 'Bearer' || !token) return null;
        try {
            return jwt.verify(token, jwtSecret);
        } catch {
            return null;
        }
    };

    /** Attach req.auth when a valid token is present; never rejects. */
    const optionalAuth = (req, _res, next) => {
        req.auth = readToken(req);
        next();
    };

    const requireAuth = (req, res, next) => {
        const auth = readToken(req);
        if (!auth) return res.status(401).json({ message: 'Authentication required' });
        req.auth = auth;
        next();
    };

    const requireAdmin = (req, res, next) =>
        requireAuth(req, res, () => {
            if (req.auth.role !== 'admin') {
                return res.status(403).json({ message: 'Admin access required' });
            }
            next();
        });

    const isAdmin = (req) => req.auth?.role === 'admin';
    const canAccessUserCode = (req, userCode) =>
        isAdmin(req) || (Boolean(userCode) && req.auth?.userCode === userCode);

    return { signToken, optionalAuth, requireAuth, requireAdmin, isAdmin, canAccessUserCode };
}

module.exports = { createAuth, sanitizeUser };
