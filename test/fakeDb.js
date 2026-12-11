// Minimal in-memory stand-in for the MongoDB driver, enough for the route tests.
const { ObjectId } = require('mongodb');

const matchValue = (actual, cond) => {
    if (cond && typeof cond === 'object' && !(cond instanceof ObjectId)) {
        if ('$gte' in cond) return Number(actual) >= cond.$gte;
        return false;
    }
    return String(actual) === String(cond);
};
const match = (doc, query) => Object.entries(query || {}).every(([k, v]) => matchValue(doc[k], v));

class Collection {
    constructor() { this.docs = []; }
    async findOne(q) { return this.docs.find((d) => match(d, q)) || null; }
    find(q) { return { toArray: async () => this.docs.filter((d) => match(d, q)) }; }
    async insertOne(d) {
        const doc = { _id: new ObjectId(), ...d };
        this.docs.push(doc);
        return { acknowledged: true, insertedId: doc._id };
    }
    async updateOne(q, u) {
        const doc = this.docs.find((d) => match(d, q));
        if (!doc) return { matchedCount: 0 };
        Object.assign(doc, u.$set || {});
        for (const [k, v] of Object.entries(u.$inc || {})) doc[k] = (Number(doc[k]) || 0) + v;
        for (const [k, v] of Object.entries(u.$push || {})) {
            doc[k] = doc[k] || [];
            if (v && v.$each) doc[k].push(...v.$each); else doc[k].push(v);
        }
        return { matchedCount: 1 };
    }
    async deleteOne(q) {
        const i = this.docs.findIndex((d) => match(d, q));
        if (i >= 0) this.docs.splice(i, 1);
        return { deletedCount: i >= 0 ? 1 : 0 };
    }
}

function createFakeDb() {
    const cols = {};
    return { cols, collection: (name) => cols[name] || (cols[name] = new Collection()) };
}

module.exports = { createFakeDb };
