const axios = require('axios');
const crypto = require('crypto');

// Nano (XNO) has no payment processor in between: the customer sends XNO straight to your
// own account and this client checks the ledger through any Nano node RPC.
// 1 XNO = 10^30 raw (https://docs.nano.org/protocol-design/distribution-and-units/).
const RAW_PER_XNO = 10n ** 30n;
const ADDRESS_RE = /^(nano|xrb)_[13][13456789abcdefghijkmnopqrstuwxyz]{59}$/;

class NanoClient {
    constructor(config) {
        const requiredFields = ['address'];
        for (let field of requiredFields) {
            if (!config[field]) throw new Error(`Missing required field: ${field}`);
        }
        if (!ADDRESS_RE.test(config.address)) {
            throw new Error('Invalid Nano address: expected nano_ followed by 60 characters');
        }

        this.address = config.address;
        // Public, keyless node by default; point it at your own node in production.
        this.rpcUrl = config.rpcUrl || 'https://node.somenano.com/proxy';
        this.historyCount = config.historyCount || 100;

        this.client = axios.create({
            baseURL: this.rpcUrl,
            timeout: config.timeout || 15000,
            headers: { 'Content-Type': 'application/json' }
        });
    }

    // "1.5" XNO -> "1500000000000000000000000000000" raw, without floating point.
    static toRaw(amount) {
        const text = String(amount).trim();
        if (!/^\d+(\.\d+)?$/.test(text)) throw new Error(`Invalid XNO amount: ${amount}`);
        const [whole, fraction = ''] = text.split('.');
        if (fraction.length > 30) throw new Error('XNO amounts have at most 30 decimals');
        return BigInt(whole) * RAW_PER_XNO + BigInt(fraction.padEnd(30, '0'));
    }

    static fromRaw(raw) {
        const value = BigInt(raw);
        const whole = value / RAW_PER_XNO;
        const fraction = (value % RAW_PER_XNO).toString().padStart(30, '0').replace(/0+$/, '');
        return fraction ? `${whole}.${fraction}` : whole.toString();
    }

    // A few raw (far below 0.000001 XNO) derived from the order id are added to the price, so two
    // open orders for the same price can still be told apart on the ledger.
    static orderTag(orderId) {
        const digest = crypto.createHash('sha256').update(String(orderId)).digest('hex');
        return BigInt('0x' + digest.slice(0, 12)) % 1000000n;
    }

    async rpc(body) {
        let response;
        try {
            response = await this.client.post('', body);
        } catch (error) {
            throw new Error(error.response?.data?.error || error.message);
        }
        if (response.data && response.data.error) throw new Error(response.data.error);
        return response.data;
    }

    async createPayment(options) {
        try {
            const orderId = options.orderId || `ORDER-${Date.now()}`;
            if (options.currency && String(options.currency).toUpperCase() !== 'XNO') {
                throw new Error('Nano payments are priced in XNO (currency: "XNO")');
            }
            const price = NanoClient.toRaw(options.amount);
            if (price <= 0n) throw new Error('Nano payment amount must be above zero');
            const amountRaw = (price + NanoClient.orderTag(orderId)).toString();
            // Nano URI standard: https://docs.nano.org/integration-guides/the-basics/#uri-and-qr-code-standards
            let uri = `nano:${this.address}?amount=${amountRaw}`;
            if (options.description || options.name) {
                uri += `&message=${encodeURIComponent(options.description || options.name)}`;
            }

            return {
                status: 'success',
                data: {
                    orderId: orderId,
                    address: this.address,
                    amount: NanoClient.fromRaw(amountRaw),
                    amountRaw: amountRaw,
                    currency: 'XNO',
                    url: uri,
                    uri: uri,
                    status: 'pending'
                }
            };
        } catch (error) {
            throw new Error(`Payment creation error: ${error.message}`);
        }
    }

    // Nano has no webhooks: call this with { orderId, amountRaw } (as returned by createPayment)
    // whenever you want to know whether the order has been paid.
    async handleCallback(callbackData) {
        try {
            const orderId = callbackData.orderId;
            const amountRaw = callbackData.amountRaw && String(callbackData.amountRaw);
            if (!orderId || !amountRaw) {
                throw new Error('orderId and amountRaw (from createPayment) are required');
            }

            const result = (paymentStatus, transactionId, source) => ({
                status: paymentStatus === 'pending' ? 'pending' : 'success',
                orderId: orderId,
                transactionId: transactionId || null,
                amount: NanoClient.fromRaw(amountRaw),
                amountRaw: amountRaw,
                currency: 'XNO',
                paymentStatus: paymentStatus,
                payer: source || null
            });

            // 1) A confirmed send to us that the wallet has not received yet.
            const receivable = await this.rpc({
                action: 'receivable',
                account: this.address,
                count: String(this.historyCount),
                threshold: amountRaw,
                source: 'true',
                include_only_confirmed: 'true'
            });
            const blocks = receivable.blocks && typeof receivable.blocks === 'object' ? receivable.blocks : {};
            for (const [hash, block] of Object.entries(blocks)) {
                if (block && String(block.amount) === amountRaw) return result('receivable', hash, block.source);
            }

            // 2) Already received into the account. An account that has never received a
            // block answers "Account not found" on some nodes (others an empty history): the
            // order is still pending then, not an error.
            let history;
            try {
                history = await this.rpc({
                    action: 'account_history',
                    account: this.address,
                    count: String(this.historyCount)
                });
            } catch (error) {
                if (error.message !== 'Account not found') throw error;
                history = { history: '' };
            }
            const entries = Array.isArray(history.history) ? history.history : [];
            for (const entry of entries) {
                // Only a receive block the network has confirmed counts as paid.
                if (entry.type === 'receive' && String(entry.confirmed) === 'true'
                    && String(entry.amount) === amountRaw) {
                    return result('received', entry.hash, entry.account);
                }
            }

            return result('pending');
        } catch (error) {
            throw new Error(`Error in Nano callback handling: ${error.message}`);
        }
    }
}

module.exports = NanoClient;
