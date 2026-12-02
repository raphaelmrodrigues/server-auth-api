/**
 * Cotação USD → BRL para pedidos PayPal.
 * Primária: PTAX (compra) do Banco Central do Brasil.
 * Fallback: AwesomeAPI.
 * Cache curto para não bater na API a cada clique.
 */

const CACHE_TTL_MS = 10 * 60 * 1000;
let cached = null;

function roundUsdToBrlCeil(usdAmount, rate) {
    const usd = Number(usdAmount);
    const r = Number(rate);
    if (!(usd > 0) || !(r > 0)) {
        throw new Error('Cotação ou valor USD inválido.');
    }
    // Sempre para cima no centavo (ex.: 10.891 → 10.90).
    return (Math.ceil(usd * r * 100 - 1e-9) / 100).toFixed(2);
}

function formatBcbDate(date) {
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    const yyyy = date.getFullYear();
    return `${mm}-${dd}-${yyyy}`;
}

async function fetchJson(url, timeoutMs = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(url, {
            signal: controller.signal,
            headers: { Accept: 'application/json' },
        });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        return response.json();
    } finally {
        clearTimeout(timer);
    }
}

/** PTAX do dia útil mais recente (até 7 dias para trás, fins de semana/feriados). */
async function fetchRateFromBcb() {
    const day = new Date();
    for (let i = 0; i < 7; i++) {
        const dataCotacao = formatBcbDate(day);
        const url = 'https://olinda.bcb.gov.br/olinda/servico/PTAX/versao/v1/odata/' +
            `CotacaoDolarDia(dataCotacao=@dataCotacao)?@dataCotacao='${dataCotacao}'&$top=1&$orderby=dataHoraCotacao%20desc&$format=json`;
        const data = await fetchJson(url);
        const row = data?.value?.[0];
        const rate = Number(row?.cotacaoCompra);
        if (rate > 0) {
            return {
                rate,
                source: 'bcb-ptax',
                asOf: row.dataHoraCotacao || dataCotacao,
            };
        }
        day.setDate(day.getDate() - 1);
    }
    throw new Error('BCB PTAX sem cotação nos últimos dias.');
}

async function fetchRateFromAwesomeApi() {
    const data = await fetchJson('https://economia.awesomeapi.com.br/json/last/USD-BRL');
    const row = data?.USDBRL;
    // bid ≈ compra; ask ≈ venda. Usamos ask e ainda arredondamos para cima no valor final.
    const rate = Number(row?.ask || row?.bid);
    if (!(rate > 0)) {
        throw new Error('AwesomeAPI sem cotação USD-BRL.');
    }
    return {
        rate,
        source: 'awesomeapi',
        asOf: row?.create_date || new Date().toISOString(),
    };
}

async function getUsdBrlRate({ forceRefresh = false } = {}) {
    if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
        return cached;
    }

    let quote;
    try {
        quote = await fetchRateFromBcb();
    } catch (bcbErr) {
        console.warn('FX: BCB PTAX falhou, tentando AwesomeAPI:', bcbErr.message);
        quote = await fetchRateFromAwesomeApi();
    }

    cached = {
        ...quote,
        expiresAt: Date.now() + CACHE_TTL_MS,
    };
    return cached;
}

async function convertUsdToBrlCeil(usdAmount) {
    const quote = await getUsdBrlRate();
    const amountBrl = roundUsdToBrlCeil(usdAmount, quote.rate);
    return {
        amountBrl,
        amountUsd: Number(usdAmount).toFixed(2),
        rate: quote.rate,
        source: quote.source,
        asOf: quote.asOf,
    };
}

module.exports = {
    getUsdBrlRate,
    convertUsdToBrlCeil,
    roundUsdToBrlCeil,
};
