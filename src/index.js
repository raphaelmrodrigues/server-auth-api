require('dotenv').config();

const jwt = require('jsonwebtoken');
const express = require('express');
const mongoose = require('mongoose');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { STRIPE_TEST_MODE } = require('./stripe-plans');
const stripe = require('stripe')(STRIPE_TEST_MODE ? process.env.STRIPE_TEST_SECRET_KEY : process.env.STRIPE_SECRET_KEY);
const { MercadoPagoConfig, Preference, Payment } = require('mercadopago');
const sgMail = require('@sendgrid/mail');
const {
    issueLicenseSession,
    verifyLicenseSession,
    assertLicenseActive,
    verifySessionSignature,
    verifySessionMark,
    buildSessionIssueOptions,
} = require('./license-session');
const {
    issueMessagerSession,
    verifyMessagerSession,
    issueMessagerBatchTicket,
    verifyMessagerBatchTicket,
    issueMessagerSendTicket,
    maskMessageCount,
} = require('./messager-session');
const { resolveMessagerTargets } = require('./messager-filters');
const {
    MESSAGER_TRIAL_CREDITS,
    normalizePlayerId,
    buildMessagerClientMeta,
    tryClaimMessagerTrial,
    recordMessagerSend,
    getMessagerAdminSummary,
} = require('./messager-monitor');

function sessionJsonPayload(session, extra = {}) {
    const payload = {
        p: session.p,
        token: session.token,
        qs: session.qs,
        ...extra,
    };
    if (session.k) {
        payload.k = session.k;
    }
    return payload;
}
const {
    recordSessionOk,
    recordSessionFail,
    getBlockedEvents,
    getDashboard,
} = require('./bot-monitor');
const {
    registerAppTelemetryRoutes,
    getAndroidDashboard,
} = require('./app-telemetry');
const {
    guardPrecheck,
    configurePlayerGuard,
    logSuspiciousNoLicense,
    listBlockedPlayers,
    blockPlayer,
    unblockPlayer,
    getAbuseSummary,
    buildClientContext,
} = require('./player-guard');
const {
    DEFAULT_SUBJECT,
    buildBroadcastEmailHtml,
    aggregateCustomerEmails,
    sendBroadcastEmails,
    isValidEmail,
    normalizeEmail,
    getCustomerEmailStats,
} = require('./email-broadcast');
const {
    MP_PLANS,
    MP_STATEMENT_DESCRIPTOR,
    getMercadoPagoPlan,
    buildMercadoPagoExternalReference,
    parsePlanCodeFromExternalReference,
    resolvePlanLabel,
    resolvePlanTitleForDb,
} = require('./mercadopago-plans');
const {
    STRIPE_PLANS,
    getStripePlan,
    findStripePlanByPrice,
} = require('./stripe-plans');
const {
    MESSAGER_PLANS,
    getMessagerPlan,
    isMessagerPlanCode,
} = require('./messager-plans');
const paypal = require('./paypal');
const {
    PURCHASE_FROM,
    PURCHASE_REPLY_TO,
    buildPurchaseEmailHtml,
    buildCardPurchaseEmailHtml,
    buildMessagerPurchaseEmailHtml,
    buildCryptoConfirmationEmailHtml,
    buildCryptoRejectionEmailHtml,
    buildPasswordResetEmailHtml,
    buildPasswordResetEmailText,
    buildMessagerWelcomeEmailHtml,
    buildMessagerWelcomeEmailText,
    buildMessagerRegisterAdminEmailHtml,
    buildSiteWelcomeEmailHtml,
    buildSiteWelcomeEmailText,
    getPurchaseEmailAttachments,
} = require('./purchase-email');
const {
    ITCH_PLANS,
    MESSAGER_ITCH_PLANS,
    isItchLicenseKey,
    isItchLicenseRecord,
    isMessagerLicenseKey,
    generateMessagerLicenseKey,
    applyItchActivationDates,
    buildItchLicenseDocument,
    buildMessagerItchLicenseDocument,
    licensesToItchCsv,
} = require('./itch-licenses');
const {
    enrichLicenseFromDownloadKey,
    fetchProfileGames,
} = require('./itch-api');
const {
    registerForumRoutes,
} = require('./forum-board');
const {
    SiteUser,
    registerSiteAuthRoutes,
    resolveSiteUser,
} = require('./site-auth');
sgMail.setApiKey(process.env.SENDGRID_API_KEY);
configurePlayerGuard({ sgMail });

const app = express();
app.use(cors());

const CANONICAL_HOST = process.env.CANONICAL_HOST || 'gldbotserver.com';
const PUBLIC_BASE_URL = STRIPE_TEST_MODE ? 'http://localhost:4000' : `https://${CANONICAL_HOST}`;
app.use((req, res, next) => {
    const host = (req.headers.host || '').toLowerCase();
    if (host.startsWith('www.')) {
        return res.redirect(301, 'https://' + CANONICAL_HOST + req.originalUrl);
    }
    next();
});

app.get('/robots.txt', (req, res) => {
    res.type('text/plain').send(
        'User-agent: *\nAllow: /\n\nSitemap: https://' + CANONICAL_HOST + '/sitemap.xml\n'
    );
});

app.get('/sitemap.xml', (req, res) => {
    const paths = ['/', '/privacy', '/patch-notes', '/forum', '/account'];
    const body = '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
        paths.map(p => '  <url><loc>https://' + CANONICAL_HOST + p + '</loc></url>').join('\n') +
        '\n</urlset>\n';
    res.type('application/xml').send(body);
});

app.use(express.static('public'));
app.use(express.static('src'));
const port = 4000;
const storage = multer.memoryStorage();
const upload = multer({ storage: storage }).single('attachment');

const mercadoPagoClient = new MercadoPagoConfig({
    accessToken: process.env.MERCADO_PAGO_ACESS_TOKEN,
});
const preferenceAPI = new Preference(mercadoPagoClient);
const paymentAPI = new Payment(mercadoPagoClient);

const JWT_SECRET = process.env.JWT_SECRET;
const GLOBAL_EXPIRATION_DATE = process.env.GLOBAL_EXPIRATION_DATE;
const GLOBAL_REFRESH_TOKEN = process.env.GLOBAL_REFRESH_TOKEN;
const GLOBAL_TOKEN = process.env.GLOBAL_TOKEN;
const YOUR_DOMAIN = process.env.YOUR_DOMAIN;
const endpointSecret = STRIPE_TEST_MODE ? process.env.STRIPE_TEST_ENDPOINT_SECRET : process.env.ENDPOINT_SECRET;
var globalAnnouncement = '';
var globalAnnouncementUpdatedAt = null;
const ITCH_HUB_URL = process.env.ITCH_HUB_URL || 'https://gladiusbot.itch.io/gladiusbot';
const CHROME_WEB_STORE_URL = process.env.CHROME_WEB_STORE_URL || 'https://chromewebstore.google.com/detail/gladiusbot/fincifcpkcbcongikgggepbgonnbfopa';

async function linkLicenseToPlayer(LicenseModel, licenseData, idkps) {
    const existingLicense = await LicenseModel.findOne({ playerid: idkps });

    if (isItchLicenseRecord(licenseData)) {
        applyItchActivationDates(licenseData);
        if (!licenseData.payment_method) {
            licenseData.payment_method = 'itch';
        }
    }

    if (existingLicense) {
        const trialStatus = existingLicense.trial;
        await LicenseModel.deleteOne({ _id: existingLicense._id });
        licenseData.playerid = idkps;
        licenseData.trial = trialStatus;
    } else {
        licenseData.playerid = idkps;
    }

    await licenseData.save();
}

function formatLicenseStillValidMessage(licenseKey, expireDate) {
    const expiry = new Date(expireDate);
    const formattedExpiry = isNaN(expiry.getTime())
        ? String(expireDate)
        : expiry.toLocaleString('en-US', {
            year: 'numeric',
            month: 'long',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            hour12: true
        });
    return `License ${licenseKey} is still valid until ${formattedExpiry}.`;
}


const License = mongoose.model('license', {
    playerid: String,
    user: String,
    password: String,
    licenseKey: String,
    plan: String,
    messages: Number,
    expireDate: Date,
    trial: Boolean,
    valid: String,
    email: String,
    country: String,
    sessionId: String,
    payment_id: String,
    payment_method: String,
    resetToken: String,
    resetTokenExpiration: Date,
    isAdmin: Boolean,
    transaction_amount: Number,
    /** Estorno ou contestação: a licença é invalidada (expireDate = momento da revogação). */
    revokedAt: Date,
    revokedReason: String,
    /** Chave MSG-... do Messager: conta (user) que resgatou, para estorno descontar os envios. */
    redeemedBy: String,
    redeemedAt: Date,
    /** Messager: trial gratuito já concedido nesta conta */
    msgTrialClaimed: Boolean,
    /** Messager: playerId que recebeu o trial nesta conta */
    msgTrialPlayerId: String,
    /** Messager: trial negado porque playerId já usou em outra conta */
    msgTrialDenied: Boolean,
    msgLastPlayerId: String,
    msgLastIp: String,
    msgLastCountry: String,
    msgLastCity: String,
    msgLastSendAt: Date,
});

// Modelo para Auditoria de Webhooks e Logs
const saleAuditSchema = new mongoose.Schema({
    timestamp: { type: Date, default: Date.now, required: true },
    paymentId: { type: String, required: true },
    webhookType: { type: String },
    webhookData: { type: Object }, // Dados brutos do Webhook (req.body)
    paymentDetails: { type: Object }, // Detalhes completos da API do Mercado Pago
    email: { type: String },
    planCode: { type: String },
    status: { type: String, enum: ['approved', 'pending', 'ignored', 'error', 'update'] },
    // Liga a um documento da coleção License
    licenseLink: { type: mongoose.Schema.Types.ObjectId, ref: 'license', default: null },
    auditNotes: { type: String }
});

const SaleAudit = mongoose.model('SaleAudit', saleAuditSchema);

// Planos disponíveis para pagamento via Binance Gift Card (cripto).
const CRYPTO_GIFTCARD_PLANS = {
    '15DAYS': { days: 15, label: 'GLDbot - 15 days', giftUsd: 2 },
    '30DAYS': { days: 30, label: 'GLDbot - 30 days', giftUsd: 4 },
    '60DAYS': { days: 60, label: 'GLDbot - 60 days', giftUsd: 6 },
};

// Planos disponíveis para transferência direta em USDT (rede Solana).
const CRYPTO_USDT_PLANS = {
    '15DAYS': { days: 15, label: 'GLDbot - 15 days', usdt: '1.92' },
    '30DAYS': { days: 30, label: 'GLDbot - 30 days', usdt: '3.38' },
    '60DAYS': { days: 60, label: 'GLDbot - 60 days', usdt: '6.62' },
};

// Pedido de licença pago com criptomoeda (gift card ou USDT) — verificação manual.
const cryptoOrderSchema = new mongoose.Schema({
    orderId: { type: String, required: true, unique: true, index: true },
    method: { type: String, enum: ['giftcard', 'usdt'], default: 'giftcard' },
    network: { type: String, enum: ['solana', 'bsc'], default: 'solana' },
    plan: { type: String, enum: ['15DAYS', '30DAYS', '60DAYS'], required: true },
    planDays: { type: Number, required: true },
    planLabel: { type: String },
    email: { type: String, required: true },
    giftCardCode: { type: String, default: null },
    txHash: { type: String, default: null },
    amount: { type: String, default: null },
    hasProof: { type: Boolean, default: false },
    status: { type: String, enum: ['pending', 'generated', 'rejected'], default: 'pending' },
    licenseKey: { type: String, default: null },
    adminNotes: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
});

const CryptoOrder = mongoose.model('CryptoOrder', cryptoOrderSchema);

// Persiste o último anúncio global num único documento, para sobreviver a reinícios do servidor.
const announcementSchema = new mongoose.Schema({
    key: { type: String, default: 'global', unique: true, index: true },
    text: { type: String, default: '' },
    updatedAt: { type: Date, default: Date.now },
});
const Announcement = mongoose.model('Announcement', announcementSchema);

// Carrega o anúncio salvo no banco para a memória (chamado na inicialização, após conectar ao Mongo).
async function loadAnnouncementFromDb() {
    try {
        const doc = await Announcement.findOne({ key: 'global' }).lean();
        if (doc) {
            globalAnnouncement = doc.text || '';
            globalAnnouncementUpdatedAt = doc.updatedAt || null;
            console.log('Anúncio carregado do banco de dados.');
        }
    } catch (err) {
        console.error('Erro ao carregar anúncio do banco:', err);
    }
}

// Atualiza a memória (mantém a funcionalidade mesmo se o banco falhar) e persiste no Mongo (best-effort).
async function persistAnnouncement(text) {
    const clean = text || '';
    const now = new Date();
    globalAnnouncement = clean;
    globalAnnouncementUpdatedAt = now;
    try {
        await Announcement.findOneAndUpdate(
            { key: 'global' },
            { $set: { key: 'global', text: clean, updatedAt: now } },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );
    } catch (err) {
        console.error('Erro ao salvar anúncio no banco:', err);
    }
}

// Upload dedicado ao comprovante (print) do gift card — opcional, até 8MB.
const uploadCryptoProof = multer({
    storage: storage,
    limits: { fileSize: 8 * 1024 * 1024 },
}).single('proof');

function generateCryptoOrderId() {
    return 'GC-' + crypto.randomBytes(9).toString('hex').toUpperCase();
}

/**
 * Gera a licença de uma Checkout Session paga. Idempotente por session.id:
 * a Stripe reenvia o mesmo evento e o completed/async_succeeded podem chegar os dois.
 */
async function fulfillStripeSession(sessionId, eventType) {
    const audit = {
        paymentId: sessionId,
        webhookType: eventType,
        status: 'pending',
        auditNotes: 'Stripe: processamento iniciado.',
    };

    const session = await stripe.checkout.sessions.retrieve(sessionId, {
        expand: ['line_items'],
    });
    audit.paymentDetails = {
        id: session.id,
        payment_status: session.payment_status,
        amount_total: session.amount_total,
        currency: session.currency,
        payment_intent: session.payment_intent,
        metadata: session.metadata,
    };

    if (session.payment_status !== 'paid') {
        audit.auditNotes = `Stripe: pagamento ainda não confirmado (${session.payment_status}).`;
        await new SaleAudit(audit).save();
        return;
    }

    const existing = await License.findOne({ sessionId: session.id });
    if (existing) {
        audit.status = 'ignored';
        audit.licenseLink = existing._id;
        audit.auditNotes = 'Stripe: licença já gerada para esta sessão (evento repetido).';
        await new SaleAudit(audit).save();
        return;
    }

    const priceId = session.line_items?.data?.[0]?.price?.id;
    let match = findStripePlanByPrice(priceId);
    if (!match && session.metadata?.plan_code) {
        const plan = getStripePlan(session.metadata.plan_code);
        if (plan) match = { code: session.metadata.plan_code.toUpperCase(), plan };
    }
    const email = normalizeEmail(session.customer_email || session.customer_details?.email || '');
    audit.email = email;
    audit.planCode = match?.code;

    if (!match || !email) {
        audit.status = 'error';
        audit.auditNotes = `Stripe: plano ou e-mail ausente (price=${priceId || 'N/A'}, email=${email || 'N/A'}).`;
        await new SaleAudit(audit).save();
        console.error(audit.auditNotes);
        return;
    }

    await issuePaidLicense({
        audit,
        orderId: session.id,
        paymentId: typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id,
        paymentMethod: 'stripe',
        plan: match.plan,
        email,
        amount: (session.amount_total || 0) / 100,
        country: session.customer_details?.address?.country || '',
        customerName: session.customer_details?.name || '',
    });
}

/**
 * Cria a licença de um pagamento em dólar confirmado (Stripe ou PayPal) e envia o e-mail.
 * Upsert atômico por orderId (gravado em License.sessionId): eventos repetidos ou simultâneos
 * do mesmo pedido não geram duas licenças.
 */
async function issuePaidLicense({ audit, orderId, paymentId, paymentMethod, plan, email, amount, country, customerName }) {
    const label = paymentMethod === 'paypal' ? 'PayPal' : 'Stripe';
    const expireDate = new Date();
    expireDate.setDate(expireDate.getDate() + plan.duration);
    const result = await License.findOneAndUpdate(
        { sessionId: orderId },
        {
            $setOnInsert: {
                playerid: '',
                licenseKey: uuidv4(),
                plan: plan.title,
                expireDate,
                trial: false,
                email,
                country: country || '',
                sessionId: orderId,
                payment_id: paymentId,
                payment_method: paymentMethod,
                transaction_amount: amount,
            },
        },
        { upsert: true, new: true, includeResultMetadata: true }
    );
    const license = result.value;
    audit.licenseLink = license._id;
    if (result.lastErrorObject?.updatedExisting) {
        audit.status = 'ignored';
        audit.auditNotes = `${label}: licença já gerada para este pedido (evento repetido).`;
        await new SaleAudit(audit).save();
        return license;
    }

    audit.status = 'approved';
    audit.auditNotes = `${label}: pagamento aprovado e licença gerada.`;
    await new SaleAudit(audit).save();
    console.log(`${label}: licença gerada`, license.licenseKey, 'para', email);

    try {
        await sgMail.send({
            to: [...new Set([email, 'gldbotsuport@gmail.com'])],
            from: PURCHASE_FROM,
            replyTo: PURCHASE_REPLY_TO,
            subject: 'Your GladiusBot license — purchase confirmed',
            html: buildCardPurchaseEmailHtml({
                customerName: customerName || email.split('@')[0],
                planLabel: plan.title,
                licenseKey: license.licenseKey,
                expirationDate: expireDate,
            }),
            attachments: getPurchaseEmailAttachments(),
        });
    } catch (mailErr) {
        console.error(`${label}: erro ao enviar e-mail da licença:`, mailErr?.response?.body || mailErr);
    }
    return license;
}

/**
 * Chave MSG-... do Messager para um pagamento confirmado (Stripe ou PayPal). O comprador resgata em
 * /ps, que soma plan.messages na conta dele. Mesmo upsert idempotente por orderId do issuePaidLicense.
 */
async function issueMessagerLicense({ audit, orderId, paymentId, paymentMethod, plan, email, amount, country, customerName }) {
    const label = paymentMethod === 'paypal' ? 'PayPal' : 'Stripe';
    const result = await License.findOneAndUpdate(
        { sessionId: orderId },
        {
            $setOnInsert: {
                user: '',
                licenseKey: generateMessagerLicenseKey(),
                valid: 'valid',
                plan: plan.title,
                messages: plan.messages,
                trial: false,
                email,
                country: country || '',
                sessionId: orderId,
                payment_id: paymentId,
                payment_method: paymentMethod,
                transaction_amount: amount,
            },
        },
        { upsert: true, new: true, includeResultMetadata: true }
    );
    const license = result.value;
    audit.licenseLink = license._id;
    if (result.lastErrorObject?.updatedExisting) {
        audit.status = 'ignored';
        audit.auditNotes = `${label}: chave do Messager já gerada para este pedido (evento repetido).`;
        await new SaleAudit(audit).save();
        return license;
    }

    audit.status = 'approved';
    audit.auditNotes = `${label}: pagamento aprovado e chave do Messager gerada.`;
    await new SaleAudit(audit).save();
    console.log(`${label}: chave do Messager gerada`, license.licenseKey, 'para', email);

    try {
        await sgMail.send({
            to: [...new Set([email, 'gldbotsuport@gmail.com'])],
            from: PURCHASE_FROM,
            replyTo: PURCHASE_REPLY_TO,
            subject: 'Your GladiusBot Messager key — purchase confirmed',
            html: buildMessagerPurchaseEmailHtml({
                customerName: customerName || email.split('@')[0],
                planLabel: plan.title,
                licenseKey: license.licenseKey,
                messages: plan.messages,
                lifetime: Boolean(plan.lifetime),
            }),
            attachments: getPurchaseEmailAttachments(),
        });
    } catch (mailErr) {
        console.error(`${label}: erro ao enviar e-mail da chave do Messager:`, mailErr?.response?.body || mailErr);
    }
    return license;
}

/** Marca de origem nos PaymentIntents do formulário próprio; os da Checkout Session não a têm. */
const USD_CHECKOUT_SOURCE = 'gld_usd_checkout';
const MESSAGER_CHECKOUT_SOURCE = 'gld_messager_checkout';

/**
 * Bot e Messager compartilham os endpoints de pagamento; o código do plano decide o produto
 * (15DAYS/30DAYS/60DAYS = bot, MSG_* = Messager).
 */
function resolveCheckoutPlan(planCode) {
    const code = String(planCode || '').toUpperCase();
    if (isMessagerPlanCode(code)) {
        return { code, kind: 'messager', plan: getMessagerPlan(code), source: MESSAGER_CHECKOUT_SOURCE };
    }
    const plan = getStripePlan(code);
    return plan ? { code, kind: 'bot', plan, source: USD_CHECKOUT_SOURCE } : null;
}

function issueLicenseForCheckout(kind, params) {
    return kind === 'messager' ? issueMessagerLicense(params) : issuePaidLicense(params);
}

/** Licença do formulário de cartão (checkout-usd.html ou checkout-messager.html), PaymentIntent de /stripe/payment-intent. */
async function fulfillStripePaymentIntent(paymentIntentId, eventType) {
    const audit = {
        paymentId: paymentIntentId,
        webhookType: eventType,
        status: 'pending',
        auditNotes: 'Stripe: processamento iniciado.',
    };
    const intent = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge'] });
    const source = intent.metadata?.source;
    if (source !== USD_CHECKOUT_SOURCE && source !== MESSAGER_CHECKOUT_SOURCE) return;

    audit.paymentDetails = {
        id: intent.id,
        status: intent.status,
        amount_received: intent.amount_received,
        currency: intent.currency,
        metadata: intent.metadata,
    };
    if (intent.status !== 'succeeded') {
        audit.auditNotes = `Stripe: pagamento ainda não confirmado (${intent.status}).`;
        await new SaleAudit(audit).save();
        return;
    }

    const planCode = String(intent.metadata.plan_code || '').toUpperCase();
    const resolved = resolveCheckoutPlan(planCode);
    const plan = resolved && resolved.source === source ? resolved.plan : null;
    const email = normalizeEmail(intent.metadata.email || intent.receipt_email || '');
    audit.email = email;
    audit.planCode = planCode;
    if (!plan || !email || (intent.metadata.price_id || '') !== (plan.priceId || '')) {
        audit.status = 'error';
        audit.auditNotes = `Stripe: plano, preço ou e-mail inválido (plan=${planCode || 'N/A'}, email=${email || 'N/A'}).`;
        await new SaleAudit(audit).save();
        console.error(audit.auditNotes);
        return;
    }

    const billing = intent.latest_charge?.billing_details || {};
    await issueLicenseForCheckout(resolved.kind, {
        audit,
        orderId: intent.id,
        paymentId: intent.id,
        paymentMethod: 'stripe',
        plan,
        email,
        amount: (intent.amount_received || 0) / 100,
        country: billing.address?.country || '',
        customerName: billing.name || '',
    });
}

/**
 * Estorno total ou contestação: a licença deixa de valer na hora (expireDate = agora),
 * mesmo se já estiver vinculada a um jogador. Avisa o suporte por e-mail.
 */
async function revokeLicenseByPayment({ paymentMethod, paymentIds, reason, eventType, details }) {
    const ids = paymentIds.filter(Boolean);
    const audit = {
        paymentId: ids[0] || 'N/A',
        webhookType: eventType,
        status: 'update',
        paymentDetails: details,
    };
    const license = ids.length
        ? await License.findOne({ payment_method: paymentMethod, payment_id: { $in: ids } })
        : null;
    if (!license) {
        audit.status = 'ignored';
        audit.auditNotes = `${reason}: nenhuma licença encontrada para ${ids.join(', ') || 'N/A'}.`;
        await new SaleAudit(audit).save();
        return;
    }

    audit.licenseLink = license._id;
    audit.email = license.email;
    if (license.revokedAt) {
        audit.status = 'ignored';
        audit.auditNotes = `${reason}: licença já estava revogada.`;
        await new SaleAudit(audit).save();
        return;
    }

    const now = new Date();
    // Atômico: o retorno é o estado anterior, então um resgate (/ps) simultâneo não escapa do desconto.
    const previous = await License.findOneAndUpdate(
        { _id: license._id, revokedAt: { $exists: false } },
        { $set: { expireDate: now, valid: 'revoked', revokedAt: now, revokedReason: reason } },
        { new: false }
    );
    if (!previous) {
        audit.status = 'ignored';
        audit.auditNotes = `${reason}: licença já estava revogada.`;
        await new SaleAudit(audit).save();
        return;
    }

    let messagerNote = '';
    if (isMessagerLicenseKey(previous.licenseKey)) {
        const credits = Number(previous.messages) || 0;
        if (previous.valid !== 'used') {
            messagerNote = 'Chave do Messager ainda não resgatada: não pode mais ser usada.';
        } else if (previous.redeemedBy) {
            const account = await License.findOneAndUpdate(
                { user: previous.redeemedBy },
                [{ $set: { messages: { $max: [0, { $subtract: [{ $ifNull: ['$messages', 0] }, credits] }] } } }],
                { new: true }
            );
            messagerNote = account
                ? `Chave já resgatada pela conta "${previous.redeemedBy}": ${credits} envios descontados (saldo atual ${account.messages}).`
                : `Chave resgatada pela conta "${previous.redeemedBy}", mas a conta não foi encontrada: nada descontado.`;
        } else {
            messagerNote = 'Chave já resgatada, mas sem registro da conta: desconte os envios manualmente.';
        }
    }

    audit.auditNotes = `${reason}: licença ${previous.licenseKey} revogada.${messagerNote ? ` ${messagerNote}` : ''}`;
    await new SaleAudit(audit).save();
    console.log(audit.auditNotes);

    await notifySupport(
        `[GladiusBot] Licença revogada — ${reason}`,
        `<p><b>${reason}</b> (${paymentMethod}).</p>
         <p>Licença: <code>${previous.licenseKey}</code><br>
         Plano: ${previous.plan}<br>
         E-mail do comprador: ${previous.email}<br>
         PlayerID vinculado: ${previous.playerid || '(nenhum)'}<br>
         Pagamento: ${ids.join(', ')}</p>
         <p>A licença foi invalidada automaticamente.</p>
         ${messagerNote ? `<p>${messagerNote}</p>` : ''}`
    );
}

async function notifySupport(subject, html) {
    try {
        await sgMail.send({
            to: 'gldbotsuport@gmail.com',
            from: PURCHASE_FROM,
            subject,
            html,
        });
    } catch (mailErr) {
        console.error('Erro ao enviar aviso ao suporte:', mailErr?.response?.body || mailErr);
    }
}

async function handleStripeRefund(charge, eventType) {
    const paymentIntentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id;
    if (!charge.refunded) {
        await notifySupport(
            '[GladiusBot] Estorno parcial na Stripe',
            `<p>Estorno parcial de US$ ${((charge.amount_refunded || 0) / 100).toFixed(2)} no pagamento ${paymentIntentId}.
             A licença <b>não</b> foi revogada.</p>`
        );
        return;
    }
    await revokeLicenseByPayment({
        paymentMethod: 'stripe',
        paymentIds: [paymentIntentId],
        reason: 'Estorno (Stripe)',
        eventType,
        details: { charge: charge.id, payment_intent: paymentIntentId, amount_refunded: charge.amount_refunded },
    });
}

async function handleStripeDispute(dispute, eventType) {
    let paymentIntentId = typeof dispute.payment_intent === 'string' ? dispute.payment_intent : dispute.payment_intent?.id;
    if (!paymentIntentId && dispute.charge) {
        const charge = await stripe.charges.retrieve(typeof dispute.charge === 'string' ? dispute.charge : dispute.charge.id);
        paymentIntentId = charge.payment_intent;
    }
    await revokeLicenseByPayment({
        paymentMethod: 'stripe',
        paymentIds: [paymentIntentId],
        reason: 'Contestação / chargeback (Stripe)',
        eventType,
        details: { dispute: dispute.id, reason: dispute.reason, amount: dispute.amount, payment_intent: paymentIntentId },
    });
}

async function handleStripeFraudWarning(warning) {
    const paymentIntentId = typeof warning.payment_intent === 'string' ? warning.payment_intent : warning.payment_intent?.id;
    const license = paymentIntentId
        ? await License.findOne({ payment_method: 'stripe', payment_id: paymentIntentId })
        : null;
    await notifySupport(
        '[GladiusBot] Alerta de fraude na Stripe',
        `<p>A Stripe emitiu um alerta antecipado de fraude (${warning.fraud_type || 'tipo não informado'}).</p>
         <p>Pagamento: ${paymentIntentId || warning.charge}<br>
         Licença: ${license ? `<code>${license.licenseKey}</code> (${license.email})` : '(não encontrada)'}</p>
         <p>Recomendado: estornar pelo painel da Stripe antes que vire contestação. O estorno revoga a licença automaticamente.</p>`
    );
}

const stripeFulfillmentLocks = new Map();

/** Serializa o processamento por id, para eventos simultâneos do mesmo pedido não correrem em paralelo. */
async function runExclusive(key, task) {
    const previous = stripeFulfillmentLocks.get(key) || Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    stripeFulfillmentLocks.set(key, current);
    try {
        return await current;
    } finally {
        if (stripeFulfillmentLocks.get(key) === current) stripeFulfillmentLocks.delete(key);
    }
}

app.post('/webhook', express.raw({ type: 'application/json' }), async (request, response) => {
    let event;
    try {
        event = stripe.webhooks.constructEvent(request.body, request.headers['stripe-signature'], endpointSecret);
    } catch (err) {
        console.error('Stripe webhook com assinatura inválida:', err.message);
        return response.status(400).send(`Webhook Error: ${err.message}`);
    }

    const object = event.data.object;
    try {
        switch (event.type) {
            case 'checkout.session.completed':
            case 'checkout.session.async_payment_succeeded':
                await runExclusive(object.id, () => fulfillStripeSession(object.id, event.type));
                break;
            case 'payment_intent.succeeded':
                await runExclusive(object.id, () => fulfillStripePaymentIntent(object.id, event.type));
                break;
            case 'charge.refunded':
                await handleStripeRefund(object, event.type);
                break;
            case 'charge.dispute.created':
                await handleStripeDispute(object, event.type);
                break;
            case 'radar.early_fraud_warning.created':
                await handleStripeFraudWarning(object);
                break;
            default:
                break;
        }
    } catch (err) {
        console.error(`Stripe: falha ao processar ${event.type}:`, err);
        return response.status(500).json({ received: false });
    }

    response.json({ received: true });
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Middleware para verificar o JWT
function authenticateAdminToken(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1]; // Espera o formato: Bearer TOKEN

    if (token == null) {
        return res.status(401).json({ success: false, message: 'Acesso negado. Token não fornecido.' });
    }

    jwt.verify(token, JWT_SECRET, (err, user) => {
        if (err) {
            // Token inválido, expirado ou alterado
            return res.status(403).json({ success: false, message: 'Token inválido ou expirado.' });
        }

        // Verifica se o usuário autenticado tem permissão de administrador
        if (!user.isAdmin) {
            return res.status(403).json({ success: false, message: 'Permissão insuficiente.' });
        }

        req.user = user; // Adiciona os dados do usuário à requisição
        next(); // Continua para a rota protegida
    });
}

app.post('/admin/login', async (req, res) => {
    const { user, password } = req.body;

    if (!user || !password) {
        return res.status(400).json({ success: false, message: 'Usuário e senha são obrigatórios.' });
    }

    try {
        // Busca o usuário E verifica se ele tem a permissão isAdmin
        // NOTE: Mesmo que user: ... retorne algo, se isAdmin for false, ele é filtrado aqui.
        const adminUser = await License.findOne({ user, isAdmin: true });

        if (!adminUser) {
            // Se não encontrou o usuário OU o usuário não é admin
            return res.status(401).json({ success: false, message: 'Credenciais inválidas.' });
        }

        // VERIFICAÇÃO ESSENCIAL: Garante que o campo password existe antes de usar bcrypt
        if (!adminUser.password) {
            console.error(`Admin user ${user} found but has no password hash.`);
            return res.status(401).json({ success: false, message: 'Credenciais inválidas.' });
        }


        // Verifica a senha (o campo password do adminUser é o hash)
        const passwordMatch = await bcrypt.compare(password, adminUser.password);

        if (!passwordMatch) {
            return res.status(401).json({ success: false, message: 'Credenciais inválidas.' });
        }

        // 1. Cria o payload do JWT
        const jwtPayload = {
            id: adminUser._id,
            user: adminUser.user,
            isAdmin: adminUser.isAdmin
        };

        // 2. Cria o JWT com um tempo de expiração
        const token = jwt.sign(jwtPayload, JWT_SECRET, { expiresIn: '1h' });

        return res.status(200).json({
            success: true,
            message: 'Login bem-sucedido!',
            token: token // Retorna o JWT para o frontend
        });

    } catch (error) {
        console.error('Erro no login de administrador:', error);
        return res.status(500).json({ success: false, message: 'Erro interno no servidor.' });
    }
});

app.get('/', async (req, res) => {
    return res.sendFile(path.join(__dirname, 'welcome.html'));
});

app.get('/home-gld', (req, res) => {
    res.redirect(301, '/');
});

app.get('/gld-admin-login', async (req, res) => {
    return res.sendFile(path.join(__dirname, 'admin_login.html'));
});

// Altere sua rota existente /gld-admin para forçar a checagem de login
app.get('/gld-admin', async (req, res) => {
    return res.sendFile(path.join(__dirname, 'admin.html'));
});

app.get('/privacy', async (req, res) => {
    return res.sendFile(path.join(__dirname, 'privacy.html'));
});

app.get('/privacy-policy', (req, res) => {
    res.redirect(301, '/privacy');
});

app.get('/patch-notes', (req, res) => {
    return res.sendFile(path.join(__dirname, 'patch-notes.html'));
});

app.get('/forum', (req, res) => {
    return res.sendFile(path.join(__dirname, 'patch-notes.html'));
});

app.get('/account', (req, res) => {
    return res.sendFile(path.join(__dirname, 'account.html'));
});

registerSiteAuthRoutes(app, {
    License,
    JWT_SECRET,
    sgMail,
    authenticateAdminToken,
    PURCHASE_FROM,
    PURCHASE_REPLY_TO,
    buildPasswordResetEmailHtml,
    buildPasswordResetEmailText,
    buildSiteWelcomeEmailHtml,
    buildSiteWelcomeEmailText,
    getPurchaseEmailAttachments,
    isValidEmail,
    normalizeEmail,
});

registerForumRoutes(app, {
    resolveSiteUser: (req) => resolveSiteUser(req, JWT_SECRET),
    SiteUser,
});

app.get('/licenses', async (req, res) => {
    const licenses = await License.find()
    return res.send(licenses)
})

app.get('/license-info', async (req, res) => {
    const sessionId = req.query.session_id;
    if (!sessionId) {
        return res.status(400).json({ error: 'Session ID required' });
    }
    try {
        const license = await License.findOne({ sessionId: sessionId });
        if (!license) {
            return res.status(404).json({ error: 'License not found' });
        }
        res.json({
            licenseKey: license.licenseKey,
            expirationDate: license.expireDate,
            plan: license.plan,
            messages: license.messages,
            customerName: license.customerName,
            email: license.email,
            country: license.country
        });
    } catch (error) {
        res.status(500).json({ error: 'Server error' });
    }
});

app.get('/license-info-mp', async (req, res) => {
    const payment_id = req.query.payment_id;
    if (!payment_id) {
        return res.status(400).json({ error: 'Session ID required' });
    }
    try {
        const license = await License.findOne({ payment_id: payment_id });
        if (!license) {
            return res.status(404).json({ error: 'License not found' });
        }
        res.json({
            licenseKey: license.licenseKey,
            expirationDate: license.expireDate,
            plan: license.plan,
            customerName: license.customerName,
            email: license.email,
            country: license.country
        });
    } catch (error) {
        res.status(500).json({ error: 'Server error' });
    }
});

app.post('/contact', upload, async (req, res) => {
    const { name, email, message } = req.body;

    // Verifique se há um arquivo anexado
    const attachment = req.file;

    console.log('Dados recebidos:', { name, email, message, attachment });

    const msg = {
        to: 'raphaelmarquesr@gmail.com', // Seu e-mail para receber as mensagens de contato
        from: 'gldbotsuport@gmail.com', // Endereço de origem
        subject: `Nova mensagem de contato de ${name}`,
        text: `Nome: ${name}\nE-mail: ${email}\nMensagem: ${message}`,
        html: `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f9f9f9; color: #333;">
                <h2 style="color: #4CAF50;">Nova Mensagem de Contato</h2>
                <p><strong>Nome:</strong> ${name}</p>
                <p><strong>E-mail:</strong> ${email}</p>
                <p><strong>Mensagem:</strong></p>
                <p style="white-space: pre-line;">${message}</p>
            </div>
        `,
    };

    // Se houver um arquivo, adicione-o como anexo
    if (attachment) {
        msg.attachments = [{
            filename: attachment.originalname,
            content: attachment.buffer.toString('base64'),
            type: attachment.mimetype,
            disposition: 'attachment',
        }];
    }

    try {
        await sgMail.send(msg);
        console.log('E-mail de contato enviado com sucesso');
        res.status(200).json({ success: true, message: 'Mensagem enviada com sucesso!' });
    } catch (error) {
        console.error('Erro ao enviar o e-mail de contato:', error);
        if (error.response) {
            console.error(error.response.body);
        }
        res.status(500).json({ success: false, message: 'Erro ao enviar a mensagem, tente novamente mais tarde.' });
    }
});

// ============================================================================
// Pagamento com criptomoeda (Binance Gift Card) — verificação manual
// ============================================================================

function normalizeUsdtNetwork(network) {
    const n = String(network || 'solana').trim().toLowerCase();
    return n === 'bsc' ? 'bsc' : 'solana';
}

function usdtNetworkLabel(network) {
    return normalizeUsdtNetwork(network) === 'bsc'
        ? 'USDT (Tether · BSC / BEP-20)'
        : 'USDT (Tether · Solana)';
}

function usdtTxExplorerUrl(network, txHash) {
    const tx = String(txHash || '').trim();
    if (normalizeUsdtNetwork(network) === 'bsc') {
        // Só tem página no BscScan se for hash on-chain.
        if (/^0x[a-fA-F0-9]{64}$/i.test(tx)) {
            return `https://bscscan.com/tx/${encodeURIComponent(tx)}`;
        }
        return null;
    }
    return `https://solscan.io/tx/${encodeURIComponent(tx)}`;
}

/**
 * Normaliza o TX / ID colado pelo usuário.
 * - BSC on-chain: 0x + 64 hex (aceita sem 0x ou URL do BscScan)
 * - BSC off-chain (Binance internal): IDs numéricos / "Off-chain Transfer 123…"
 * - Solana: assinatura base58 (ou URL do Solscan)
 */
function normalizeUsdtTxHash(network, txHash) {
    let tx = String(txHash || '').trim();
    if (!tx) return '';

    // "Off-chain Transfer 404140484023" → só o ID
    const offChain = tx.match(/off[-\s]?chain\s*transfer[:\s#-]*([0-9]{6,20})/i);
    if (offChain) return offChain[1];

    tx = tx.replace(/\s+/g, '');

    const bscUrl = tx.match(/(?:bscscan\.com|etherscan\.io)\/tx\/(0x[a-fA-F0-9]{64}|[a-fA-F0-9]{64})/i);
    if (bscUrl) tx = bscUrl[1];

    const solUrl = tx.match(/solscan\.io\/tx\/([1-9A-HJ-NP-Za-km-z]+)/);
    if (solUrl) tx = solUrl[1];

    if (normalizeUsdtNetwork(network) === 'bsc') {
        if (/^[a-fA-F0-9]{64}$/.test(tx)) tx = '0x' + tx;
        if (/^0X[a-fA-F0-9]{64}$/.test(tx)) tx = '0x' + tx.slice(2);
        // IDs internos da Binance às vezes vêm com prefixo # ou TX-
        if (/^(?:#|TX-?|ID-?)([0-9]{6,20})$/i.test(tx)) {
            tx = tx.replace(/^(?:#|TX-?|ID-?)/i, '');
        }
    }
    return tx;
}

function isValidUsdtTxHash(network, txHash) {
    const tx = normalizeUsdtTxHash(network, txHash);
    if (normalizeUsdtNetwork(network) === 'bsc') {
        // Hash on-chain BSC/Ethereum
        if (/^0x[a-fA-F0-9]{64}$/.test(tx)) return true;
        // Transferência interna Binance (off-chain) — ID numérico, sem hash 0x
        if (/^[0-9]{6,20}$/.test(tx)) return true;
        return false;
    }
    // Solana: assinatura base58 (não começa com 0x)
    return /^[1-9A-HJ-NP-Za-km-z]{43,120}$/.test(tx);
}

function isBinanceOffChainTxId(txHash) {
    return /^[0-9]{6,20}$/.test(String(txHash || '').trim());
}

function cryptoOrderPublicPayload(order) {
    const payload = {
        orderId: order.orderId,
        method: order.method || 'giftcard',
        plan: order.plan,
        planLabel: order.planLabel,
        planDays: order.planDays,
        amount: order.amount || null,
        email: order.email,
        status: order.status,
        licenseKey: order.status === 'generated' ? order.licenseKey : null,
        rejectionReason: order.status === 'rejected' ? (order.adminNotes || null) : null,
        hasProof: order.hasProof,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
    };
    if (order.method === 'usdt') {
        payload.network = normalizeUsdtNetwork(order.network);
    }
    return payload;
}

function cryptoOrderStatusPage(order) {
    const page = (order.method === 'usdt') ? 'usdt.html' : 'giftcard.html';
    return `https://gldbotserver.com/${page}?order=${order.orderId}`;
}

// Cria um pedido de licença por gift card (usuário informa código + e-mail).
app.post('/crypto/giftcard/order', (req, res) => {
    uploadCryptoProof(req, res, async function (uploadErr) {
        if (uploadErr) {
            return res.status(400).json({ success: false, message: 'Could not process the attachment. Max size is 8MB.' });
        }

        const plan = String(req.body.plan || '').trim().toUpperCase();
        const email = normalizeEmail(req.body.email || '');
        const giftCardCode = String(req.body.giftCardCode || '').trim();
        const proof = req.file;

        const planInfo = CRYPTO_GIFTCARD_PLANS[plan];
        if (!planInfo) {
            return res.status(400).json({ success: false, message: 'Invalid plan.' });
        }
        if (!isValidEmail(email)) {
            return res.status(400).json({ success: false, message: 'Please provide a valid email.' });
        }
        if (!giftCardCode || giftCardCode.length < 6 || giftCardCode.length > 64) {
            return res.status(400).json({ success: false, message: 'Please provide a valid gift card code.' });
        }

        try {
            let orderId = generateCryptoOrderId();
            // Garante unicidade do orderId
            for (let i = 0; i < 3; i += 1) {
                const clash = await CryptoOrder.findOne({ orderId });
                if (!clash) break;
                orderId = generateCryptoOrderId();
            }

            const order = new CryptoOrder({
                orderId,
                method: 'giftcard',
                plan,
                planDays: planInfo.days,
                planLabel: planInfo.label,
                email,
                giftCardCode,
                hasProof: !!proof,
                status: 'pending',
            });
            await order.save();

            const statusUrl = `https://gldbotserver.com/giftcard.html?order=${orderId}`;
            const msg = {
                to: 'gldbotsuport@gmail.com',
                from: PURCHASE_FROM,
                replyTo: PURCHASE_REPLY_TO,
                subject: `New crypto (gift card) order — ${planInfo.label} — ${orderId}`,
                html: `
                    <div style="font-family: Arial, sans-serif; max-width: 640px; margin: 0 auto; padding: 20px; background:#f7f4ee; color:#2c2113;">
                        <h2 style="color:#8b6914;">New gift card order</h2>
                        <p><strong>Order ID:</strong> ${orderId}</p>
                        <p><strong>Plan:</strong> ${planInfo.label} (${planInfo.days} days) — expected gift: $${planInfo.giftUsd}</p>
                        <p><strong>Customer email:</strong> ${email}</p>
                        <p><strong>Gift card code:</strong></p>
                        <pre style="background:#fff;border:1px solid #d8c9a3;border-radius:6px;padding:12px;font-size:15px;white-space:pre-wrap;word-break:break-all;">${giftCardCode}</pre>
                        <p><strong>Proof attached:</strong> ${proof ? 'Yes' : 'No'}</p>
                        <p style="margin-top:16px;"><a href="${statusUrl}">Open order page</a></p>
                        <hr>
                        <p style="font-size:13px;color:#6b5b3a;">Verify the code on Binance, then send the license from the admin panel (Crypto / Gift Card).</p>
                    </div>
                `,
            };
            if (proof) {
                msg.attachments = [{
                    filename: proof.originalname || 'proof',
                    content: proof.buffer.toString('base64'),
                    type: proof.mimetype,
                    disposition: 'attachment',
                }];
            }

            try {
                await sgMail.send(msg);
            } catch (mailErr) {
                console.error('Erro ao enviar e-mail de pedido gift card:', mailErr?.response?.body || mailErr);
            }

            return res.status(200).json({
                success: true,
                orderId,
                status: 'pending',
                statusUrl,
            });
        } catch (error) {
            console.error('Erro ao criar pedido de gift card:', error);
            return res.status(500).json({ success: false, message: 'Server error. Please try again later.' });
        }
    });
});

// Consulta pública do status de um pedido (o usuário acompanha pelo link).
app.get('/crypto/giftcard/order/:orderId', async (req, res) => {
    const orderId = String(req.params.orderId || '').trim();
    if (!orderId) {
        return res.status(400).json({ success: false, message: 'Order ID required.' });
    }
    try {
        const order = await CryptoOrder.findOne({ orderId });
        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found.' });
        }
        return res.status(200).json({ success: true, order: cryptoOrderPublicPayload(order) });
    } catch (error) {
        console.error('Erro ao consultar pedido de gift card:', error);
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
});

// Cria um pedido de licença por transferência USDT (usuário informa TXID + e-mail + plano).
app.post('/crypto/usdt/order', (req, res) => {
    uploadCryptoProof(req, res, async function (uploadErr) {
        if (uploadErr) {
            return res.status(400).json({ success: false, message: 'Could not process the attachment. Max size is 8MB.' });
        }

        const plan = String(req.body.plan || '').trim().toUpperCase();
        const email = normalizeEmail(req.body.email || '');
        const network = normalizeUsdtNetwork(req.body.network);
        const txHash = normalizeUsdtTxHash(network, req.body.txHash);
        const proof = req.file;

        const planInfo = CRYPTO_USDT_PLANS[plan];
        if (!planInfo) {
            return res.status(400).json({ success: false, message: 'Invalid plan.' });
        }
        if (!isValidEmail(email)) {
            return res.status(400).json({ success: false, message: 'Please provide a valid email.' });
        }
        if (!isValidUsdtTxHash(network, txHash)) {
            const hint = network === 'bsc'
                ? 'Please paste the BSC TxID from your withdrawal details: either the on-chain hash (0x…) or the Binance “Off-chain Transfer” number. You can also paste a BscScan link.'
                : 'Please paste a valid Solana transaction signature (TXID from Solscan or your wallet). Solana IDs look different from BSC (they do not start with 0x).';
            return res.status(400).json({ success: false, message: hint });
        }

        try {
            let orderId = generateCryptoOrderId();
            for (let i = 0; i < 3; i += 1) {
                const clash = await CryptoOrder.findOne({ orderId });
                if (!clash) break;
                orderId = generateCryptoOrderId();
            }

            const order = new CryptoOrder({
                orderId,
                method: 'usdt',
                network,
                plan,
                planDays: planInfo.days,
                planLabel: planInfo.label,
                amount: planInfo.usdt,
                email,
                txHash,
                hasProof: !!proof,
                status: 'pending',
            });
            await order.save();

            const statusUrl = cryptoOrderStatusPage(order);
            const explorerUrl = usdtTxExplorerUrl(network, txHash);
            const networkTitle = network === 'bsc' ? 'BSC (BEP-20)' : 'Solana';
            const explorerName = network === 'bsc' ? 'BscScan' : 'Solscan';
            const offChain = network === 'bsc' && isBinanceOffChainTxId(txHash);
            const txLabel = offChain ? 'Binance Off-chain Transfer ID' : 'Transaction hash (TXID)';
            const explorerLine = explorerUrl
                ? `<p><a href="${explorerUrl}" target="_blank">Check on ${explorerName}</a></p>`
                : (offChain
                    ? `<p style="background:#fff3cd;border:1px solid #e0c36a;border-radius:6px;padding:10px;"><strong>Off-chain / internal Binance transfer</strong> — there is no BscScan page. Check your Binance <em>Deposit / Transaction History</em> for ID <code>${txHash}</code> (network fee was usually 0).</p>`
                    : '');
            const verifyHint = offChain
                ? 'This looks like a Binance internal (off-chain) deposit. Confirm it in your Binance history, then send the license from the admin panel.'
                : `Confirm the transfer arrived in your ${networkTitle} USDT wallet, then send the license from the admin panel (Crypto / Gift Card).`;
            const msg = {
                to: 'gldbotsuport@gmail.com',
                from: PURCHASE_FROM,
                replyTo: PURCHASE_REPLY_TO,
                subject: `New crypto (USDT · ${networkTitle}${offChain ? ' · off-chain' : ''}) order — ${planInfo.label} — ${orderId}`,
                html: `
                    <div style="font-family: Arial, sans-serif; max-width: 640px; margin: 0 auto; padding: 20px; background:#f7f4ee; color:#2c2113;">
                        <h2 style="color:#8b6914;">New USDT (${networkTitle}) order${offChain ? ' — off-chain' : ''}</h2>
                        <p><strong>Order ID:</strong> ${orderId}</p>
                        <p><strong>Network:</strong> ${networkTitle}</p>
                        <p><strong>Plan:</strong> ${planInfo.label} (${planInfo.days} days) — expected: ${planInfo.usdt} USDT</p>
                        <p><strong>Customer email:</strong> ${email}</p>
                        <p><strong>${txLabel}:</strong></p>
                        <pre style="background:#fff;border:1px solid #d8c9a3;border-radius:6px;padding:12px;font-size:14px;white-space:pre-wrap;word-break:break-all;">${txHash}</pre>
                        ${explorerLine}
                        <p><strong>Proof attached:</strong> ${proof ? 'Yes' : 'No'}</p>
                        <p style="margin-top:16px;"><a href="${statusUrl}">Open order page</a></p>
                        <hr>
                        <p style="font-size:13px;color:#6b5b3a;">${verifyHint}</p>
                    </div>
                `,
            };
            if (proof) {
                msg.attachments = [{
                    filename: proof.originalname || 'proof',
                    content: proof.buffer.toString('base64'),
                    type: proof.mimetype,
                    disposition: 'attachment',
                }];
            }

            try {
                await sgMail.send(msg);
            } catch (mailErr) {
                console.error('Erro ao enviar e-mail de pedido USDT:', mailErr?.response?.body || mailErr);
            }

            return res.status(200).json({
                success: true,
                orderId,
                status: 'pending',
                statusUrl,
            });
        } catch (error) {
            console.error('Erro ao criar pedido USDT:', error);
            return res.status(500).json({ success: false, message: 'Server error. Please try again later.' });
        }
    });
});

// Consulta pública genérica do status de um pedido (gift card ou USDT).
app.get('/crypto/order/:orderId', async (req, res) => {
    const orderId = String(req.params.orderId || '').trim();
    if (!orderId) {
        return res.status(400).json({ success: false, message: 'Order ID required.' });
    }
    try {
        const order = await CryptoOrder.findOne({ orderId });
        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found.' });
        }
        return res.status(200).json({ success: true, order: cryptoOrderPublicPayload(order) });
    } catch (error) {
        console.error('Erro ao consultar pedido de cripto:', error);
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
});

// Admin — lista de pedidos de licença por cripto (gift card).
app.get('/admin/crypto-orders', authenticateAdminToken, async (req, res) => {
    try {
        const statusFilter = String(req.query.status || '').trim();
        const query = {};
        if (['pending', 'generated', 'rejected'].includes(statusFilter)) {
            query.status = statusFilter;
        }
        const orders = await CryptoOrder.find(query).sort({ createdAt: -1 }).limit(300).lean();
        const payload = orders.map(o => {
            const method = o.method || 'giftcard';
            const page = method === 'usdt' ? 'usdt.html' : 'giftcard.html';
            return {
                orderId: o.orderId,
                method,
                network: method === 'usdt' ? normalizeUsdtNetwork(o.network) : undefined,
                plan: o.plan,
                planLabel: o.planLabel,
                planDays: o.planDays,
                amount: o.amount,
                email: o.email,
                giftCardCode: o.giftCardCode,
                txHash: o.txHash,
                hasProof: o.hasProof,
                status: o.status,
                licenseKey: o.licenseKey,
                adminNotes: o.adminNotes,
                createdAt: o.createdAt,
                updatedAt: o.updatedAt,
                link: `https://gldbotserver.com/${page}?order=${o.orderId}`,
            };
        });
        return res.status(200).json({ success: true, orders: payload });
    } catch (error) {
        console.error('Erro ao listar pedidos de cripto:', error);
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
});

// Admin — anexa a licença gerada manualmente e confirma o pedido (envia e-mail ao cliente).
app.post('/admin/crypto-orders/:orderId/license', authenticateAdminToken, async (req, res) => {
    const orderId = String(req.params.orderId || '').trim();
    const licenseKey = String(req.body.licenseKey || '').trim();

    if (!licenseKey) {
        return res.status(400).json({ success: false, message: 'License key is required.' });
    }

    try {
        const order = await CryptoOrder.findOne({ orderId });
        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found.' });
        }

        order.licenseKey = licenseKey;
        order.status = 'generated';
        order.updatedAt = new Date();
        await order.save();

        try {
            const msg = {
                to: order.email,
                from: PURCHASE_FROM,
                replyTo: PURCHASE_REPLY_TO,
                subject: 'GladiusBot — Crypto purchase confirmed',
                html: buildCryptoConfirmationEmailHtml({
                    customerName: order.email.split('@')[0],
                    planLabel: order.planLabel,
                    planDays: order.planDays,
                    licenseKey,
                    methodLabel: order.method === 'usdt' ? usdtNetworkLabel(order.network) : 'Binance Gift Card',
                }),
                attachments: getPurchaseEmailAttachments(),
            };
            await sgMail.send(msg);
        } catch (mailErr) {
            console.error('Erro ao enviar confirmação de cripto:', mailErr?.response?.body || mailErr);
        }

        return res.status(200).json({ success: true, order: cryptoOrderPublicPayload(order) });
    } catch (error) {
        console.error('Erro ao anexar licença ao pedido de cripto:', error);
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
});

// Admin — rejeita um pedido (código inválido, etc.).
app.post('/admin/crypto-orders/:orderId/reject', authenticateAdminToken, async (req, res) => {
    const orderId = String(req.params.orderId || '').trim();
    const notes = String(req.body.notes || '').trim().slice(0, 500);

    try {
        const order = await CryptoOrder.findOne({ orderId });
        if (!order) {
            return res.status(404).json({ success: false, message: 'Order not found.' });
        }
        order.status = 'rejected';
        if (notes) order.adminNotes = notes;
        order.updatedAt = new Date();
        await order.save();

        try {
            const msg = {
                to: order.email,
                from: PURCHASE_FROM,
                replyTo: PURCHASE_REPLY_TO,
                subject: 'GladiusBot — Crypto order could not be confirmed',
                html: buildCryptoRejectionEmailHtml({
                    customerName: order.email.split('@')[0],
                    planLabel: order.planLabel,
                    reason: notes,
                    methodLabel: order.method === 'usdt' ? usdtNetworkLabel(order.network) : 'Binance Gift Card',
                    statusUrl: cryptoOrderStatusPage(order),
                }),
                attachments: getPurchaseEmailAttachments(),
            };
            await sgMail.send(msg);
        } catch (mailErr) {
            console.error('Erro ao enviar e-mail de rejeição de cripto:', mailErr?.response?.body || mailErr);
        }

        return res.status(200).json({ success: true, order: cryptoOrderPublicPayload(order) });
    } catch (error) {
        console.error('Erro ao rejeitar pedido de cripto:', error);
        return res.status(500).json({ success: false, message: 'Server error.' });
    }
});

app.post('/announcement', authenticateAdminToken, async (req, res) => {
    const { announcement } = req.body;

    if (announcement !== undefined && typeof announcement !== 'string') {
        return res.status(400).json({ success: false, message: 'Invalid announcement string' });
    }

    await persistAnnouncement(announcement);

    return res.status(200).json({
        success: true,
        message: 'Announcement saved successfully',
        announcement: globalAnnouncement,
    });
});


app.get('/announcement', (req, res) => {
    return res.status(200).json({ success: true, announcement: globalAnnouncement });
});

app.get('/admin/announcement', authenticateAdminToken, (req, res) => {
    return res.status(200).json({
        success: true,
        announcement: globalAnnouncement,
        updatedAt: globalAnnouncementUpdatedAt,
    });
});

app.post('/admin/announcement', authenticateAdminToken, async (req, res) => {
    const { announcement } = req.body;
    if (announcement !== undefined && typeof announcement !== 'string') {
        return res.status(400).json({ success: false, message: 'Texto de anúncio inválido.' });
    }
    await persistAnnouncement(announcement);
    return res.json({
        success: true,
        message: globalAnnouncement
            ? 'Anúncio publicado com sucesso.'
            : 'Anúncio removido. Os usuários verão a mensagem padrão do bot.',
        announcement: globalAnnouncement,
    });
});

app.get('/admin/bot-monitor', authenticateAdminToken, async (req, res) => {
    let android = {};
    try {
        android = await getAndroidDashboard();
    } catch (error) {
        console.error('android telemetry dashboard:', error.message);
        android = { error: true };
    }
    return res.json({ success: true, ...getDashboard(), android });
});

app.get('/admin/blocked-players', authenticateAdminToken, async (req, res) => {
    try {
        const players = await listBlockedPlayers();
        return res.json({ success: true, players, recentAttempts: getBlockedEvents() });
    } catch (error) {
        console.error('Erro ao listar bloqueados:', error);
        return res.status(500).json({ success: false, message: 'Erro ao listar bloqueados.' });
    }
});

app.post('/admin/blocked-players', authenticateAdminToken, async (req, res) => {
    try {
        const { playerId, reason } = req.body || {};
        if (!playerId) {
            return res.status(400).json({ success: false, message: 'playerId é obrigatório.' });
        }
        const doc = await blockPlayer(playerId, reason, req.user?.user || 'admin');
        return res.json({ success: true, player: doc });
    } catch (error) {
        console.error('Erro ao bloquear player:', error);
        return res.status(500).json({ success: false, message: 'Erro ao bloquear player.' });
    }
});

app.delete('/admin/blocked-players/:playerId', authenticateAdminToken, async (req, res) => {
    try {
        const removed = await unblockPlayer(req.params.playerId);
        if (!removed) {
            return res.status(404).json({ success: false, message: 'Player não estava bloqueado.' });
        }
        return res.json({ success: true });
    } catch (error) {
        console.error('Erro ao desbloquear player:', error);
        return res.status(500).json({ success: false, message: 'Erro ao desbloquear player.' });
    }
});

app.get('/admin/abuse-summary', authenticateAdminToken, async (req, res) => {
    try {
        const hours = Math.min(168, Math.max(1, parseInt(req.query.hours, 10) || 24));
        const data = await getAbuseSummary(hours);
        return res.json({ success: true, ...data });
    } catch (error) {
        console.error('Erro no abuse-summary:', error);
        return res.status(500).json({ success: false, message: 'Erro ao carregar resumo de abuso.' });
    }
});

app.get('/admin/customer-emails', authenticateAdminToken, async (req, res) => {
    try {
        const filter = ['all', 'active', 'inactive'].includes(req.query.filter)
            ? req.query.filter
            : 'all';
        const customers = await aggregateCustomerEmails(License, filter);
        const counts = await getCustomerEmailStats(License);
        return res.json({ success: true, filter, counts, customers });
    } catch (error) {
        console.error('Erro ao buscar e-mails de clientes:', error);
        return res.status(500).json({ success: false, message: 'Erro ao buscar e-mails de clientes.' });
    }
});

app.post('/admin/broadcast-email', authenticateAdminToken, async (req, res) => {
    try {
        const { subject, message, mode, filter, recipients } = req.body;
        const trimmedMessage = String(message || '').trim();

        if (!trimmedMessage) {
            return res.status(400).json({ success: false, message: 'A mensagem é obrigatória.' });
        }
        if (trimmedMessage.length > 8000) {
            return res.status(400).json({ success: false, message: 'Mensagem muito longa (máx. 8000 caracteres).' });
        }

        let targetEmails = [];

        if (mode === 'selected' || mode === 'manual') {
            if (!Array.isArray(recipients) || recipients.length === 0) {
                const emptyMsg = mode === 'manual'
                    ? 'Informe ao menos um e-mail válido no campo manual.'
                    : 'Selecione ao menos um destinatário.';
                return res.status(400).json({ success: false, message: emptyMsg });
            }
            targetEmails = recipients.map(normalizeEmail).filter(isValidEmail);
            if (targetEmails.length === 0) {
                return res.status(400).json({ success: false, message: 'Nenhum e-mail válido encontrado na lista informada.' });
            }
        } else {
            const listFilter = ['all', 'active', 'inactive'].includes(filter) ? filter : 'all';
            const customers = await aggregateCustomerEmails(License, listFilter);
            targetEmails = customers.map((c) => c.email);
        }

        if (targetEmails.length === 0) {
            return res.status(400).json({ success: false, message: 'Nenhum destinatário válido encontrado.' });
        }

        const html = buildBroadcastEmailHtml(trimmedMessage);
        const result = await sendBroadcastEmails(
            sgMail,
            targetEmails,
            String(subject || '').trim() || DEFAULT_SUBJECT,
            html
        );

        if (result.sent === 0) {
            return res.status(500).json({
                success: false,
                message: 'Falha ao enviar os e-mails.',
                ...result,
            });
        }

        return res.json({
            success: true,
            message: `Campanha enviada: ${result.sent} de ${result.total} e-mail(s). Cada destinatário recebe individualmente (sem lista visível).`,
            ...result,
        });
    } catch (error) {
        console.error('Erro no broadcast de e-mail:', error);
        return res.status(500).json({ success: false, message: 'Erro interno ao enviar campanha.' });
    }
});

app.get('/admin/broadcast-email/preview', authenticateAdminToken, (req, res) => {
    const message = String(req.query.message || '').trim();
    if (!message) {
        return res.status(400).json({ success: false, message: 'Informe uma mensagem para preview.' });
    }
    return res.json({
        success: true,
        subject: DEFAULT_SUBJECT,
        html: buildBroadcastEmailHtml(message),
    });
});

app.post('/mercadopago/checkout', async (req, res) => {
    const { plan_code, email } = req.body;

    const selectedPlan = getMercadoPagoPlan(plan_code);

    if (!selectedPlan) {
        return res.status(400).send({ error: 'Plano inválido.' });
    }

    try {
        const checkoutId = uuidv4();
        const externalReference = buildMercadoPagoExternalReference(plan_code, checkoutId);

        // Cria a preferência de pagamento
        const preference = {
            external_reference: externalReference,
            statement_descriptor: MP_STATEMENT_DESCRIPTOR,
            items: [
                {
                    id: plan_code,
                    title: selectedPlan.title,
                    description: selectedPlan.description,
                    quantity: 1,
                    currency_id: 'BRL',
                    unit_price: selectedPlan.price,
                },
            ],
            payer: { email },
            payment_methods: {
                default_installments: 1, // Parcelamento padrão ao abrir o checkout
                max_installments: 12    // Máximo de parcelas permitido
            },
            back_urls: {
                success: `https://gldbotserver.com/success.html`,
                failure: `https://gldbotserver.com/checkout.html`,
                pending: `https://gldbotserver.com/checkout.html`,
            },
            auto_return: 'approved',
            metadata: {
                plan_code,
                email,
                checkout_id: checkoutId,
                external_reference: externalReference,
            },
        };
        console.log('preference: ', preference)

        // Cria a preferência usando o SDK
        const response = await preferenceAPI.create({ body: preference });
        console.log('response: ', response)

        // Retorna o link de checkout
        res.send({ checkoutUrl: response.init_point });
    } catch (error) {
        console.error('Erro ao criar preferência:', error);
        res.status(500).send({ error: 'Erro ao criar preferência' });
    }
});

// Webhook do Mercado Pago
app.post('/mercadopago/webhook', async (req, res) => {
    const { type, data } = req.body;
    console.log('req.body: ', req.body);
    const paymentId = req.body.data?.id;

    let auditLogData = {
        paymentId: paymentId || 'unknown',
        webhookType: type,
        webhookData: req.body,
        status: 'pending',
        auditNotes: 'Processamento iniciado.'
    };

    // Adiciona um atraso de 5 segundos antes de consultar o pagamento
    await new Promise((resolve) => setTimeout(resolve, 5000));


    if (type === 'payment') {
        const paymentId = req.body.data.id;

        try {
            // Consulta os detalhes do pagamento
            const payment = await paymentAPI.get({id: paymentId});
            console.log("Detalhes do pagamento: ", payment);
            auditLogData.paymentDetails = payment;

            if (payment?.status === 'approved' || payment.date_approved !== null) {
                auditLogData.status = 'approved';

                if (payment.date_approved) {
                    const approvedDate = new Date(payment.date_approved);
                    const sevenDaysAgo = new Date();
                    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

                    if (approvedDate < sevenDaysAgo) {
                        auditLogData.status = 'ignored';
                        auditLogData.auditNotes = 'Pagamento aprovado há mais de 7 dias. Ignorando notificação (provavelmente Liberação de Dinheiro).';
                        await new SaleAudit(auditLogData).save();
                        console.warn(`Pagamento aprovado em ${approvedDate.toISOString()}, que é mais de 7 dias atrás. Ignorando notificação (provavelmente Liberação de Dinheiro).`);
                        return res.status(200).send();
                    }
                }

                const email = payment.metadata?.email || payment.payer?.email;
                let planCode = payment.metadata?.plan_code
                    || parsePlanCodeFromExternalReference(payment.external_reference);
                const externalReference = payment.external_reference
                    || payment.metadata?.external_reference
                    || null;

                auditLogData.email = email;
                auditLogData.planCode = planCode;
                if (externalReference) {
                    auditLogData.auditNotes = `external_reference: ${externalReference}`;
                }

                if (!email || !planCode) {
                    auditLogData.status = 'error';
                    auditLogData.auditNotes = `Dados insuficientes no pagamento (email ou plano). external_reference=${externalReference || 'N/A'}`;
                    await new SaleAudit(auditLogData).save();
                    console.error('Webhook MP sem email ou planCode:', { email, planCode, externalReference });
                    return res.status(200).send();
                }

                const plans = MP_PLANS;

                const selectedPlan = plans[planCode];

                if (!selectedPlan) {
                    auditLogData.status = 'error';
                    auditLogData.auditNotes = `Plano inválido: ${planCode}. Licença não gerada.`;
                    await new SaleAudit(auditLogData).save();
                    console.error('Plano inválido:', planCode);
                    return res.status(400).send();
                }

                // Verifica se já existe uma licença para o payment_id
                const existingLicense = await License.findOne({ payment_id: paymentId });
                if (existingLicense) {
                    auditLogData.status = 'ignored';
                    auditLogData.licenseLink = existingLicense._id; // Liga à licença encontrada
                    auditLogData.auditNotes = 'Licença já existe para este pagamento. Nenhuma ação realizada (Webhook duplicado).';
                    // Salva o log e retorna
                    await new SaleAudit(auditLogData).save();
                    console.log('Licença já existe para este pagamento. Nenhuma ação será realizada.');
                    return res.status(200).send();
                }

                // Gera a licença
                const licenseKey = uuidv4();
                const planTitle = resolvePlanTitleForDb({
                    planCode,
                    paymentDescription: payment.description,
                });
                const expireDate = new Date();
                const transactionAmount = payment.transaction_amount; // Captura o valor da transação
                expireDate.setDate(expireDate.getDate() + selectedPlan.duration);
                let country;
                const payment_method = payment.payment_method.id;
                if (payment.currency_id === "BRL") {
                    country = "Brasil";
                } else {
                    country = payment.currency_id;
                }

                // Salva a licença no banco
                const newLicense = new License({
                    playerid: "",
                    licenseKey: licenseKey,
                    plan: planTitle,
                    expireDate: expireDate,
                    trial: false,
                    email: email,
                    country: country,
                    payment_method: payment_method,
                    payment_id: paymentId,
                    transaction_amount: transactionAmount,
                });

                await newLicense.save();

                console.log('Pagamento aprovado, licença gerada:', licenseKey);
                auditLogData.licenseLink = newLicense._id;
                auditLogData.auditNotes = externalReference
                    ? `Pagamento aprovado e nova licença gerada. external_reference=${externalReference}`
                    : 'Pagamento aprovado e nova licença gerada com sucesso.';


                // ---- CHAMAR A ROTA /sendMail PARA ENVIAR O E-MAIL ----
                let customerName;
                if (payment.card && payment.card.cardholder && payment.card.cardholder.name) {
                    customerName = payment.card.cardholder.name;
                } else {
                    customerName = email.split('@')[0];
                }

                try {
                    const sendMailResponse = await fetch('https://gldbotserver.com/sendMail', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            customerName: customerName,
                            planCode: planCode,
                            itemDescription: planTitle,
                            licenseKey: licenseKey,
                            expirationDate: expireDate,
                            email: email
                        })
                    });

                    const responseData = await sendMailResponse.json();
                    console.log('Resposta do envio de e-mail:', responseData);
                } catch (error) {
                    console.error('Erro ao chamar a rota /sendMail:', error);
                }
            } else {
                auditLogData.status = 'pending';
                auditLogData.auditNotes = 'Pagamento em status PENDENTE ou com falha. Nenhuma licença gerada.';
                console.warn('Pagamento não aprovado ou pendente.');
            }
        } catch (error) {
            auditLogData.status = 'error';
            auditLogData.auditNotes = `ERRO FATAL: ${error.message}.`;
            console.error('Erro ao consultar detalhes do pagamento:', error);
            try { await new SaleAudit(auditLogData).save(); } catch(e) { console.error("Falha ao salvar log de erro:", e); }
        }
    } else if (type !== 'payment') {
        auditLogData.status = 'ignored';
        auditLogData.auditNotes = `Tipo de webhook ignorado: ${type}.`;
    }
    await new SaleAudit(auditLogData).save();
    res.status(200).send();
});


app.post('/sendMail', async (req, res) => {
    const { customerName, itemDescription, licenseKey, expirationDate, email, planCode } = req.body;
    console.log('Received Parameters:', { customerName, itemDescription, licenseKey, expirationDate, email, planCode });

    if (!email || !licenseKey) {
        return res.status(400).json({ message: 'E-mail e licenseKey são obrigatórios.' });
    }

    const planLabel = resolvePlanLabel({ planCode, itemDescription });

    const msg = {
        to: [email, 'gldbotsuport@gmail.com'],
        from: PURCHASE_FROM,
        replyTo: PURCHASE_REPLY_TO,
        subject: 'Sua licença GladiusBot — compra confirmada',
        html: buildPurchaseEmailHtml({
            customerName,
            planLabel,
            licenseKey,
            expirationDate,
        }),
        attachments: getPurchaseEmailAttachments(),
    };

    try {
        await sgMail.send(msg);
        console.log('E-mail de compra enviado com sucesso');
        res.send({ message: 'E-mail enviado com sucesso!', planLabel });
    } catch (error) {
        console.error('Erro ao enviar e-mail:', error);
        if (error.response) {
            console.error(error.response.body);
        }
        res.status(500).json({ message: 'Erro ao enviar e-mail.' });
    }
});

app.post('/admin/sales-overview', authenticateAdminToken, async (req, res) => {
    try {
        const currentDate = new Date();

        // 1. Total de Licenças (Total de Vendas)
        const totalLicenses = await License.countDocuments({ trial: false });

        // 2. Licenças Ativas (Pagamento Aprovado E Não Expirado)
        const activeLicenses = await License.countDocuments({
            expireDate: { $gt: currentDate },
            trial: false
        });

        // 3. Vendas por Método de Pagamento (Aggregation)
        const salesByMethod = await License.aggregate([
            { $match: { payment_method: { $ne: null }, trial: false } },
            { $group: {
                    _id: "$payment_method",
                    count: { $sum: 1 },
                    totalRevenue: { $sum: "$transaction_amount" } // Soma a receita total por método
                }},
            { $sort: { count: -1 } }
        ]);

        // 4. Receita total de vendas pagas
        const totalRevenueResult = await License.aggregate([
            { $match: { transaction_amount: { $exists: true, $ne: null }, trial: false } },
            { $group: {
                    _id: null,
                    total: { $sum: "$transaction_amount" }
                }}
        ]);

        const totalRevenue = totalRevenueResult.length > 0 ? totalRevenueResult[0].total.toFixed(2) : '0.00';

        const totalPaidSales = await License.countDocuments({ trial: false, payment_method: { $ne: null } });

        return res.json({
            success: true,
            totalLicenses,
            activeLicenses,
            totalPaidSales,
            totalRevenue,
            salesByMethod,
        });

    } catch (error) {
        console.error('Erro ao buscar estatísticas de vendas:', error);
        return res.status(500).json({ success: false, message: 'Erro interno ao buscar dados.' });
    }
});

app.get('/admin/sales', authenticateAdminToken, async (req, res) => {
    try {
        const { days } = req.query; // '1', '7', '14', '30', ou 'all'
        let dateFilter = {};

        if (days && days !== 'all') {
            const date = new Date();
            date.setDate(date.getDate() - parseInt(days, 10));
            dateFilter = { timestamp: { $gte: date } };
        }

        // Busca, ordena e popula o campo licenseLink com os dados completos da licença
        const sales = await SaleAudit.find(dateFilter)
            .sort({ timestamp: -1 })
            .populate('licenseLink') // Popula os dados da licença
            .limit(100);

        res.json(sales);

    } catch (error) {
        console.error('Erro ao buscar logs de auditoria:', error);
        res.status(500).json({ message: 'Erro interno ao buscar logs de auditoria.' });
    }
});

app.post('/admin/licenses/search', authenticateAdminToken, async (req, res) => {
    try {
        const { filter, searchTerm } = req.body;
        const currentDate = new Date();
        let query = {};

        // 1. Construir o filtro de status
        switch (filter) {
            case 'active':
                query.expireDate = { $gt: currentDate };
                // CORREÇÃO: Garante que está vinculada (playerid NÃO é "")
                query.playerid = { $exists: true, $ne: "" };
                break;
            case 'inactive':
                query.expireDate = { $lte: currentDate };
                // CORREÇÃO: Garante que está vinculada (playerid NÃO é "")
                query.playerid = { $exists: true, $ne: "" };
                break;
            case 'unlinked_active':
                query.playerid = "";
                query.$or = [
                    { expireDate: { $gt: currentDate } },
                    {
                        payment_method: 'itch',
                        $or: [
                            { expireDate: null },
                            { expireDate: { $exists: false } },
                        ],
                    },
                    {
                        licenseKey: { $regex: /^ITCH-/i },
                        $or: [
                            { expireDate: null },
                            { expireDate: { $exists: false } },
                        ],
                    },
                ];
                break;
            case 'unlinked_inactive':
                query.playerid = "";
                query.expireDate = { $lte: currentDate, $ne: null, $exists: true };
                break;
            case 'itch_unused':
                query.payment_method = 'itch';
                query.playerid = '';
                query.$or = [
                    { expireDate: null },
                    { expireDate: { $exists: false } },
                ];
                break;
            case 'all':
            default:
                // Nenhum filtro de data ou vínculo
                break;
        }

        // 2. Construir o filtro de busca (se houver)
        if (searchTerm && searchTerm.trim() !== '') {
            query.$or = [
                { licenseKey: searchTerm },
                { playerid: searchTerm }
            ];
        }

        // 3. Executar a busca
        const licenses = await License.find(query)
            .select('licenseKey playerid expireDate email trial plan payment_method')
            .sort({ expireDate: -1 })
            .limit(500);

        res.json({ success: true, licenses });

    } catch (error) {
        console.error('Erro ao buscar licenças:', error);
        res.status(500).json({ success: false, message: 'Erro interno no servidor' });
    }
});

/**
 * Rota para desvincular um playerid de uma licença.
 * Recebe um corpo { licenseKey }
 */
app.get('/admin/itch/licenses/stats', authenticateAdminToken, async (req, res) => {
    try {
        const itchBase = { payment_method: 'itch', trial: false };
        const unusedQuery = {
            ...itchBase,
            playerid: '',
            $or: [
                { expireDate: null },
                { expireDate: { $exists: false } },
            ],
        };

        const unusedTotal = await License.countDocuments(unusedQuery);
        const byPlan = {};
        for (const [code, plan] of Object.entries(ITCH_PLANS)) {
            byPlan[code] = await License.countDocuments({
                ...unusedQuery,
                plan: plan.title,
            });
        }

        const activated = await License.countDocuments({
            ...itchBase,
            playerid: { $ne: '' },
        });

        return res.json({
            success: true,
            unusedTotal,
            activated,
            byPlan,
            plans: ITCH_PLANS,
            itchApiConfigured: Boolean(process.env.ITCH_API_KEY),
        });
    } catch (error) {
        console.error('Erro ao buscar stats itch:', error);
        return res.status(500).json({ success: false, message: 'Erro interno ao buscar estatísticas itch.' });
    }
});

app.post('/admin/itch/licenses/generate', authenticateAdminToken, async (req, res) => {
    try {
        const { planCode, quantity } = req.body;
        const qty = Math.min(Math.max(parseInt(quantity, 10) || 0, 1), 500);

        const isMessagerPlan = Boolean(MESSAGER_ITCH_PLANS[planCode]);
        const isBotPlan = Boolean(ITCH_PLANS[planCode]);

        if (!isMessagerPlan && !isBotPlan) {
            return res.status(400).json({
                success: false,
                message: 'Plano inválido. Use 15DAYS/30DAYS/60DAYS ou MSG_1000/MSG_3000/MSG_LIFE.',
            });
        }

        const docs = [];
        const keys = new Set();
        let attempts = 0;

        while (docs.length < qty && attempts < qty * 8) {
            attempts += 1;
            const doc = isMessagerPlan
                ? buildMessagerItchLicenseDocument(planCode)
                : buildItchLicenseDocument(planCode);
            if (keys.has(doc.licenseKey)) continue;

            const exists = await License.findOne({ licenseKey: doc.licenseKey }).select('_id');
            if (exists) continue;

            keys.add(doc.licenseKey);
            docs.push(doc);
        }

        if (docs.length < qty) {
            return res.status(500).json({
                success: false,
                message: 'Não foi possível gerar chaves únicas. Tente novamente.',
            });
        }

        await License.insertMany(docs);

        const planMeta = isMessagerPlan
            ? MESSAGER_ITCH_PLANS[planCode]
            : ITCH_PLANS[planCode];

        return res.json({
            success: true,
            message: `${docs.length} licença(s) itch gerada(s). Faça upload do CSV no itch.io → Distribute → External keys.`,
            count: docs.length,
            planCode,
            plan: planMeta.title,
            kind: isMessagerPlan ? 'messager' : 'bot',
            licenses: docs.map((doc) => ({
                licenseKey: doc.licenseKey,
                plan: doc.plan,
                messages: doc.messages,
            })),
            csv: licensesToItchCsv(docs),
        });
    } catch (error) {
        console.error('Erro ao gerar licenças itch:', error);
        return res.status(500).json({ success: false, message: 'Erro interno ao gerar licenças itch.' });
    }
});

app.get('/admin/itch/games', authenticateAdminToken, async (req, res) => {
    try {
        const games = await fetchProfileGames();
        return res.json({
            success: true,
            games: games.map((game) => ({
                id: game.id,
                title: game.title,
                url: game.url,
                purchases_count: game.purchases_count,
            })),
            configuredGameIds: {
                '15DAYS': process.env.ITCH_GAME_ID_15D || null,
                '30DAYS': process.env.ITCH_GAME_ID_30D || null,
                '60DAYS': process.env.ITCH_GAME_ID_60D || null,
            },
        });
    } catch (error) {
        console.error('Erro ao listar jogos itch:', error);
        return res.status(500).json({
            success: false,
            message: error.message || 'Erro ao consultar API do itch.io.',
        });
    }
});

app.post('/admin/itch/enrich', authenticateAdminToken, async (req, res) => {
    try {
        const { licenseKey, downloadKey, planCode } = req.body;

        if (!licenseKey || !downloadKey) {
            return res.status(400).json({
                success: false,
                message: 'licenseKey e downloadKey são obrigatórios.',
            });
        }

        const license = await License.findOne({ licenseKey });
        if (!license || !isItchLicenseRecord(license)) {
            return res.status(404).json({
                success: false,
                message: 'Licença itch não encontrada.',
            });
        }

        const enrichment = await enrichLicenseFromDownloadKey({
            planCode,
            planTitle: license.plan,
            downloadKey,
        });

        if (enrichment.email) {
            license.email = enrichment.email;
        }
        license.country = license.country || 'itch.io';
        await license.save();

        return res.json({
            success: true,
            message: enrichment.email
                ? 'E-mail do comprador vinculado via itch.io.'
                : 'Download key válida, mas nenhum e-mail de compra foi encontrado.',
            licenseKey: license.licenseKey,
            email: license.email || null,
            itchUsername: enrichment.itchUsername,
            itchUserId: enrichment.itchUserId,
        });
    } catch (error) {
        console.error('Erro ao enriquecer licença itch:', error);
        return res.status(500).json({
            success: false,
            message: error.message || 'Erro ao consultar itch.io.',
        });
    }
});

app.post('/admin/licenses/unlink', authenticateAdminToken, async (req, res) => {
    try {
        const { licenseKey } = req.body;

        if (!licenseKey) {
            return res.status(400).json({ success: false, message: 'licenseKey é obrigatória.' });
        }

        const license = await License.findOne({ licenseKey: licenseKey });

        if (!license) {
            return res.status(404).json({ success: false, message: 'Licença não encontrada.' });
        }

        if (!license.playerid || license.playerid === "") {
            return res.status(400).json({ success: false, message: 'Esta licença já está sem vínculo.' });
        }

        const oldPlayerId = license.playerid;
        license.playerid = ""; // Remove o vínculo

        await license.save();

        res.json({
            success: true,
            message: `Vínculo com o PlayerID ${oldPlayerId} removido com sucesso!`
        });

    } catch (error) {
        console.error('Erro ao desvincular licença:', error);
        res.status(500).json({ success: false, message: 'Erro interno no servidor' });
    }
});

app.post('/country', (req, res) => {
    const { country } = req.body;

    if (country === 'br') {
        res.json({ redirectTo: 'checkout' });
    } else {
        res.json({ redirectTo: 'stripe', url: '/checkout-usd.html' });
    }
});

app.post('/stripe/checkout', async (req, res) => {
    const planCode = String(req.body.plan_code || '').toUpperCase();
    const plan = getStripePlan(planCode);
    if (!plan) {
        return res.status(400).json({ error: 'Invalid plan.' });
    }
    const email = normalizeEmail(req.body.email || '');
    if (!email || !isValidEmail(email)) {
        return res.status(400).json({ error: 'Invalid email.' });
    }

    try {
        const session = await stripe.checkout.sessions.create({
            mode: 'payment',
            line_items: [{ price: plan.priceId, quantity: 1 }],
            customer_email: email,
            metadata: { plan_code: planCode },
            payment_intent_data: { metadata: { plan_code: planCode } },
            locale: 'auto',
            success_url: `${PUBLIC_BASE_URL}/success.html?session_id={CHECKOUT_SESSION_ID}&lang=en`,
            cancel_url: `${PUBLIC_BASE_URL}/checkout-usd.html`,
        });
        return res.json({ checkoutUrl: session.url });
    } catch (err) {
        console.error('Stripe: erro ao criar checkout:', err);
        return res.status(500).json({ error: 'Could not start checkout. Please try again.' });
    }
});

const stripePriceCache = new Map();

/** Valor cobrado vem do Price da Stripe (não do navegador); cache de 10 min. Sem Price (Messager em teste), usa amountUsd. */
async function getStripePriceAmount(plan) {
    if (!plan.priceId) return { amount: Math.round(plan.amountUsd * 100), currency: 'usd' };
    const cached = stripePriceCache.get(plan.priceId);
    if (cached && cached.expiresAt > Date.now()) return cached;
    const price = await stripe.prices.retrieve(plan.priceId);
    const entry = { amount: price.unit_amount, currency: price.currency, expiresAt: Date.now() + 10 * 60 * 1000 };
    stripePriceCache.set(plan.priceId, entry);
    return entry;
}

/** ?product=messager devolve os pacotes do Messager (checkout-messager.html); sem parâmetro, os planos do bot. */
app.get('/payments/config', async (req, res) => {
    const paypalCfg = paypal.getPaypalConfig();
    const isMessager = req.query.product === 'messager';
    const plans = [];
    for (const code of Object.keys(isMessager ? MESSAGER_PLANS : STRIPE_PLANS)) {
        const plan = isMessager ? getMessagerPlan(code) : getStripePlan(code);
        let amount = Math.round(plan.amountUsd * 100);
        try {
            amount = (await getStripePriceAmount(plan)).amount;
        } catch (err) {
            console.error('Stripe: erro ao ler preço', plan.priceId, err.message);
        }
        plans.push(isMessager
            ? { code, title: plan.title, messages: plan.messages, lifetime: Boolean(plan.lifetime), amount }
            : { code, title: plan.title, duration: plan.duration, amount, paypalAmount: plan.amountUsd });
    }
    res.json({
        stripePublishableKey: STRIPE_TEST_MODE ? process.env.STRIPE_TEST_PUBLISHABLE_KEY : process.env.STRIPE_PUBLISHABLE_KEY,
        paypal: {
            enabled: paypalCfg.enabled,
            clientId: paypalCfg.enabled ? paypalCfg.clientId : null,
            sdkBase: paypalCfg.sdkBase,
            sandbox: paypalCfg.sandbox,
            currency: paypalCfg.currency || 'BRL',
        },
        plans,
    });
});

app.post('/stripe/payment-intent', async (req, res) => {
    const resolved = resolveCheckoutPlan(req.body.plan_code);
    if (!resolved) {
        return res.status(400).json({ error: 'Invalid plan.' });
    }
    const { code: planCode, plan, source } = resolved;
    const email = normalizeEmail(req.body.email || '');
    if (!email || !isValidEmail(email)) {
        return res.status(400).json({ error: 'Invalid email.' });
    }

    try {
        const price = await getStripePriceAmount(plan);
        const intent = await stripe.paymentIntents.create({
            amount: price.amount,
            currency: price.currency,
            payment_method_types: ['card'],
            receipt_email: email,
            description: plan.title,
            metadata: { source, plan_code: planCode, email, price_id: plan.priceId || '' },
        });
        return res.json({ clientSecret: intent.client_secret, paymentIntentId: intent.id });
    } catch (err) {
        console.error('Stripe: erro ao criar PaymentIntent:', err);
        return res.status(500).json({ error: 'Could not start the payment. Please try again.' });
    }
});

/**
 * Chamado pela página logo após o pagamento: confere direto na Stripe e gera a licença sem esperar o webhook
 * (que continua como reserva). Idempotente; só gera licença para PaymentIntent pago e criado pelo checkout.
 */
app.post('/stripe/payment-intent/:id/complete', async (req, res) => {
    const id = String(req.params.id || '');
    if (!/^pi_[A-Za-z0-9]+$/.test(id)) {
        return res.status(400).json({ error: 'Invalid payment.' });
    }
    try {
        await runExclusive(id, () => fulfillStripePaymentIntent(id, 'client.complete'));
        const license = await License.findOne({ sessionId: id }).select('_id');
        return res.json({ status: license ? 'COMPLETED' : 'PENDING' });
    } catch (err) {
        console.error('Stripe: erro ao concluir pagamento', id, err.message);
        return res.status(500).json({ error: 'Could not confirm the payment yet.' });
    }
});

/** Pedido PayPal capturado: valida plano/e-mail e o BRL gravado no custom_id (idempotente pelo id do pedido). */
async function fulfillPaypalOrder(order, eventType) {
    const unit = order.purchase_units?.[0] || {};
    const capture = unit.payments?.captures?.[0];
    const parsed = paypal.parseCustomId(unit.custom_id || capture?.custom_id);
    const resolved = resolveCheckoutPlan(parsed.planCode);
    const plan = resolved?.plan;
    const email = normalizeEmail(parsed.email || order.payer?.email_address || '');
    const audit = {
        paymentId: order.id,
        webhookType: eventType,
        status: 'pending',
        email,
        planCode: parsed.planCode,
        paymentDetails: {
            id: order.id,
            status: order.status,
            capture_id: capture?.id,
            capture_status: capture?.status,
            amount: capture?.amount,
            expected_brl: parsed.amountBrl,
            expected_usd: parsed.amountUsd,
        },
    };

    if (order.status !== 'COMPLETED' || capture?.status !== 'COMPLETED') {
        audit.auditNotes = `PayPal: pagamento ainda não confirmado (${order.status}/${capture?.status || 'sem captura'}).`;
        await new SaleAudit(audit).save();
        return null;
    }
    const paidValue = capture.amount?.value;
    const currencyOk = capture.amount?.currency_code === 'BRL';
    const amountOk = !!parsed.amountBrl && paidValue === parsed.amountBrl;
    const usdOk = !parsed.amountUsd || parsed.amountUsd === plan?.amountUsd?.toFixed(2);
    if (!plan || !email || !currencyOk || !amountOk || !usdOk) {
        audit.status = 'error';
        audit.auditNotes = `PayPal: plano, valor ou e-mail inválido (plan=${parsed.planCode || 'N/A'}, pago=${paidValue} ${capture.amount?.currency_code || ''}, esperado=${parsed.amountBrl || 'N/A'} BRL, email=${email || 'N/A'}).`;
        await new SaleAudit(audit).save();
        console.error(audit.auditNotes);
        return null;
    }

    const payerName = [order.payer?.name?.given_name, order.payer?.name?.surname].filter(Boolean).join(' ');
    return issueLicenseForCheckout(resolved.kind, {
        audit,
        orderId: order.id,
        paymentId: capture.id,
        paymentMethod: 'paypal',
        plan,
        email,
        amount: Number(paidValue),
        country: order.payer?.address?.country_code || '',
        customerName: payerName,
    });
}

app.post('/paypal/orders', async (req, res) => {
    if (!paypal.getPaypalConfig().enabled) {
        return res.status(404).json({ error: 'PayPal is not available.' });
    }
    const resolved = resolveCheckoutPlan(req.body.plan_code);
    if (!resolved) {
        return res.status(400).json({ error: 'Invalid plan.' });
    }
    const { code: planCode, plan } = resolved;
    const email = normalizeEmail(req.body.email || '');
    if (!email || !isValidEmail(email)) {
        return res.status(400).json({ error: 'Invalid email.' });
    }
    try {
        const { order, fx } = await paypal.createOrder({ planCode, plan, email });
        console.log(`PayPal: pedido ${order.id} ${planCode} USD ${fx.amountUsd} → BRL ${fx.amountBrl} (${fx.source}, rate=${fx.rate})`);
        return res.json({ id: order.id });
    } catch (err) {
        const issue = err.details?.details?.[0]?.issue;
        console.error('PayPal: erro ao criar pedido:', err.message, err.details || '');
        if (issue === 'UNSUPPORTED_PAYEE_CURRENCY' || issue === 'PAYEE_ACCOUNT_RESTRICTED') {
            return res.status(502).json({
                error: 'PayPal rejected this merchant account currency settings.',
                issue,
            });
        }
        if (/cotação|BCB|AwesomeAPI|FX/i.test(err.message)) {
            return res.status(503).json({ error: 'Could not fetch the exchange rate. Please try again.' });
        }
        return res.status(500).json({ error: 'Could not start PayPal. Please try again.' });
    }
});

app.post('/paypal/orders/:orderId/capture', async (req, res) => {
    if (!paypal.getPaypalConfig().enabled) {
        return res.status(404).json({ error: 'PayPal is not available.' });
    }
    const orderId = String(req.params.orderId || '');
    try {
        try {
            await paypal.captureOrder(orderId);
        } catch (err) {
            const issue = err.details?.details?.[0]?.issue;
            if (issue !== 'ORDER_ALREADY_CAPTURED') throw err;
        }
        const order = await paypal.getOrder(orderId);
        const license = await runExclusive(orderId, () => fulfillPaypalOrder(order, 'paypal.capture'));
        if (license) {
            return res.json({ status: 'COMPLETED', orderId });
        }
        if (order.status === 'COMPLETED') {
            return res.json({ status: 'PENDING', orderId });
        }
        return res.status(402).json({ error: 'Payment was not completed.', status: order.status });
    } catch (err) {
        const issue = err.details?.details?.[0]?.issue;
        console.error('PayPal: erro ao capturar pedido:', orderId, err.message);
        if (issue === 'INSTRUMENT_DECLINED') {
            return res.status(402).json({ error: 'PayPal declined this payment method. Please try another one.', issue });
        }
        return res.status(500).json({ error: 'Could not complete the PayPal payment. Please try again.' });
    }
});

/** Captura a partir de um link "up" (refund → capture) dos recursos do PayPal. */
function paypalCaptureIdFromLinks(links) {
    const up = (links || []).find((l) => l.rel === 'up' && /\/captures\//.test(l.href));
    return up ? up.href.split('/captures/')[1].split(/[/?]/)[0] : null;
}

app.post('/paypal/webhook', async (req, res) => {
    const event = req.body || {};
    try {
        const verified = await paypal.verifyWebhookSignature(req.headers, event);
        if (!verified) {
            console.error('PayPal webhook com assinatura inválida.');
            return res.status(400).send('Invalid signature');
        }
    } catch (err) {
        console.error('PayPal webhook: erro na verificação:', err.message);
        return res.status(400).send('Verification failed');
    }

    const resource = event.resource || {};
    try {
        switch (event.event_type) {
            case 'PAYMENT.CAPTURE.COMPLETED': {
                const orderId = resource.supplementary_data?.related_ids?.order_id;
                if (orderId) {
                    const order = await paypal.getOrder(orderId);
                    await runExclusive(orderId, () => fulfillPaypalOrder(order, event.event_type));
                }
                break;
            }
            case 'PAYMENT.CAPTURE.REFUNDED': {
                const captureId = paypalCaptureIdFromLinks(resource.links);
                const capture = captureId ? await paypal.getCapture(captureId) : null;
                if (capture?.status === 'REFUNDED') {
                    await revokeLicenseByPayment({
                        paymentMethod: 'paypal',
                        paymentIds: [captureId],
                        reason: 'Estorno (PayPal)',
                        eventType: event.event_type,
                        details: { refund: resource.id, capture: captureId },
                    });
                } else {
                    await notifySupport(
                        '[GladiusBot] Estorno parcial no PayPal',
                        `<p>Estorno parcial (${resource.amount?.value || '?'} ${resource.amount?.currency_code || ''}) na captura ${captureId}.
                         A licença <b>não</b> foi revogada.</p>`
                    );
                }
                break;
            }
            case 'PAYMENT.CAPTURE.REVERSED':
                await revokeLicenseByPayment({
                    paymentMethod: 'paypal',
                    paymentIds: [resource.id],
                    reason: 'Pagamento revertido (PayPal)',
                    eventType: event.event_type,
                    details: { capture: resource.id },
                });
                break;
            case 'CUSTOMER.DISPUTE.CREATED':
                await revokeLicenseByPayment({
                    paymentMethod: 'paypal',
                    paymentIds: (resource.disputed_transactions || []).map((t) => t.seller_transaction_id),
                    reason: 'Contestação (PayPal)',
                    eventType: event.event_type,
                    details: { dispute: resource.dispute_id, reason: resource.reason },
                });
                break;
            default:
                break;
        }
    } catch (err) {
        console.error(`PayPal: falha ao processar ${event.event_type}:`, err);
        return res.status(500).json({ received: false });
    }
    res.json({ received: true });
});

app.post('/teste', async (req, res) => {
    console.log('Dados recebidos do Gumroad:', req.body);
    const data = req.body;
    console.log('JSON recebido:', data);

    res.status(200).send('Webhook received');
});

app.get('/emails', authenticateAdminToken, async (req, res) => {
    try {
        const customers = await aggregateCustomerEmails(License, 'all');
        const emails = customers.map((c) => c.email);
        if (!emails.length) {
            return res.status(404).json({ success: false, message: 'Nenhum email encontrado.' });
        }
        return res.json({ success: true, emails });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Erro ao buscar emails', error: error.message });
    }
});

app.post('/activeplayers', async (req, res) => {
    const { password } = req.body;


    if (password !== 'adminacessall') {
        return res.status(403).json({ success: false, message: 'Acesso negado!' });
    }
    try {
        const currentDate = new Date();

        const activePlayers = await License.find({
            expireDate: { $gt: currentDate }
        }, 'playerid email country');

        if (!activePlayers || activePlayers.length === 0) {
            return res.status(404).json({ success: false, message: 'Nenhum player ativo encontrado.' });
        }

        res.json({ success: true, activePlayers });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Erro ao buscar players ativos', error: error.message });
    }
});

app.post('/gumroad', async (req, res) => {
    console.log("Dados recebidos:", req.body);

    const { license_key, sale_timestamp, variants, email, ip_country } = req.body;

    try {
        switch (variants.Version) {
            case 'Send 10 times':
            case 'Send 20 times':
            case 'Send 30 times':
            case 'Vitalicy': {
                let additionalMessages = 0;

                switch (variants.Version) {
                    case 'Send 10 times':
                        additionalMessages = 10;
                        break;
                    case 'Send 20 times':
                        additionalMessages = 20;
                        break;
                    case 'Send 30 times':
                        additionalMessages = 30;
                        break;
                    case 'Vitalicy':
                        additionalMessages = 99999999;
                        break;
                }

                const newLicense = new License({
                    user: "",
                    licenseKey: license_key,
                    valid: "valid",
                    country: ip_country,
                    plan: variants.Version,
                    messages: additionalMessages,
                });

                await newLicense.save();
                console.log('Licença salva com sucesso:', newLicense);
                return res.status(200).json({ success: true, message: 'Webhook received and processed' });
            }

            case '90 days':
            case '60 days':
            case '30 days':
            case '15 days': {
                const createdAtDate = new Date(sale_timestamp);
                let expireDate;

                switch (variants.Version) {
                    case '90 days':
                        expireDate = new Date(createdAtDate.setMonth(createdAtDate.getMonth() + 3));
                        break;
                    case '60 days':
                        expireDate = new Date(createdAtDate.setMonth(createdAtDate.getMonth() + 2));
                        break;
                    case '30 days':
                        expireDate = new Date(createdAtDate.setMonth(createdAtDate.getMonth() + 1));
                        break;
                    case '15 days':
                        expireDate = new Date(createdAtDate.setDate(createdAtDate.getDate() + 15));
                        break;
                }

                const newLicense = new License({
                    playerid: "",
                    licenseKey: license_key,
                    expireDate: expireDate,
                    trial: false,
                    email: email,
                    country: ip_country,
                });

                await newLicense.save();
                console.log('Licença salva com sucesso:', newLicense);
                return res.status(200).json({ success: true, message: 'Webhook received and processed' });
            }

            default:
                console.log("Erro: Variant desconhecido");
                return res.status(400).json({ success: false, message: 'Variant desconhecido' });
        }
    } catch (error) {
        console.error('Erro ao salvar a licença:', error);
        return res.status(500).json({ success: false, message: 'Erro ao processar o webhook' });
    }
});

app.post('/manage-license', async (req, res) => {
    const { action, n, licenseKey } = req.body;

    try {
        if (action === 'create') {
            // Criação de uma nova licença
            const newLicenseKey = uuidv4();
            const currentDate = new Date();
            currentDate.setMonth(currentDate.getMonth() + parseInt(n));

            const newLicense = new License({
                playerid: "",
                licenseKey: newLicenseKey,
                expireDate: currentDate,
                trial: false,
                email: "",
                country: "",
            });

            await newLicense.save();

            return res.json({
                success: true,
                message: 'Licença criada com sucesso',
                licenseKey: newLicenseKey,
                expireDate: currentDate,
            });

        } else if (action === 'updateKey') {
            // Atualização da licença existente
            let licenseData = await License.findOne({ licenseKey });

            if (licenseData) {
                // Calcula a nova data de expiração
                const updatedExpireDate = new Date(licenseData.expireDate);
                updatedExpireDate.setMonth(updatedExpireDate.getMonth() + parseInt(n));

                // Atualiza o campo expireDate no documento Mongoose
                licenseData.expireDate = updatedExpireDate;

                // Salva as alterações no banco de dados
                await licenseData.save();

                return res.json({
                    success: true,
                    message: 'Licença atualizada com sucesso',
                    licenseKey: licenseKey,
                    expireDate: licenseData.expireDate.toISOString(), // Certifica-se de retornar a data em formato ISO
                });
            } else {
                // Criar nova licença se a chave não for encontrada
                const newLicenseKey = uuidv4();
                const currentDate = new Date();
                currentDate.setMonth(currentDate.getMonth() + parseInt(n));

                const newLicense = new License({
                    playerid: "",
                    licenseKey: newLicenseKey,
                    expireDate: currentDate,
                    trial: false,
                    email: "",
                    country: "",
                });

                await newLicense.save();

                return res.json({
                    success: true,
                    message: 'Key não encontrada, uma nova foi gerada',
                    licenseKey: newLicenseKey,
                    expireDate: currentDate,
                });
            }
        } else {
            return res.status(400).json({ success: false, message: 'Ação inválida' });
        }
    } catch (error) {
        console.error('Erro ao gerenciar a licença:', error);
        return res.status(500).json({ success: false, message: 'Erro no servidor' });
    }
});

app.post('/login', async (req, res) => {
    const { user, password, pid } = req.body;

    if (!user || !password) {
        return res.status(400).json({ success: false, message: 'User and password are required' });
    }

    try {
        const existingUser = await License.findOne({ user });
        if (!existingUser) {
            return res.status(400).json({ success: false, message: 'User does not exist' });
        }

        const passwordMatch = await bcrypt.compare(password, existingUser.password);
        if (!passwordMatch) {
            return res.status(400).json({ success: false, message: 'Invalid password' });
        }

        const meta = await buildMessagerClientMeta(req);
        const playerId = normalizePlayerId(pid);
        let trial = { granted: false, reason: 'skipped', credits: 0 };

        if (playerId && !existingUser.msgTrialClaimed) {
            trial = await tryClaimMessagerTrial(existingUser, playerId, meta);
        } else if (playerId) {
            existingUser.msgLastPlayerId = playerId;
            await existingUser.save();
        }

        const session = issueMessagerSession(JWT_SECRET, user);
        const fresh = await License.findOne({ user }).select('messages msgTrialClaimed msgTrialDenied').lean();

        return res.status(200).json({
            success: true,
            q: maskMessageCount(fresh?.messages ?? existingUser.messages),
            s: session,
            trialGranted: !!trial.granted,
            trialCredits: trial.granted ? trial.credits : 0,
            trialReason: trial.reason,
            message: trial.granted
                ? `Login successful. +${trial.credits} free trial sends applied.`
                : 'Login successful',
        });
    } catch (error) {
        console.error('Error in /login:', error);
        return res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

app.post('/register', async (req, res) => {
    const { user, password, email } = req.body;

    if (!user || !password || !email) {
        return res.status(400).json({ success: false, message: 'User and password are required' });
    }

    try {
        const existingUser = await License.findOne({ user });

        if (existingUser) {
            return res.status(200).json({ success: false, message: 'User already exists' });
        }
        const emailInUse = await License.findOne({ email, user: { $ne: null } });
        if (emailInUse) {
            return res.status(200).json({ success: false, message: 'Email already registered' });
        }

        const hashedPassword = await bcrypt.hash(password, 10);

        // Créditos trial só após login in-game com playerId (anti multi-conta)
        const newUser = new License({
            user: user,
            password: hashedPassword,
            messages: 0,
            email: email,
            msgTrialClaimed: false,
            msgTrialDenied: false,
        });

        await newUser.save();

        const attachments = getPurchaseEmailAttachments();
        try {
            await sgMail.send({
                to: email,
                from: PURCHASE_FROM,
                replyTo: PURCHASE_REPLY_TO,
                subject: 'GladiusBot Messager — Account created',
                text: buildMessagerWelcomeEmailText({
                    userName: user,
                    trialCredits: MESSAGER_TRIAL_CREDITS,
                }),
                html: buildMessagerWelcomeEmailHtml({
                    userName: user,
                    trialCredits: MESSAGER_TRIAL_CREDITS,
                }),
                attachments,
            });
        } catch (mailErr) {
            console.error('Erro ao enviar e-mail de boas-vindas Messager:', mailErr?.response?.body || mailErr);
        }

        try {
            await sgMail.send({
                to: 'gldbotsuport@gmail.com',
                from: PURCHASE_FROM,
                replyTo: PURCHASE_REPLY_TO,
                subject: `New Messager registration — ${user}`,
                html: buildMessagerRegisterAdminEmailHtml({ userName: user, email }),
                attachments,
            });
        } catch (mailErr) {
            console.error('Erro ao notificar admin do registro Messager:', mailErr?.response?.body || mailErr);
        }

        return res.status(201).json({
            success: true,
            message: `User registered successfully. Check your email. Login in-game to receive ${MESSAGER_TRIAL_CREDITS} free trial sends (once per game character).`,
            trialCredits: MESSAGER_TRIAL_CREDITS,
        });
    } catch (error) {
        console.error('Error in /register:', error);
        return res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

app.post('/request-password-reset', async (req, res) => {
    const { user } = req.body;

    if (!user) {
        return res.status(400).json({ success: false, message: 'User is required' });
    }

    try {
        const existingUser = await License.findOne({ user });
        const okPayload = {
            success: true,
            message: 'If this username exists, a password reset link was sent to the registered email.',
        };

        if (!existingUser || !existingUser.email) {
            return res.status(200).json(okPayload);
        }

        const RESET_TTL_MS = 60 * 60 * 1000;
        const resetToken = crypto.randomBytes(32).toString('hex');
        existingUser.resetToken = resetToken;
        existingUser.resetTokenExpiration = Date.now() + RESET_TTL_MS;
        await existingUser.save();

        const resetLink = `https://gldbotserver.com/reset_password.html?token=${resetToken}`;
        const expiresInMinutes = Math.round(RESET_TTL_MS / 60000);

        const msg = {
            to: existingUser.email,
            from: PURCHASE_FROM,
            replyTo: PURCHASE_REPLY_TO,
            subject: 'GladiusBot — Password reset',
            text: buildPasswordResetEmailText({
                userName: existingUser.user,
                resetLink,
                expiresInMinutes,
            }),
            html: buildPasswordResetEmailHtml({
                userName: existingUser.user,
                resetLink,
                expiresInMinutes,
            }),
            attachments: getPurchaseEmailAttachments(),
        };

        await sgMail.send(msg);
        return res.status(200).json(okPayload);
    } catch (error) {
        console.error('Error in /request-password-reset:', error);
        return res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

app.post('/api/reset-password', async (req, res) => {
    const { token, password } = req.body;

    if (!token || !password) {
        return res.status(400).json({ success: false, message: 'Token and password are required' });
    }

    if (typeof password !== 'string' || password.length < 6) {
        return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
    }

    if (password.length > 128) {
        return res.status(400).json({ success: false, message: 'Password is too long' });
    }

    try {
        const siteUser = await SiteUser.findOne({
            resetToken: token,
            resetTokenExpiration: { $gt: Date.now() },
        });
        if (siteUser) {
            const hashedPassword = await bcrypt.hash(password, 10);
            siteUser.password = hashedPassword;
            siteUser.resetToken = undefined;
            siteUser.resetTokenExpiration = undefined;
            await siteUser.save();
            return res.status(200).json({
                success: true,
                source: 'site',
                message: 'Password reset successful. You can log in again on the website.',
            });
        }

        const user = await License.findOne({
            resetToken: token,
            resetTokenExpiration: { $gt: Date.now() },
        });

        if (!user) {
            return res.status(400).json({
                success: false,
                message: 'Invalid or expired link. Request a new password reset.',
            });
        }

        const hashedPassword = await bcrypt.hash(password, 10);
        user.password = hashedPassword;
        user.resetToken = undefined;
        user.resetTokenExpiration = undefined;
        await user.save();

        return res.status(200).json({
            success: true,
            message: 'Password reset successful. You can log in again in the Messager bot.',
        });
    } catch (error) {
        console.error('Error resetting password:', error);
        return res.status(500).json({ success: false, message: 'Internal server error' });
    }
});


app.post('/ps', async (req, res) => {
    const { licenseKey, user, s } = req.body;

    if (!licenseKey || !user) {
        return res.status(400).json({ success: false, message: 'License key and user are required' });
    }

    try {
        try {
            verifyMessagerSession(JWT_SECRET, s, user);
        } catch (authErr) {
            return res.status(403).json({ success: false, message: 'Session expired. Please login again.' });
        }

        const licenseRecord = await License.findOne({ licenseKey });

        if (!licenseRecord) {
            return res.status(404).json({ success: false, message: 'License key does not exist' });
        }

        if (licenseRecord.valid === 'used') {
            return res.status(400).json({ success: false, message: 'License key already used' });
        } else if (licenseRecord.valid !== 'valid') {
            return res.status(400).json({ success: false, message: 'License key is not valid' });
        }

        const userRecord = await License.findOne({ user });

        if (!userRecord) {
            return res.status(404).json({ success: false, message: 'User does not exist, please login' });
        }

        // Marca a chave como usada de forma atômica antes de somar: dois resgates simultâneos não somam duas vezes.
        const claimed = await License.findOneAndUpdate(
            { _id: licenseRecord._id, valid: 'valid' },
            { $set: { valid: 'used', redeemedBy: user, redeemedAt: new Date() } },
            { new: true }
        );
        if (!claimed) {
            return res.status(400).json({ success: false, message: 'License key already used' });
        }

        const updatedUser = await License.findOneAndUpdate(
            { _id: userRecord._id },
            { $inc: { messages: Number(claimed.messages) || 0 } },
            { new: true }
        );
        const newMessageCount = updatedUser.messages;

        return res.status(200).json({
            success: true,
            message: 'License key applied successfully',
            newMessageCount: maskMessageCount(newMessageCount),
            s: issueMessagerSession(JWT_SECRET, user),
        });
    } catch (error) {
        console.error('Error in /ps route:', error);
        return res.status(500).json({ success: false, message: 'Internal server error' });
    }
});

app.post('/ls', async (req, res) => {
    const { user, s, n } = req.body;

    if (!user) {
        return res.status(400).json({ success: false, message: "Usuário não fornecido." });
    }

    try {
        try {
            verifyMessagerSession(JWT_SECRET, s, user);
        } catch (authErr) {
            return res.status(403).json({
                success: false,
                message: "Sessão inválida. Faça login novamente.",
            });
        }

        const debit = Math.max(1, Math.min(parseInt(n, 10) || 1, 500));
        const foundLicense = await License.findOne({ user });

        if (!foundLicense) {
            return res.status(404).json({ success: false, message: "Usuário não encontrado." });
        }

        if (foundLicense.messages < debit) {
            return res.json({
                success: false,
                message: foundLicense.messages <= 0
                    ? "Você possui 0 mensagens disponíveis, faça uma recarga!"
                    : `Créditos insuficientes. Disponíveis: ${maskMessageCount(foundLicense.messages)}, necessários: ${debit}.`,
            });
        }

        foundLicense.messages -= debit;
        await foundLicense.save();

        const ticket = issueMessagerSendTicket(JWT_SECRET, user, debit);
        const decoded = jwt.decode(ticket);

        res.json({
            success: true,
            w: maskMessageCount(foundLicense.messages),
            t: decoded.t,
            f: decoded.f,
            k: ticket,
            n: debit,
        });
    } catch (error) {
        console.error("Erro ao processar a rota '/ls':", error);
        res.status(500).json({ success: false, message: "Erro interno no servidor." });
    }
});

/** Resolve filtros + ticket de lote (sem debitar). Débito 1 a 1 em POST /md. */
app.post('/mx', async (req, res) => {
    const { user, s, pool, cfg, pid } = req.body;

    if (!user) {
        return res.status(400).json({ success: false, message: 'Usuário não fornecido.' });
    }

    try {
        try {
            verifyMessagerSession(JWT_SECRET, s, user);
        } catch (authErr) {
            return res.status(403).json({
                success: false,
                message: 'Sessão inválida. Faça login novamente.',
            });
        }

        if (!Array.isArray(pool) || pool.length === 0) {
            return res.json({
                success: true,
                r: [],
                sk: [],
                message: 'Pool vazio.',
            });
        }

        const { recipients, skips, stats } = resolveMessagerTargets(pool, cfg || {});

        if (!recipients.length) {
            return res.json({
                success: true,
                r: [],
                sk: skips,
                stats,
                message: 'Nenhum destinatário após filtros.',
            });
        }

        const meta = await buildMessagerClientMeta(req);
        const playerId = normalizePlayerId(pid);
        const foundLicense = await License.findOne({ user });

        if (!foundLicense) {
            return res.status(404).json({ success: false, message: 'Usuário não encontrado.' });
        }

        // Trial tardio (conta criada antes do login com pid, ou login sem pid)
        let trial = { granted: false };
        if (playerId && !foundLicense.msgTrialClaimed) {
            trial = await tryClaimMessagerTrial(foundLicense, playerId, meta);
        }

        const fresh = await License.findOne({ user });
        if (!fresh) {
            return res.status(404).json({ success: false, message: 'Usuário não encontrado.' });
        }

        if (fresh.messages < 1) {
            return res.json({
                success: false,
                r: [],
                sk: skips,
                message: 'Você possui 0 mensagens disponíveis, faça uma recarga!',
            });
        }

        const batch = issueMessagerBatchTicket(JWT_SECRET, user, recipients);

        return res.json({
            success: true,
            r: recipients,
            sk: skips,
            b: batch,
            w: maskMessageCount(fresh.messages),
            n: recipients.length,
            avail: maskMessageCount(fresh.messages),
            stats,
            trialGranted: !!trial.granted,
            trialCredits: trial.granted ? trial.credits : 0,
            message: fresh.messages < recipients.length
                ? `Créditos insuficientes para todos (${maskMessageCount(fresh.messages)}/${recipients.length}). O envio para ao acabar os créditos.`
                : undefined,
        });
    } catch (error) {
        console.error("Erro ao processar a rota '/mx':", error);
        return res.status(500).json({ success: false, message: 'Erro interno no servidor.' });
    }
});

/** Debita 1 crédito e libera path/fields para um destinatário do lote. */
app.post('/md', async (req, res) => {
    const { user, s, b, to, pid } = req.body;

    if (!user || !to) {
        return res.status(400).json({ success: false, message: 'Dados incompletos.' });
    }

    try {
        try {
            verifyMessagerSession(JWT_SECRET, s, user);
        } catch (authErr) {
            return res.status(403).json({
                success: false,
                message: 'Sessão inválida. Faça login novamente.',
            });
        }

        let batch;
        try {
            batch = verifyMessagerBatchTicket(JWT_SECRET, b, user);
        } catch (batchErr) {
            return res.status(403).json({
                success: false,
                message: 'Lote de envio inválido ou expirado. Reinicie o envio.',
            });
        }

        const target = String(to).trim();
        if (!target || !batch.r.includes(target)) {
            return res.status(403).json({
                success: false,
                message: 'Destinatário não autorizado neste lote.',
            });
        }

        const meta = await buildMessagerClientMeta(req);
        const playerId = normalizePlayerId(pid);

        const setFields = { msgLastSendAt: new Date() };
        if (playerId) setFields.msgLastPlayerId = playerId;
        if (meta.ip) setFields.msgLastIp = meta.ip;
        if (meta.country) setFields.msgLastCountry = meta.country;
        if (meta.city) setFields.msgLastCity = meta.city;

        const updated = await License.findOneAndUpdate(
            { user, messages: { $gte: 1 } },
            {
                $inc: { messages: -1 },
                $set: setFields,
            },
            { new: true }
        );

        if (!updated) {
            const cur = await License.findOne({ user }).select('messages').lean();
            const left = cur?.messages ?? 0;
            return res.json({
                success: false,
                message: left <= 0
                    ? 'Você possui 0 mensagens disponíveis, faça uma recarga!'
                    : 'Créditos insuficientes.',
                w: maskMessageCount(left),
            });
        }

        await recordMessagerSend({
            user,
            playerId,
            count: 1,
            remainingAfter: updated.messages,
            ip: meta.ip,
            country: meta.country,
            city: meta.city,
            userAgent: meta.userAgent,
        });

        const ticket = issueMessagerSendTicket(JWT_SECRET, user, 1);
        const decoded = jwt.decode(ticket);

        return res.json({
            success: true,
            w: maskMessageCount(updated.messages),
            t: decoded.t,
            f: decoded.f,
            k: ticket,
            n: 1,
            to: target,
        });
    } catch (error) {
        console.error("Erro ao processar a rota '/md':", error);
        return res.status(500).json({ success: false, message: 'Erro interno no servidor.' });
    }
});

app.get('/admin/messager/summary', authenticateAdminToken, async (req, res) => {
    try {
        const days = parseInt(req.query.days, 10) || 7;
        const data = await getMessagerAdminSummary(days);
        return res.json({ success: true, ...data });
    } catch (error) {
        console.error('Erro messager summary:', error);
        return res.status(500).json({ success: false, message: 'Erro ao carregar monitoramento Messager.' });
    }
});

app.get('/admin/messager/users', authenticateAdminToken, async (req, res) => {
    try {
        const q = String(req.query.q || '').trim();
        const filter = {
            user: { $exists: true, $nin: [null, ''] },
            password: { $exists: true, $nin: [null, ''] },
        };
        if (q) {
            filter.$or = [
                { user: { $regex: q, $options: 'i' } },
                { email: { $regex: q, $options: 'i' } },
                { msgLastPlayerId: q },
                { msgTrialPlayerId: q },
            ];
        }
        const users = await License.find(filter)
            .select('user email messages msgTrialClaimed msgTrialDenied msgTrialPlayerId msgLastPlayerId msgLastIp msgLastCountry msgLastCity msgLastSendAt')
            .sort({ msgLastSendAt: -1 })
            .limit(100)
            .lean();
        return res.json({ success: true, users });
    } catch (error) {
        console.error('Erro messager users:', error);
        return res.status(500).json({ success: false, message: 'Erro ao listar usuários Messager.' });
    }
});

app.post('/validate-key', async (req, res) => {
    const { idkps } = req.body;
    const ctx = buildClientContext(req);

    if (await guardPrecheck(req, res, idkps, 'validate-key', recordSessionFail, License)) {
        return;
    }

    try {
        const licenseData = await assertLicenseActive(License, idkps);

        if (licenseData) {
            const session = issueLicenseSession(
                JWT_SECRET,
                idkps,
                licenseData.expireDate,
                buildSessionIssueOptions(req.body)
            );
            recordSessionOk('validate-key', idkps, { trial: !!licenseData.trial, ...ctx });
            return res.json({
                valid: true,
                ...sessionJsonPayload(session, {
                    globalAnnouncement: String(globalAnnouncement),
                    expirationDate: GLOBAL_EXPIRATION_DATE,
                    refreshToken: GLOBAL_REFRESH_TOKEN,
                }),
            });
        }
        recordSessionFail('validate-key', idkps, 'invalid_or_expired', ctx);
        await logSuspiciousNoLicense(License, idkps, 'validate-key', ctx);
        return res.json({ valid: false, message: 'Invalid license Key or player without access' });
    } catch (error) {
        console.error("Erro ao buscar licença:", error);
        recordSessionFail('validate-key', req.body?.idkps, 'server_error', ctx);
        res.status(500).json({ valid: false, message: 'Server error' });
    }
});

app.post('/validate-license', async (req, res) => {
    const { idkps, license } = req.body;
    const ctx = buildClientContext(req);

    if (await guardPrecheck(req, res, idkps, 'validate-license', recordSessionFail, License)) {
        return;
    }

    try {
        // Chave do Messager colada no bot: sem isso, linkLicenseToPlayer apagaria a licença atual do jogador.
        if (isMessagerLicenseKey(license)) {
            recordSessionFail('validate-license', idkps, 'messager_key', ctx);
            return res.json({ valid: false, message: 'This is a Messager key. Redeem it in the Messager panel (settings → Validate license).' });
        }

        // Verificar se a licença existe com um playerid vazio
        let licenseData = await License.findOne({ licenseKey: license });

        if (licenseData && !licenseData.playerid) {
            await linkLicenseToPlayer(License, licenseData, idkps);
        }

        // Revalida a licença agora com o playerid
        licenseData = await License.findOne({ playerid: idkps, licenseKey: license });

        if (licenseData) {
            const currentDate = new Date();
            if (currentDate <= new Date(licenseData.expireDate)) {
                const session = issueLicenseSession(
                    JWT_SECRET,
                    idkps,
                    licenseData.expireDate,
                    buildSessionIssueOptions(req.body)
                );
                recordSessionOk('validate-license', idkps, { trial: !!licenseData.trial, ...ctx });
                return res.json({
                    valid: true,
                    ...sessionJsonPayload(session, {
                        expirationDate: GLOBAL_EXPIRATION_DATE,
                        refreshToken: GLOBAL_REFRESH_TOKEN,
                        globalAnnouncement: String(globalAnnouncement),
                    }),
                });
            } else {
                recordSessionFail('validate-license', idkps, 'expired', ctx);
                return res.json({ valid: false, message: 'Expired license Key' });
            }
        } else {
            recordSessionFail('validate-license', idkps, 'invalid', ctx);
            await logSuspiciousNoLicense(License, idkps, 'validate-license', ctx);
            return res.json({ valid: false, message: 'Invalid license Key or player without access' });
        }
    } catch (error) {
        console.error('Erro na validação da licença:', error);
        recordSessionFail('validate-license', req.body?.idkps, 'server_error', ctx);
        return res.status(500).json({ valid: false, message: 'Server error' });
    }
});

app.post('/v-s', async (req, res) => {
    const { idkps, tk, botVersion, serverId, country, botActive } = req.body;
    const qs = req.body.q || req.body.qs;
    const mark = req.body.k || req.body.mark;
    const ctx = buildClientContext(req);

    if (!idkps || !tk) {
        recordSessionFail('v-s', idkps, 'missing_params', ctx);
        return res.json({ ok: false });
    }

    if (await guardPrecheck(req, res, idkps, 'v-s', recordSessionFail, License)) {
        return;
    }

    try {
        verifyLicenseSession(JWT_SECRET, tk, idkps);
        if (qs && !verifySessionSignature(JWT_SECRET, tk, qs)) {
            recordSessionFail('v-s', idkps, 'jwt_sig_mismatch', ctx);
            await logSuspiciousNoLicense(License, idkps, 'v-s', ctx);
            return res.json({ ok: false });
        }
        if (mark && !verifySessionMark(JWT_SECRET, tk, mark)) {
            recordSessionFail('v-s', idkps, 'jwt_mark_mismatch', ctx);
            await logSuspiciousNoLicense(License, idkps, 'v-s', ctx);
            return res.json({ ok: false });
        }
        const licenseData = await assertLicenseActive(License, idkps);
        if (!licenseData) {
            recordSessionFail('v-s', idkps, 'license_expired', ctx);
            await logSuspiciousNoLicense(License, idkps, 'v-s', ctx);
            return res.json({ ok: false });
        }
        const session = issueLicenseSession(
            JWT_SECRET,
            idkps,
            licenseData.expireDate,
            buildSessionIssueOptions(req.body)
        );
        recordSessionOk('v-s', idkps, {
            botVersion,
            serverId,
            country,
            botActive,
            trial: !!licenseData.trial,
            ...ctx,
        });
        return res.json({
            ok: true,
            ...sessionJsonPayload(session, {
                globalAnnouncement: String(globalAnnouncement),
            }),
        });
    } catch (error) {
        const reason = error.name === 'TokenExpiredError' ? 'jwt_expired' : 'jwt_invalid';
        recordSessionFail('v-s', idkps, reason, ctx);
        await logSuspiciousNoLicense(License, idkps, 'v-s', ctx);
        return res.json({ ok: false });
    }
});

/** Sync leve — trava silenciosa (extensão consulta periodicamente). */
app.post('/gld/rs', async (req, res) => {
    const { idkps, tk } = req.body || {};
    if (await guardPrecheck(req, res, idkps, 'rs', recordSessionFail, License)) {
        return;
    }
    try {
        if (tk && idkps && String(tk).includes('.')) {
            verifyLicenseSession(JWT_SECRET, tk, idkps);
            const licenseData = await assertLicenseActive(License, idkps);
            if (!licenseData) {
                const ctx = buildClientContext(req);
                recordSessionFail('rs', idkps, 'license_expired', ctx);
                await logSuspiciousNoLicense(License, idkps, 'rs', ctx);
                return res.json({ ok: false, s: 0, t: Date.now() });
            }
        }
        return res.json({ ok: true, s: 1, t: Date.now() });
    } catch (error) {
        const ctx = buildClientContext(req);
        const reason = error.name === 'TokenExpiredError' ? 'jwt_expired' : 'jwt_invalid';
        recordSessionFail('rs', idkps, reason, ctx);
        await logSuspiciousNoLicense(License, idkps, 'rs', ctx);
        return res.json({ ok: false, s: 0, t: Date.now() });
    }
});

app.post('/get-trial', async (req, res) => {
    const { playerId } = req.body;

    if (!playerId) {
        return res.status(400).json({ success: false, message: 'Player ID is required' });
    }

    if (await guardPrecheck(req, res, playerId, 'get-trial', recordSessionFail, License)) {
        return;
    }

    try {
        // Procura o playerid no banco de dados
        let licenseData = await License.findOne({ playerid: playerId });

        // Se não encontrar, cria uma nova licença
        if (!licenseData) {
            const newLicenseKey = uuidv4();
            const newExpireDate = new Date();
            newExpireDate.setDate(newExpireDate.getDate() + 3);

            // Cria um novo documento no banco de dados
            licenseData = new License({
                playerid: playerId,
                licenseKey: newLicenseKey,
                expireDate: newExpireDate,
                trial: true,
                email: "",
                country: "",
            });

            await licenseData.save();

            return res.json({ success: true, trialKey: newLicenseKey });
        }

        // Verifica se já usou o trial
        if (licenseData.trial) {
            return res.json({ success: false, message: 'You have already used a trial key' });
        }

        // Verifica se a licença expirou
        const currentDate = new Date();
        if (!licenseData.licenseKey || currentDate > new Date(licenseData.expireDate)) {
            // Gera uma nova licenseKey
            const newLicenseKey = uuidv4();

            // Define a nova data de expiração para três dias a mais
            const newExpireDate = new Date(currentDate);
            newExpireDate.setDate(newExpireDate.getDate() + 3);

            // Atualiza a licença no banco de dados
            licenseData.licenseKey = newLicenseKey;
            licenseData.expireDate = newExpireDate;
            licenseData.trial = true;

            await licenseData.save();

            return res.json({ success: true, trialKey: newLicenseKey });
        } else {
            return res.json({
                success: false,
                message: formatLicenseStillValidMessage(licenseData.licenseKey, licenseData.expireDate)
            });
        }
    } catch (error) {
        console.error('Error handling /get-trial:', error);
        return res.status(500).json({ success: false, message: 'Server error' });
    }
});

app.put("/:id", async(req, res) => {
    const license = await License.findByIdAndUpdate(req.params.id, {
        playerid: req.body.idkps,
        licenseKey: req.body.license,
        expireDate: req.body.expirationDate,
    }, {
        new: true
    })
    return res.send(license)
})

app.delete("/:id", async(req, res) => {
    const  license = await License.findByIdAndDelete(req.params.id)
    return res.send(license)
})

const { registerBotProxyRoutes } = require('./bot-proxy');
registerBotProxyRoutes(app, {
    jwtSecret: JWT_SECRET,
    globalToken: GLOBAL_TOKEN,
    License,
    verifyLicenseSession,
    assertLicenseActive,
    verifySessionSignature,
    verifySessionMark,
});
registerAppTelemetryRoutes(app);

app.listen(port, () => {
    if (STRIPE_TEST_MODE) {
        console.log('*** Stripe em MODO TESTE (chaves e preços STRIPE_TEST_*) ***');
        if (!process.env.MONGO_TEST_URI) {
            console.warn('*** MONGO_TEST_URI não definida: licenças de teste vão para o banco de PRODUÇÃO ***');
        }
    }
    mongoose.connect(STRIPE_TEST_MODE && process.env.MONGO_TEST_URI ? process.env.MONGO_TEST_URI : process.env.MONGO_URI)
    mongoose.connection.on('error', err => {
        console.error('Erro na conexão com o MongoDB:', err);
    });
    mongoose.connection.on('connected', () => {
        console.log('Conectado ao MongoDB!');
        loadAnnouncementFromDb();
    });

    console.log('app rodando')
})
