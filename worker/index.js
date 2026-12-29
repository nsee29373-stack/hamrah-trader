
/**
 * AZN AI Trader
 * Bit24 market data + technical analysis.
 * Live orders are disabled.
 */

const BIT24_BASE = "https://rest.bit24.cash";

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

function ema(values, period) {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let result = values[0];

  for (let i = 1; i < values.length; i++) {
    result = values[i] * k + result * (1 - k);
  }

  return result;
}

function rsi(values, period = 14) {
  if (values.length < period + 1) return null;

  let gains = 0;
  let losses = 0;

  for (let i = values.length - period; i < values.length; i++) {
    const change = values[i] - values[i - 1];

    if (change > 0) gains += change;
    else losses -= change;
  }

  if (losses === 0) return 100;
  if (gains === 0) return 0;

  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

async function bit24Get(path, env) {
  if (!env.BIT24_API_KEY) {
    return {
      ok: false,
      status: 503,
      error: "BIT24_API_KEY_NOT_CONFIGURED",
      message: "کلید API بیت۲۴ در Cloudflare تنظیم نشده است."
    };
  }

  const response = await fetch(BIT24_BASE + path, {
    method: "GET",
    headers: {
      "Accept": "application/json",
      "X-BIT24-APIKEY": env.BIT24_API_KEY
    },
    signal: AbortSignal.timeout(12000)
  });

  const body = await response.json().catch(() => null);

  if (!response.ok || !body || body.success === false) {
    return {
      ok: false,
      status: response.status || 502,
      error: "BIT24_API_ERROR",
      message: "دریافت اطلاعات از بیت۲۴ ناموفق بود."
    };
  }

  return {
    ok: true,
    status: 200,
    data: body.data
  };
}

async function handle(request, env) {
  const url = new URL(request.url);
  const origin = request.headers.get("Origin") || "*";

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

  if (url.pathname === "/" || url.pathname === "/health") {
    return json({
      ok: true,
      service: "AZN AI",
      exchange: "BIT24",
      mode: "PAPER_ONLY",
      apiKeyConfigured: Boolean(env.BIT24_API_KEY),
      realOrdersEnabled: false,
      withdrawalsEnabled: false,
      transfersEnabled: false,
      time: new Date().toISOString()
    }, 200, origin);
  }

  if (url.pathname === "/api/status") {
    return json({
      ok: true,
      service: "AZN AI",
      exchange: "BIT24",
      mode: "PAPER_ONLY",
      connected: Boolean(env.BIT24_API_KEY),
      realTrading: false
    }, 200, origin);
  }

  if (url.pathname === "/api/markets") {
    const quote = (
      url.searchParams.get("quote") || "IRT"
    ).toUpperCase();

    if (!["IRT", "USDT"].includes(quote)) {
      return json({
        ok: false,
        error: "INVALID_QUOTE"
      }, 400, origin);
    }

    const page = Math.min(
      20,
      Math.max(1, Number(url.searchParams.get("page") || 1))
    );

    const perPage = Math.min(
      100,
      Math.max(1, Number(url.searchParams.get("per_page") || 40))
    );

    const result = await bit24Get(
      "/pro/capi/v2/markets?quote_coin_symbol=" +
      encodeURIComponent(quote) +
      "&page=" + page +
      "&per_page=" + perPage,
      env
    );

    if (!result.ok) {
      return json(result, result.status, origin);
    }

    return json({
      ok: true,
      exchange: "BIT24",
      quote,
      data: result.data
    }, 200, origin);
  }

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

    const allowed = [
      "1m", "5m", "15m", "30m",
      "1h", "4h", "1d"
    ];

    if (
      !/^[A-Z0-9]{2,15}$/.test(base) ||
      !["IRT", "USDT"].includes(quote) ||
      !allowed.includes(resolution)
    ) {
      return json({
        ok: false,
        error: "INVALID_PARAMETERS",
        required: "base, quote, resolution"
      }, 400, origin);
    }

    const now = Math.floor(Date.now() / 1000);

    const requestedFrom = Number(
      url.searchParams.get("from_ts") ||
      (now - 7 * 86400)
    );

    const from = Math.max(
      now - 90 * 86400,
      Math.min(now - 60, requestedFrom)
    );

    const to = Math.max(
      from + 60,
      Math.min(
        now,
        Number(url.searchParams.get("to_ts") || now)
      )
    );

    const path =
      "/pro/capi/v2/markets/ohclv" +
      "?from_ts=" + from +
      "&to_ts=" + to +
      "&base_coin_symbol=" + encodeURIComponent(base) +
      "&quote_coin_symbol=" + encodeURIComponent(quote) +
      "&resolution=" + encodeURIComponent(resolution);

    const result = await bit24Get(path, env);

    if (!result.ok) {
      return json(result, result.status, origin);
    }

    if (url.pathname === "/api/candles") {
      return json({
        ok: true,
        exchange: "BIT24",
        symbol: base + "/" + quote,
        resolution,
        data: result.data
      }, 200, origin);
    }

    const rows = Array.isArray(result.data?.results)
      ? result.data.results
      : [];

    const closes = rows
      .map(row => Number(row.c))
      .filter(value =>
        Number.isFinite(value) && value > 0
      );

    const fast = ema(closes.slice(-60), 9);
    const slow = ema(closes.slice(-100), 21);
    const strength = rsi(closes, 14);

    let signal = "WAIT";

    if (
      fast !== null &&
      slow !== null &&
      strength !== null
    ) {
      if (
        fast > slow &&
        strength >= 45 &&
        strength <= 72
      ) {
        signal = "BUY";
      } else if (
        fast < slow &&
        strength >= 28 &&
        strength <= 55
      ) {
        signal = "SELL";
      }
    }

    return json({
      ok: true,
      mode: "PAPER_ONLY",
      exchange: "BIT24",
      symbol: base + "/" + quote,
      resolution,
      candles: closes.length,
      signal,
      indicators: {
        ema9: fast,
        ema21: slow,
        rsi14: strength
      },
      message: signal === "WAIT"
        ? "داده یا هم‌جهتی کافی برای سیگنال وجود ندارد."
        : "سیگنال تحلیلی آزمایشی؛ سفارش واقعی ارسال نمی‌شود.",
      realOrdersEnabled: false,
      analyzedAt: new Date().toISOString()
    }, 200, origin);
  }

  return json({
    ok: false,
    error: "NOT_FOUND"
  }, 404, origin);
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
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

  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async () => {
      const result = await bit24Get(
        "/pro/capi/v2/markets?quote_coin_symbol=IRT&page=1&per_page=5",
        env
      );

      console.log(JSON.stringify({
        event: "scheduled_market_check",
        ok: result.ok,
        status: result.status,
        timestamp: new Date().toISOString()
      }));
    })());
  }
};
