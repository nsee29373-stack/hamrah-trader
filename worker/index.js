
/**
 * AZN AI TRADER
 * Exchange: BITPIN
 * Public market data + technical analysis
 * Trading mode: PAPER_ONLY
 *
 * No real orders, withdrawals or transfers.
 */

const API_BASE = "https://api.bitpin.org";
const EXCHANGE = "BITPIN";
const MODE = "PAPER_ONLY";

const TIMEFRAMES = [
  "1m", "5m", "15m", "30m",
  "1h", "3h", "4h", "6h", "1d", "1w"
];

// --------------------------------------------------
// JSON RESPONSE
// --------------------------------------------------

function json(data, status = 200, origin = "*") {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET, OPTIONS",
      "access-control-allow-headers": "Content-Type"
    }
  });
}

// --------------------------------------------------
// BITPIN PUBLIC API
// --------------------------------------------------

async function bitpinGet(path) {
  try {
    const response = await fetch(API_BASE + path, {
      method: "GET",
      headers: {
        "Accept": "application/json"
      },
      signal: AbortSignal.timeout(15000)
    });

    const body = await response.json().catch(() => null);

    if (!response.ok || body === null) {
      return {
        ok: false,
        status: response.status || 502,
        error: "BITPIN_API_ERROR",
        message: "دریافت اطلاعات از بیت‌پین ناموفق بود."
      };
    }

    return {
      ok: true,
      status: 200,
      data: body
    };

  } catch (error) {
    return {
      ok: false,
      status: 502,
      error: "BITPIN_CONNECTION_ERROR",
      message: "ارتباط با API بیت‌پین برقرار نشد."
    };
  }
}

// --------------------------------------------------
// DATA NORMALIZATION
// --------------------------------------------------

function extractList(payload) {
  if (Array.isArray(payload)) return payload;

  if (Array.isArray(payload?.results)) {
    return payload.results;
  }

  if (Array.isArray(payload?.data)) {
    return payload.data;
  }

  if (Array.isArray(payload?.data?.results)) {
    return payload.data.results;
  }

  return [];
}

function marketSymbol(item) {
  return String(
    item?.code ||
    item?.symbol ||
    item?.name ||
    ""
  ).toUpperCase();
}

function candleClose(row) {
  if (Array.isArray(row)) {
    return Number(row[4]);
  }

  return Number(
    row?.close ??
    row?.c ??
    row?.closing_price
  );
}

function candleTime(row) {
  if (Array.isArray(row)) {
    return Number(row[0]);
  }

  return Number(
    row?.time ??
    row?.timestamp ??
    row?.date ??
    row?.t
  );
}

// --------------------------------------------------
// EMA INDICATOR
// --------------------------------------------------

function ema(values, period) {
  if (!Array.isArray(values) || values.length < period) {
    return null;
  }

  const multiplier = 2 / (period + 1);

  let result = values[0];

  for (let i = 1; i < values.length; i++) {
    result =
      values[i] * multiplier +
      result * (1 - multiplier);
  }

  return result;
}

// --------------------------------------------------
// RSI INDICATOR
// --------------------------------------------------

function rsi(values, period = 14) {
  if (!Array.isArray(values) || values.length < period + 1) {
    return null;
  }

  let gains = 0;
  let losses = 0;

  for (
    let i = values.length - period;
    i < values.length;
    i++
  ) {
    const change = values[i] - values[i - 1];

    if (change > 0) {
      gains += change;
    } else {
      losses += Math.abs(change);
    }
  }

  if (losses === 0) return 100;
  if (gains === 0) return 0;

  const relativeStrength = gains / losses;

  return 100 - (100 / (1 + relativeStrength));
}

// --------------------------------------------------
// MAIN REQUEST HANDLER
// --------------------------------------------------

async function handle(request) {
  const url = new URL(request.url);

  const origin =
    request.headers.get("Origin") || "*";

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": origin,
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-allow-headers": "Content-Type"
      }
    });
  }

  if (request.method !== "GET") {
    return json({
      ok: false,
      error: "METHOD_NOT_ALLOWED"
    }, 405, origin);
  }

  // ----------------------------------------------
  // HEALTH
  // ----------------------------------------------

  if (
    url.pathname === "/" ||
    url.pathname === "/health"
  ) {
    return json({
      ok: true,
      service: "AZN AI",
      exchange: EXCHANGE,
      mode: MODE,
      publicMarketData: true,
      apiKeyRequiredForMarketData: false,
      realOrdersEnabled: false,
      withdrawalsEnabled: false,
      transfersEnabled: false,
      time: new Date().toISOString()
    }, 200, origin);
  }

  // ----------------------------------------------
  // CONNECTION STATUS
  // ----------------------------------------------

  if (url.pathname === "/api/status") {
    const result = await bitpinGet(
      "/api/v1/mkt/markets/"
    );

    return json({
      ok: result.ok,
      service: "AZN AI",
      exchange: EXCHANGE,
      mode: MODE,
      marketDataConnected: result.ok,
      apiKeyRequiredForMarketData: false,
      realTrading: false,
      realOrdersEnabled: false,
      error: result.ok ? null : result.error
    }, result.ok ? 200 : result.status, origin);
  }

  // ----------------------------------------------
  // MARKETS
  // ----------------------------------------------

  if (url.pathname === "/api/markets") {
    const quote = (
      url.searchParams.get("quote") || "IRT"
    ).toUpperCase();

    if (!["IRT", "USDT"].includes(quote)) {
      return json({
        ok: false,
        error: "INVALID_QUOTE",
        allowed: ["IRT", "USDT"]
      }, 400, origin);
    }

    const page = Math.min(
      50,
      Math.max(
        1,
        Number(url.searchParams.get("page") || 1)
      )
    );

    const result = await bitpinGet(
      "/api/v1/mkt/markets/?page=" + page
    );

    if (!result.ok) {
      return json(result, result.status, origin);
    }

    const allMarkets = extractList(result.data);

    const markets = allMarkets.filter(item => {
      const symbol = marketSymbol(item);

      return (
        symbol.endsWith("_" + quote) ||
        symbol.endsWith("/" + quote)
      );
    });

    return json({
      ok: true,
      exchange: EXCHANGE,
      quote,
      page,
      count: markets.length,
      data: markets
    }, 200, origin);
  }

  // ----------------------------------------------
  // TICKERS
  // ----------------------------------------------

  if (url.pathname === "/api/tickers") {
    const result = await bitpinGet(
      "/api/v1/mkt/tickers/"
    );

    if (!result.ok) {
      return json(result, result.status, origin);
    }

    return json({
      ok: true,
      exchange: EXCHANGE,
      data: extractList(result.data)
    }, 200, origin);
  }

  // ----------------------------------------------
  // CANDLES AND ANALYSIS
  // ----------------------------------------------

  if (
    url.pathname === "/api/candles" ||
    url.pathname === "/api/analyze"
  ) {
    const base = (
      url.searchParams.get("base") || ""
    ).toUpperCase();

    const quote = (
      url.searchParams.get("quote") || "IRT"
    ).toUpperCase();

    const resolution =
      url.searchParams.get("resolution") || "1h";

    if (
      !/^[A-Z0-9]{2,15}$/.test(base) ||
      !["IRT", "USDT"].includes(quote) ||
      !TIMEFRAMES.includes(resolution)
    ) {
      return json({
        ok: false,
        error: "INVALID_PARAMETERS",
        required: "base, quote, resolution",
        allowedTimeframes: TIMEFRAMES
      }, 400, origin);
    }

    const now = Math.floor(Date.now() / 1000);

    const requestedFrom = Number(
      url.searchParams.get("from") ||
      (now - 7 * 86400)
    );

    const requestedTo = Number(
      url.searchParams.get("to") || now
    );

    const from = Math.max(
      now - 90 * 86400,
      Math.min(now - 60, requestedFrom)
    );

    const to = Math.max(
      from + 60,
      Math.min(now, requestedTo)
    );

    const symbol = base + "_" + quote;

    const params = new URLSearchParams({
      symbol,
      res: resolution,
      from: String(from),
      to: String(to)
    });

    const result = await bitpinGet(
      "/api/v1/mkt/candles/?" + params.toString()
    );

    if (!result.ok) {
      return json(result, result.status, origin);
    }

    const rows = extractList(result.data);

    const candles = rows
      .map(row => ({
        time: candleTime(row),
        close: candleClose(row),
        raw: row
      }))
      .filter(row =>
        Number.isFinite(row.close) &&
        row.close > 0
      )
      .sort((a, b) => a.time - b.time);

    if (url.pathname === "/api/candles") {
      return json({
        ok: true,
        exchange: EXCHANGE,
        symbol: base + "/" + quote,
        resolution,
        count: candles.length,
        data: candles
      }, 200, origin);
    }

    // --------------------------------------------
    // TECHNICAL ANALYSIS
    // --------------------------------------------

    const closes = candles.map(
      candle => candle.close
    );

    const fastEMA = ema(
      closes.slice(-60),
      9
    );

    const slowEMA = ema(
      closes.slice(-100),
      21
    );

    const strength = rsi(
      closes,
      14
    );

    let signal = "WAIT";

    if (
      fastEMA !== null &&
      slowEMA !== null &&
      strength !== null
    ) {
      if (
        fastEMA > slowEMA &&
        strength >= 45 &&
        strength <= 72
      ) {
        signal = "BUY";
      } else if (
        fastEMA < slowEMA &&
        strength >= 28 &&
        strength <= 55
      ) {
        signal = "SELL";
      }
    }

    return json({
      ok: true,
      service: "AZN AI",
      exchange: EXCHANGE,
      mode: MODE,
      symbol: base + "/" + quote,
      resolution,
      candles: closes.length,
      signal,
      indicators: {
        ema9: fastEMA,
        ema21: slowEMA,
        rsi14: strength
      },
      message: signal === "WAIT"
        ? "داده یا هم‌جهتی کافی برای سیگنال وجود ندارد."
        : "سیگنال تحلیلی آزمایشی؛ سفارش واقعی ارسال نمی‌شود.",
      realOrdersEnabled: false,
      withdrawalsEnabled: false,
      transfersEnabled: false,
      analyzedAt: new Date().toISOString()
    }, 200, origin);
  }

  // ----------------------------------------------
  // NOT FOUND
  // ----------------------------------------------

  return json({
    ok: false,
    error: "NOT_FOUND",
    availableEndpoints: [
      "/health",
      "/api/status",
      "/api/markets?quote=IRT",
      "/api/tickers",
      "/api/candles?base=BTC&quote=IRT&resolution=1h",
      "/api/analyze?base=BTC&quote=IRT&resolution=1h"
    ]
  }, 404, origin);
}

// --------------------------------------------------
// CLOUDFLARE WORKER
// --------------------------------------------------

export default {
  async fetch(request, env, ctx) {
    try {
      return await handle(request);
    } catch (error) {
      console.error(
        "AZN AI Worker error:",
        error?.stack || error
      );

      return json({
        ok: false,
        error: "INTERNAL_ERROR",
        message: "خطای داخلی سرویس."
      }, 500);
    }
  },

  // ----------------------------------------------
  // AUTOMATIC MARKET CHECK EVERY 5 MINUTES
  // ----------------------------------------------

  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async () => {
      const result = await bitpinGet(
        "/api/v1/mkt/markets/?page=1"
      );

      console.log(JSON.stringify({
        event: "scheduled_bitpin_market_check",
        ok: result.ok,
        status: result.status,
        timestamp: new Date().toISOString()
      }));
    })());
  }
};
