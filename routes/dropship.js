const { ObjectId } = require('mongodb');

const STATUSES = ['new', 'contacted', 'approved', 'rejected'];
const clean = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

module.exports = function dropshipRoutes(app, ctx) {
    const { auth: { requireAdmin }, collections: { dropship }, helpers: { requireBody, requireObjectId, limiter } } = ctx;

    // Anyone can apply, logged in or not.
    app.post('/dropship/apply', limiter(60 * 60 * 1000, 10, 'Too many applications. Please try again later.'), async (req, res) => {
        if (!requireBody(req, res)) return;
        const name = clean(req.body.name, 60);
        const phone = clean(req.body.phone, 20).replace(/[\s-]/g, '');
        if (name.length < 2 || !/^\+?\d{10,15}$/.test(phone)) return res.status(400).json({ message: 'Enter your name and a valid phone number.' });
        // an open application from the same phone is not stored twice
        if (!(await dropship.findOne({ phone, status: 'new' }))) {
            await dropship.insertOne({
                name, phone, page: clean(req.body.page, 200), note: clean(req.body.note, 500),
                productId: clean(req.body.productId, 30), status: 'new', createdAt: new Date().toISOString(),
            });
        }
        res.status(201).json({ message: 'Application received. We will contact you soon.' });
    });

    app.get('/admin/dropship', requireAdmin, async (req, res) => {
        const all = (await dropship.find({}).toArray()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        const counts = Object.fromEntries(STATUSES.map((s) => [s, all.filter((a) => a.status === s).length]));
        const list = STATUSES.includes(req.query.status) ? all.filter((a) => a.status === req.query.status) : all;
        const pages = Math.max(1, Math.ceil(list.length / 15));
        const page = Math.min(pages, Math.max(1, Number(req.query.page) || 1));
        res.json({ items: list.slice((page - 1) * 15, page * 15), total: list.length, page, pages, counts });
    });

    app.patch('/admin/dropship/:id', requireAdmin, async (req, res) => {
        if (!requireObjectId(req, res) || !requireBody(req, res)) return;
        if (!STATUSES.includes(req.body.status)) return res.status(400).json({ message: 'Invalid status' });
        const _id = new ObjectId(req.params.id);
        if (!(await dropship.findOne({ _id }))) return res.status(404).json({ message: 'Application not found' });
        await dropship.updateOne({ _id }, { $set: { status: req.body.status } });
        res.json(await dropship.findOne({ _id }));
    });
};
