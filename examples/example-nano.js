const express = require('express');
const bodyParser = require('body-parser');
const NanoClient = require('../lib/nano');

const app = express();
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

// Nano (XNO) yapılandırması: sadece XNO alacağınız kendi hesabınız, API anahtarı yok
const nanoClient = new NanoClient({
    address: 'nano_YOUR_ACCOUNT_ADDRESS',
    rpcUrl: 'https://node.somenano.com/proxy' // Opsiyonel: kendi node'unuz
});

// Gerçek uygulamada siparişleri veritabanında saklayın
const orders = {};

// Ödeme oluşturma
app.get('/create-payment', async (req, res) => {
    try {
        const payment = await nanoClient.createPayment({
            amount: '0.5',
            currency: 'XNO',
            orderId: `ORDER-${Date.now()}`,
            description: 'Test Product'
        });

        console.log('Payment created:', payment);
        orders[payment.data.orderId] = payment.data;

        // payment.data.uri bir "nano:" bağlantısıdır: link veya QR kod olarak gösterin
        res.json({
            orderId: payment.data.orderId,
            payTo: payment.data.address,
            amount: payment.data.amount,
            uri: payment.data.uri
        });
    } catch (error) {
        console.error('Error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// Nano'da webhook yok: ödeme durumunu bu uç noktadan sorgulayın
app.get('/check-payment/:orderId', async (req, res) => {
    try {
        const order = orders[req.params.orderId];
        if (!order) return res.status(404).json({ error: 'Order not found' });

        const result = await nanoClient.handleCallback({
            orderId: order.orderId,
            amountRaw: order.amountRaw
        });

        if (result.status === 'success') {
            console.log('Payment successful!');
            console.log('Order ID:', result.orderId);
            console.log('Block:', result.transactionId);
            console.log('Paid:', result.amount, result.currency);
        }

        res.json(result);
    } catch (error) {
        console.error('Error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    console.log(`Create payment: http://localhost:${PORT}/create-payment`);
});
