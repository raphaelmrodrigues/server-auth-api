/** Pacotes do GladiusBot Messager vendidos em dólar (Stripe e PayPal), página checkout-messager.html. */
const { STRIPE_TEST_MODE } = require('./stripe-plans');

const MESSAGER_PLANS = {
    MSG_1000: {
        priceId: 'price_1UiFmoEMmK3pIrxIZuAayZAk',
        productId: 'prod_VjjFN4IwXSHZX0',
        amountUsd: 1.9,
        messages: 1000,
        title: 'Messager - 1000 Sends',
    },
    MSG_3000: {
        priceId: 'price_1UiFsWEMmK3pIrxIPyNe0cKt',
        productId: 'prod_VjjLxHxJPkfVnL',
        amountUsd: 3.8,
        messages: 3000,
        title: 'Messager - 3000 Sends',
    },
    MSG_LIFE: {
        priceId: 'price_1UiFqtEMmK3pIrxIBM3lz5ZR',
        productId: 'prod_VjjJxCPZe1m6Bf',
        amountUsd: 60,
        messages: 99999999,
        lifetime: true,
        title: 'Messager - Lifetime',
    },
};

/**
 * No modo teste usa STRIPE_TEST_PRICE_MSG_1000 etc.; sem a variável, cobra amountUsd direto
 * (o Price live não existe na conta de teste).
 */
function getMessagerPlan(planCode) {
    const code = String(planCode || '').toUpperCase();
    const plan = MESSAGER_PLANS[code];
    if (!plan) return null;
    if (!STRIPE_TEST_MODE) return plan;
    return { ...plan, priceId: process.env[`STRIPE_TEST_PRICE_${code}`] || null };
}

function isMessagerPlanCode(planCode) {
    return Object.prototype.hasOwnProperty.call(MESSAGER_PLANS, String(planCode || '').toUpperCase());
}

module.exports = {
    MESSAGER_PLANS,
    getMessagerPlan,
    isMessagerPlanCode,
};
