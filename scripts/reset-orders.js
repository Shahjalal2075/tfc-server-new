/**
 * Clears order history so the shop can start fresh after switching to 1688:
 * orders, payments, carts, reviews and error logs. Customers, addresses and wallets stay.
 *
 *   node scripts/reset-orders.js            -> only shows how many records would be deleted
 *   node scripts/reset-orders.js --confirm  -> really deletes them
 */
require('dotenv').config();
const { MongoClient, ServerApiVersion } = require('mongodb');

const COLLECTIONS = ['orders', 'payment', 'carts', 'reviews', 'error_logs'];

async function main() {
    const { DB_USER, DB_PASS } = process.env;
    if (!DB_USER || !DB_PASS) throw new Error('Set DB_USER and DB_PASS in .env');
    const confirm = process.argv.includes('--confirm');

    const uri = `mongodb+srv://${encodeURIComponent(DB_USER)}:${encodeURIComponent(DB_PASS)}@cluster0.s6b6iw5.mongodb.net/?retryWrites=true&w=majority`;
    const client = new MongoClient(uri, { serverApi: { version: ServerApiVersion.v1, strict: true, deprecationErrors: true } });
    try {
        const db = client.db('tfcDB');
        for (const name of COLLECTIONS) {
            const count = await db.collection(name).countDocuments();
            if (confirm) {
                await db.collection(name).deleteMany({});
                console.log(`${name}: deleted ${count}`);
            } else {
                console.log(`${name}: ${count} records (not deleted, add --confirm to delete)`);
            }
        }
        if (confirm) console.log('Also clear the Redis cache in the Upstash console (or wait for it to expire).');
    } finally {
        await client.close();
    }
}

main().catch((err) => { console.error(err.message); process.exit(1); });
