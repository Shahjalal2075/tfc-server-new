/** BulkSMSBD sender. Without an API key it only prints the SMS (local development), never in production. */
const API_URL = 'https://bulksmsbd.net/api/smsapi';

function createSms({ bulksmsApiKey = '', bulksmsSenderId = '' } = {}, fetchImpl = globalThis.fetch) {
    return {
        async send(phone, message) {
            if (!bulksmsApiKey) {
                if (process.env.NODE_ENV === 'production') throw new Error('SMS is not configured');
                console.log(`[SMS to ${phone}] ${message}`);
                return;
            }
            const response = await fetchImpl(API_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ api_key: bulksmsApiKey, senderid: bulksmsSenderId, number: `88${phone}`, message, type: 'text' }),
                signal: AbortSignal.timeout(10000),
            });
            const data = await response.json().catch(() => ({}));
            if (Number(data.response_code) !== 202) throw new Error(`SMS failed (code ${data.response_code ?? response.status})`);
        },
    };
}

module.exports = { createSms };
