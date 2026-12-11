module.exports = function reviewRoutes(app, ctx) {
    const { auth: { requireAuth }, collections: { users, orders, reviews }, helpers: { requireBody } } = ctx;

    // A customer can review a product only after the order was delivered, once per product per order.
    app.post('/reviews', requireAuth, async (req, res) => {
        if (!requireBody(req, res)) return;
        const { orderId, productId, comment } = req.body;
        const rating = Number(req.body.rating);

        if (typeof orderId !== 'string' || typeof productId !== 'string' ||
            !Number.isInteger(rating) || rating < 1 || rating > 5 ||
            (comment !== undefined && typeof comment !== 'string')) {
            return res.status(400).json({ code: 'INVALID_INPUT', message: 'Invalid review' });
        }

        const order = await orders.findOne({ orderId });
        if (!order || order.userCode !== req.auth.userCode) return res.status(404).json({ message: 'Order not found' });
        if (order.orderStatus !== 'Delivered') {
            return res.status(403).json({ code: 'ORDER_NOT_DELIVERED', message: 'You can review products after the order is delivered.' });
        }

        const product = (order.products || []).find((p) => String(p.productId) === productId);
        if (!product) return res.status(404).json({ message: 'Product not found in this order' });

        if (await reviews.findOne({ orderId, productId })) {
            return res.status(409).json({ code: 'ALREADY_REVIEWED', message: 'You already reviewed this product.' });
        }

        const user = await users.findOne({ userCode: req.auth.userCode });
        const review = {
            orderId,
            productId,
            productTitle: product.title || '',
            productImage: product.sku_image || (Array.isArray(product.img) ? product.img[0] : product.img) || '',
            userCode: req.auth.userCode,
            userName: user?.name || '',
            rating,
            comment: (comment || '').trim().slice(0, 1000),
            hidden: false,
            createdAt: new Date().toISOString(),
        };
        await reviews.insertOne({ ...review });
        res.status(201).json(review);
    });

    app.get('/reviews/mine', requireAuth, async (req, res) => {
        const list = await reviews.find({ userCode: req.auth.userCode }).toArray();
        res.json(list.map(({ _id, ...review }) => review));
    });
};
