// Order life cycle. Every new order starts as "Pending"; an admin approves it
// (-> "Order Placed") and then moves it along. Payment is tracked separately.
const ORDER_STATUSES = [
    'Pending',
    'Order Placed',
    'Purchased',
    'In China Warehouse',
    'Shipped to Bangladesh',
    'Arrived in Bangladesh',
    'Out for Delivery',
    'Delivered',
    'Cancelled',
];

// Payment: Due = nothing submitted yet, Pending = waiting for admin,
// Paid = approved, Rejected = admin rejected it (customer can pay again).
const PAYMENT_STATUSES = ['Due', 'Pending', 'Paid', 'Rejected'];

const labelOf = (status) => status;

// type: 'status' (a stage change) or 'payment' (a payment decision shown as a note).
const timelineEntry = (status, { note = '', by = 'system', label, type = 'status' } = {}) => ({
    status,
    label: label || labelOf(status),
    type,
    note: String(note || '').slice(0, 500),
    by,
    at: new Date().toISOString(),
});

module.exports = { ORDER_STATUSES, PAYMENT_STATUSES, labelOf, timelineEntry };
