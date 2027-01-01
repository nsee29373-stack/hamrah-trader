
/**
 * AZN AI TRADER
 * BITPIN + CLOUDFLARE D1
 * PAPER TRADING ONLY
 *
 * Initial virtual capital: 1,000,000 Toman
 * No real exchange orders.
 */

const API_BASE = "https://api.bitpin.org";
const EXCHANGE = "BITPIN";
const MODE = "PAPER_ONLY";

const TIMEFRAMES = [
  "1m", "5m", "15m", "30m", "1h",
  "3h", "4h", "6h", "1d", "1w"
];

const INITIAL_BALANCE = 1000000;
const MAX_TRADE_RISK = 0.01;
const MAX_OPEN_TRADES = 3;
const FEE_RATE = 0.001;

// --------------------------------------
// RESPONSE
// --------------------------------------

function json(data, status = 200, origin = "*") {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "Content-Type"
    }
  });
}

function fail(error, message, status = 400) {
  return { ok: false, error, message, status };
}

// --------------------------------------
// DATABASE
// --------------------------------------

async function wallet(db) {
  await db.prepare(`
    INSERT OR IGNORE INTO paper_wallet
    (id, initial_balance_toman, cash_balance_toman)
    VALUES (1, ?, ?)
  `).bind(INITIAL_BALANCE, INITIAL_BALANCE).run();

  return await db.prepare(`
    SELECT * FROM paper_wallet WHERE id = 1
  `).first();
}

async function settings(db) {
  await db.prepare(`
    INSERT OR IGNORE INTO paper_settings (id)
    VALUES (1)
  `).run();

  return await db.prepare(`
    SELECT * FROM paper_settings WHERE id = 1
  `).first();
}

async function walletSummary(db) {
  const w = await wallet(db);

  const open = await db.prepare(`
    SELECT COUNT(*) AS count,
           COALESCE(SUM(entry_value_toman),0) AS invested
    FROM paper_trades
    WHERE status = 'OPEN'
  `).first();

  const closed = await db.prepare(`
    SELECT COUNT(*) AS count,
           COALESCE(SUM(realized_pnl_toman),0) AS pnl
    FROM paper_trades
    WHERE status = 'CLOSED'
  `).first();

  return {
    initialBalanceToman: w.initial_balance_toman,
    cashBalanceToman: w.cash_balance_toman,
    realizedPnlToman: w.realized_pnl_toman,
    openTrades: open.count,
    investedToman: open.invested,
    closedTrades: closed.count,
    totalRealizedPnlToman: closed.pnl,
    equityToman:
      w.cash_balance_toman +
      open.invested +
      closed.pnl
  };
}

// --------------------------------------
// BITPIN PUBLIC API
// --------------------------------------

async function bitpinGet(path) {
  try {
    const response = await fetch(API_BASE + path, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15000)
    });

    const body = await response.json().catch(() => null);

    if (!response.ok || body === null) {
      return {
        ok: false,
        status: response.status || 502,
        error: "BITPIN_API_ERROR"
      };
    }

    return { ok: true, data: body };

  } catch {
    return {
      ok: false,
      status: 502,
      error: "BITPIN_CONNECTION_ERROR"
    };
  }
}

function extractList(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.results)) return payload.results;
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.data?.results)) {
    return payload.data.results;
  }
  return [];
}

function symbolOf(item) {
  return String(
    item?.code || item?.symbol || item?.name || ""
  ).toUpperCase();
}

// --------------------------------------
// INDICATORS
// --------------------------------------

function ema(values, period) {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);
  let result = values[0];

  for (let i = 1; i < values.length; i++) {
    result =
      values[i] * multiplier +
      result * (1 - multiplier);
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
    else losses += Math.abs(change);
  }

  if (losses === 0) return 100;
  if (gains === 0) return 0;

  return 100 - 100 / (1 + gains / losses);
}

function scoreAnalysis(closes) {
  const fast = ema(closes.slice(-60), 9);
  const slow = ema(closes.slice(-100), 21);
  const strength = rsi(closes, 14);

  if (fast === null || slow === null || strength === null) {
    return {
      signal: "WAIT",
      score: 0,
      indicators: { ema9: fast, ema21: slow, rsi14: strength }
    };
  }

  let buy = 0;
  let sell = 0;

  if (fast > slow) buy += 40;
  if (fast < slow) sell += 40;

  if (strength >= 50 && strength <= 68) buy += 30;
  if (strength >= 32 && strength < 50) sell += 30;

  if (closes.at(-1) > fast) buy += 20;
  if (closes.at(-1) < fast) sell += 20;

  if (strength >= 45 && strength <= 60) {
    buy += 10;
    sell += 10;
  }

  let signal = "WAIT";
  let score = Math.max(buy, sell);

  if (buy >= 65 && buy > sell) signal = "BUY";
  else if (sell >= 65 && sell > buy) signal = "SELL";
  else score = Math.max(buy, sell);

  return {
    signal,
    score: Math.min(100, score),
    indicators: {
      ema9: fast,
      ema21: slow,
      rsi14: strength
    }
  };
}

// --------------------------------------
// CANDLE DATA
// --------------------------------------

async function getCandles(base, quote, resolution) {
  const now = Math.floor(Date.now() / 1000);

  const params = new URLSearchParams({
    symbol: base + "_" + quote,
    res: resolution,
    from: String(now - 7 * 86400),
    to: String(now)
  });

  const result = await bitpinGet(
    "/api/v1/mkt/candles/?" + params.toString()
  );

  if (!result.ok) return result;

  const rows = extractList(result.data);

  const closes = rows.map(row => {
    if (Array.isArray(row)) return Number(row[4]);

    return Number(
      row?.close ?? row?.c ?? row?.closing_price
    );
  }).filter(value => Number.isFinite(value) && value > 0);

  return { ok: true, closes };
}

// --------------------------------------
// PAPER TRADING
// --------------------------------------

async function openPaperTrade(db, body) {
  const symbol = String(body.symbol || "").toUpperCase();
  const quantity = Number(body.quantity);
  const price = Number(body.price);
  const score = Number(body.score || 0);

  if (!/^[A-Z0-9]{2,15}\/(IRT|USDT)$/.test(symbol)) {
    return fail("INVALID_SYMBOL", "نماد معاملاتی معتبر نیست.");
  }

  if (
    !Number.isFinite(quantity) ||
    !Number.isFinite(price) ||
    quantity <= 0 ||
    price <= 0
  ) {
    return fail("INVALID_AMOUNT", "مقدار یا قیمت معتبر نیست.");
  }

  if (!Number.isInteger(score) || score < 65 || score > 100) {
    return fail("LOW_SCORE", "امتیاز سیگنال باید حداقل ۶۵ باشد.");
  }

  // IRT prices are Rial; internal wallet is Toman.
  const priceToman =
    symbol.endsWith("/IRT") ? price / 10 : price;

  const value = quantity * priceToman;
  const fee = value * FEE_RATE;
  const total = value + fee;

  const w = await wallet(db);
  const s = await settings(db);

  const openCount = await db.prepare(`
    SELECT COUNT(*) AS count
    FROM paper_trades
    WHERE status = 'OPEN'
  `).first();

  if (openCount.count >= s.max_open_trades) {
    return fail("MAX_OPEN_TRADES", "حداکثر معاملات باز مجاز تکمیل شده است.");
  }

  const duplicate = await db.prepare(`
    SELECT id FROM paper_trades
    WHERE symbol = ? AND status = 'OPEN'
  `).bind(symbol).first();

  if (duplicate) {
    return fail("DUPLICATE_TRADE", "برای این نماد معامله بازی وجود دارد.");
  }

  if (total > w.cash_balance_toman) {
    return fail("INSUFFICIENT_BALANCE", "موجودی مجازی کافی نیست.");
  }

  const result = await db.batch([
    db.prepare(`
      UPDATE paper_wallet
      SET cash_balance_toman = cash_balance_toman - ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = 1 AND cash_balance_toman >= ?
    `).bind(total, total),

    db.prepare(`
      INSERT INTO paper_trades
      (symbol, side, status, quantity, entry_price,
       entry_value_toman, entry_fee_toman, strategy, signal_score)
      VALUES (?, 'BUY', 'OPEN', ?, ?, ?, ?, 'EMA_RSI_SCORE', ?)
    `).bind(
      symbol,
      quantity,
      priceToman,
      value,
      fee,
      score
    )
  ]);

  return {
    ok: true,
    message: "معامله آزمایشی ثبت شد.",
    symbol,
    quantity,
    entryPriceToman: priceToman,
    valueToman: value,
    feeToman: fee,
    totalReservedToman: total,
    realOrderSent: false
  };
}

async function closePaperTrade(db, id, price) {
  if (!Number.isInteger(id) || id <= 0 ||
      !Number.isFinite(price) || price <= 0) {
    return fail("INVALID_PARAMETERS", "شناسه یا قیمت نامعتبر است.");
  }

  const trade = await db.prepare(`
    SELECT * FROM paper_trades
    WHERE id = ? AND status = 'OPEN'
  `).bind(id).first();

  if (!trade) {
    return fail("TRADE_NOT_FOUND", "معامله باز پیدا نشد.", 404);
  }

  const priceToman =
    trade.symbol.endsWith("/IRT") ? price / 10 : price;

  const proceeds = trade.quantity * priceToman;
  const exitFee = proceeds * FEE_RATE;

  const pnl =
    proceeds -
    exitFee -
    trade.entry_value_toman -
    trade.entry_fee_toman;

  const returned = proceeds - exitFee;

  await db.batch([
    db.prepare(`
      UPDATE paper_trades
      SET status = 'CLOSED',
          exit_price = ?,
          exit_value_toman = ?,
          exit_fee_toman = ?,
          realized_pnl_toman = ?,
          closed_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'OPEN'
    `).bind(priceToman, proceeds, exitFee, pnl, id),

    db.prepare(`
      UPDATE paper_wallet
      SET cash_balance_toman = cash_balance_toman + ?,
          realized_pnl_toman = realized_pnl_toman + ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = 1
    `).bind(returned, pnl)
  ]);

  return {
    ok: true,
    message: "معامله آزمایشی بسته شد.",
    tradeId: id,
    proceedsToman: proceeds,
    exitFeeToman: exitFee,
    realizedPnlToman: pnl,
    realOrderSent: false
  };
}

// --------------------------------------
// ROUTER
// --------------------------------------

async function handle(request, env) {
  const url = new URL(request.url);
  const origin = request.headers.get("Origin") || "*";

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": origin,
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "Content-Type"
      }
    });
  }

  if (!["GET", "POST"].includes(request.method)) {
    return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405, origin);
  }

  const db = env.DB;

  if (!db) {
    return json({
      ok: false,
      error: "D1_NOT_CONFIGURED",
      message: "اتصال دیتابیس D1 در Worker موجود نیست."
    }, 500, origin);
  }

  if (url.pathname === "/" || url.pathname === "/health") {
    return json({
      ok: true,
      service: "AZN AI",
      exchange: EXCHANGE,
      mode: MODE,
      database: "D1",
      realOrdersEnabled: false,
      withdrawalsEnabled: false,
      transfersEnabled: false
    }, 200, origin);
  }

  if (url.pathname === "/api/status") {
    const result = await bitpinGet("/api/v1/mkt/markets/");
    const w = await wallet(db);

    return json({
      ok: result.ok,
      service: "AZN AI",
      exchange: EXCHANGE,
      mode: MODE,
      marketDataConnected: result.ok,
      databaseConnected: true,
      initialBalanceToman: w.initial_balance_toman,
      realOrdersEnabled: false,
      withdrawalsEnabled: false,
      transfersEnabled: false,
      error: result.ok ? null : result.error
    }, result.ok ? 200 : result.status, origin);
  }

  if (url.pathname === "/api/paper/wallet" && request.method === "GET") {
    return json({
      ok: true,
      mode: MODE,
      wallet: await walletSummary(db)
    }, 200, origin);
  }

  if (url.pathname === "/api/paper/settings" && request.method === "GET") {
    return json({
      ok: true,
      settings: await settings(db)
    }, 200, origin);
  }

  if (url.pathname === "/api/paper/trades" && request.method === "GET") {
    const status = url.searchParams.get("status");
    const allowed = ["OPEN", "CLOSED", "CANCELLED"];

    let result;

    if (allowed.includes(status)) {
      result = await db.prepare(`
        SELECT * FROM paper_trades
        WHERE status = ?
        ORDER BY id DESC LIMIT 100
      `).bind(status).all();
    } else {
      result = await db.prepare(`
        SELECT * FROM paper_trades
        ORDER BY id DESC LIMIT 100
      `).all();
    }

    return json({ ok: true, trades: result.results || [] }, 200, origin);
  }

  if (url.pathname === "/api/paper/open" && request.method === "POST") {
    let body;

    try {
      body = await request.json();
    } catch {
      return json(fail("INVALID_JSON", "بدنه درخواست JSON معتبر نیست."), 400, origin);
    }

    const result = await openPaperTrade(db, body);

    return json(result, result.ok ? 200 : result.status || 400, origin);
  }

  if (url.pathname === "/api/paper/close" && request.method === "POST") {
    let body;

    try {
      body = await request.json();
    } catch {
      return json(fail("INVALID_JSON", "بدنه درخواست JSON معتبر نیست."), 400, origin);
    }

    const result = await closePaperTrade(
      db,
      Number(body.id),
      Number(body.price)
    );

    return json(result, result.ok ? 200 : result.status || 400, origin);
  }

  if (url.pathname === "/api/markets") {
    const quote = (url.searchParams.get("quote") || "IRT").toUpperCase();

    if (!["IRT", "USDT"].includes(quote)) {
      return json({ ok: false, error: "INVALID_QUOTE" }, 400, origin);
    }

    const result = await bitpinGet("/api/v1/mkt/markets/?page=1");

    if (!result.ok) return json(result, result.status, origin);

    const markets = extractList(result.data).filter(item => {
      const symbol = symbolOf(item);
      return symbol.endsWith("_" + quote) ||
             symbol.endsWith("/" + quote);
    });

    return json({
      ok: true,
      exchange: EXCHANGE,
      quote,
      count: markets.length,
      data: markets
    }, 200, origin);
  }

  if (url.pathname === "/api/analyze") {
    const base = (url.searchParams.get("base") || "").toUpperCase();
    const quote = (url.searchParams.get("quote") || "IRT").toUpperCase();
    const resolution = url.searchParams.get("resolution") || "1h";

    if (!/^[A-Z0-9]{2,15}$/.test(base) ||
        !["IRT", "USDT"].includes(quote) ||
        !TIMEFRAMES.includes(resolution)) {
      return json({ ok: false, error: "INVALID_PARAMETERS" }, 400, origin);
    }

    const result = await getCandles(base, quote, resolution);

    if (!result.ok) return json(result, result.status || 502, origin);

    const analysis = scoreAnalysis(result.closes);

    const saved = await db.prepare(`
      INSERT INTO paper_signals
      (symbol, timeframe, signal, score, indicators_json)
      VALUES (?, ?, ?, ?, ?)
    `).bind(
      base + "/" + quote,
      resolution,
      analysis.signal,
      analysis.score,
      JSON.stringify(analysis.indicators)
    ).run();

    return json({
      ok: true,
      service: "AZN AI",
      exchange: EXCHANGE,
      mode: MODE,
      symbol: base + "/" + quote,
      resolution,
      candles: result.closes.length,
      signal: analysis.signal,
      score: analysis.score,
      indicators: analysis.indicators,
      signalId: saved.meta.last_row_id,
      realOrdersEnabled: false
    }, 200, origin);
  }

  if (url.pathname === "/api/paper/signals" && request.method === "GET") {
    const result = await db.prepare(`
      SELECT * FROM paper_signals
      ORDER BY id DESC LIMIT 100
    `).all();

    return json({ ok: true, signals: result.results || [] }, 200, origin);
  }

  return json({
    ok: false,
    error: "NOT_FOUND",
    availableEndpoints: [
      "/health",
      "/api/status",
      "/api/markets?quote=IRT",
      "/api/analyze?base=BTC&quote=IRT&resolution=1h",
      "/api/paper/wallet",
      "/api/paper/trades",
      "/api/paper/trades?status=OPEN",
      "/api/paper/signals",
      "POST /api/paper/open",
      "POST /api/paper/close"
    ]
  }, 404, origin);
}

// --------------------------------------
// CLOUDFLARE WORKER
// --------------------------------------

export default {
  async fetch(request, env, ctx) {
    try {
      return await handle(request, env);
    } catch (error) {
      console.error("AZN AI Worker error:", error?.stack || error);

      return json({
        ok: false,
        error: "INTERNAL_ERROR",
        message: "خطای داخلی سرویس."
      }, 500);
    }
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async () => {
      const result = await bitpinGet("/api/v1/mkt/markets/?page=1");

      console.log(JSON.stringify({
        event: "scheduled_bitpin_market_check",
        ok: result.ok,
        timestamp: new Date().toISOString()
      }));
    })());
  }
};
