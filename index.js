const { MongoClient, ServerApiVersion } = require('mongodb');
const { loadConfig } = require('./config');
const { createApp } = require('./app');

const config = loadConfig();

const uri = `mongodb+srv://${encodeURIComponent(config.dbUser)}:${encodeURIComponent(config.dbPass)}@cluster0.s6b6iw5.mongodb.net/?retryWrites=true&w=majority`;
const client = new MongoClient(uri, {
    serverApi: { version: ServerApiVersion.v1, strict: true, deprecationErrors: true },
});

const db = client.db('tfcDB');

// Keep emails unique even under concurrent sign-ups. Skipped (with a warning)
// if old duplicate emails already exist in the collection.
db.collection('users')
    .createIndex({ email: 1 }, { unique: true })
    .catch((err) => console.warn('Could not create unique email index:', err.message));

db.collection('reviews')
    .createIndex({ orderId: 1, productId: 1 }, { unique: true })
    .catch((err) => console.warn('Could not create review index:', err.message));
db.collection('orders')
    .createIndex({ orderId: 1 }, { unique: true })
    .catch((err) => console.warn('Could not create order index:', err.message));
// Error logs older than 30 days are removed automatically.
db.collection('error_logs')
    .createIndex({ createdAtDate: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 })
    .catch((err) => console.warn('Could not create error log index:', err.message));

const app = createApp({ db, config });

app.listen(config.port, () => console.log(`Server running on port ${config.port}`));

module.exports = app;
