/**
 * Creates (or updates) an admin account.
 *
 *   ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='a-long-password' ADMIN_NAME='Your Name' npm run create-admin
 *
 * Needs DB_USER and DB_PASS (from .env). Safe to run again: it only updates that one account.
 */
require('dotenv').config();
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { MongoClient, ServerApiVersion } = require('mongodb');

async function main() {
    const { DB_USER, DB_PASS, ADMIN_EMAIL, ADMIN_PASSWORD, ADMIN_NAME } = process.env;
    if (!DB_USER || !DB_PASS || !ADMIN_EMAIL || !ADMIN_PASSWORD) {
        throw new Error('Set DB_USER, DB_PASS, ADMIN_EMAIL and ADMIN_PASSWORD');
    }
    if (ADMIN_PASSWORD.length < 10) throw new Error('ADMIN_PASSWORD must be at least 10 characters');

    const uri = `mongodb+srv://${encodeURIComponent(DB_USER)}:${encodeURIComponent(DB_PASS)}@cluster0.s6b6iw5.mongodb.net/?retryWrites=true&w=majority`;
    const client = new MongoClient(uri, { serverApi: { version: ServerApiVersion.v1, strict: true, deprecationErrors: true } });

    try {
        const users = client.db('tfcDB').collection('users');
        const email = ADMIN_EMAIL.trim();
        const password = await bcrypt.hash(ADMIN_PASSWORD, 10);
        const existing = await users.findOne({ email });

        if (existing) {
            await users.updateOne({ _id: existing._id }, { $set: { password, role: 'admin' } });
            console.log(`Updated existing account ${email} -> admin`);
        } else {
            await users.insertOne({
                name: (ADMIN_NAME || 'Admin').trim(),
                email,
                phone: '',
                password,
                role: 'admin',
                userCode: String(crypto.randomInt(100000, 1000000)),
                gender: '',
                country: '',
                dob: '',
                joined: new Date().toLocaleString('en-US', { month: 'long', year: 'numeric' }),
            });
            console.log(`Created admin account ${email}`);
        }
    } finally {
        await client.close();
    }
}

main().catch((err) => {
    console.error(err.message);
    process.exit(1);
});
