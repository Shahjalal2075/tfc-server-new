const { ObjectId } = require('mongodb');
const { sanitizeUser } = require('../lib/auth');

const text = (value, max) => typeof value === 'string' && value.trim().length <= max;
// Only these can be changed by the customer. Email, userCode (ID) and joining date are never accepted.
const PROFILE = {
    name: (v) => text(v, 60) && v.trim().length >= 2,
    phone: (v) => typeof v === 'string' && /^\+?\d{10,15}$/.test(v.trim()),
    gender: (v) => ['', 'Male', 'Female', 'Other'].includes(v),
    dob: (v) => v === '' || (/^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(v) < new Date()),
    country: (v) => text(v, 40),
    photoURL: (v) => typeof v === 'string' && /^https:\/\/\S{1,400}$/.test(v),
};
const ADDRESS = { fullName: 80, mobile: 20, district: 40, area: 60, address: 200, postalCode: 10 };

module.exports = function accountRoutes(app, ctx) {
    const { auth: { requireAuth }, collections: { users, address }, helpers: { requireBody, requireObjectId } } = ctx;

    app.patch('/account/profile', requireAuth, async (req, res) => {
        if (!requireBody(req, res)) return;
        const set = {};
        for (const [key, valid] of Object.entries(PROFILE)) {
            const value = req.body[key];
            if (value === undefined) continue;
            if (!valid(value)) return res.status(400).json({ message: `Please check your ${key === 'dob' ? 'date of birth' : key}.` });
            set[key] = value.trim();
        }
        const _id = new ObjectId(req.auth.sub);
        if (Object.keys(set).length) await users.updateOne({ _id }, { $set: set });
        res.json(sanitizeUser(await users.findOne({ _id })));
    });

    const save = async (req, res, existing) => {
        if (!requireBody(req, res)) return;
        const doc = {};
        for (const [key, max] of Object.entries(ADDRESS)) {
            const value = req.body[key] ?? '';
            if (!text(value, max) || (key !== 'postalCode' && !value.trim())) return res.status(400).json({ message: 'Please fill in all required fields.' });
            doc[key] = value.trim();
        }
        const userCode = req.auth.userCode;
        const mine = await address.find({ userCode }).toArray();
        doc.isDefault = Boolean(req.body.isDefault) || mine.length === 0 || Boolean(existing?.isDefault);
        if (doc.isDefault) {
            for (const other of mine.filter((a) => a.isDefault)) await address.updateOne({ _id: other._id }, { $set: { isDefault: false } });
        }
        // Same shape that checkout reads.
        Object.assign(doc, {
            userCode, firstName: doc.fullName, lastName: '', country: 'Bangladesh',
            fullAddress: [doc.address, doc.area, doc.district, 'Bangladesh', doc.postalCode].filter(Boolean).join(', '),
        });
        if (existing) await address.updateOne({ _id: existing._id }, { $set: doc });
        else await address.insertOne({ ...doc, createdAt: new Date().toISOString() });
        res.status(existing ? 200 : 201).json(await address.find({ userCode }).toArray());
    };

    const own = (handler) => async (req, res) => {
        if (!requireObjectId(req, res)) return;
        const found = await address.findOne({ _id: new ObjectId(req.params.id), userCode: req.auth.userCode });
        if (!found) return res.status(404).json({ message: 'Address not found' });
        return handler(req, res, found);
    };

    app.post('/account/address', requireAuth, (req, res) => save(req, res));
    app.put('/account/address/:id', requireAuth, own(save));
    app.delete('/account/address/:id', requireAuth, own(async (req, res, found) => {
        await address.deleteOne({ _id: found._id });
        res.json(await address.find({ userCode: req.auth.userCode }).toArray());
    }));
};
