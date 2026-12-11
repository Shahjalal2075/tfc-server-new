const clip = (value, max) => String(value ?? '').slice(0, max);

module.exports = function logRoutes(app, ctx) {
    const { auth: { optionalAuth }, collections: { errorLogs }, helpers: { limiter } } = ctx;
    const logLimiter = limiter(10 * 60 * 1000, 30, 'Too many error reports.');

    // Browser error reports (from the app's error boundary / window.onerror).
    app.post('/log/error', logLimiter, optionalAuth, async (req, res) => {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        await errorLogs.insertOne({
            source: 'client',
            message: clip(body.message, 500),
            stack: clip(body.stack, 4000),
            componentStack: clip(body.componentStack, 2000),
            url: clip(body.url, 500),
            userAgent: clip(req.headers['user-agent'], 300),
            userCode: req.auth?.userCode || null,
            resolved: false,
            createdAt: new Date().toISOString(),
            createdAtDate: new Date(), // used by the 30-day TTL index
        });
        res.status(204).end();
    });
};
