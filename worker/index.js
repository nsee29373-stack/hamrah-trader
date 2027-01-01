
const API_BASE = "https://api.bitpin.org";
const INITIAL_BALANCE = 1000000;
const FEE_RATE = 0.001;
const MAX_OPEN_TRADES = 3;
const MAX_ALLOCATION = 0.10;

const SCAN_SYMBOLS = ["BTC", "ETH", "SOL", "XRP", "DOGE"];
const SCAN_RESOLUTION = "1h";

function json(data, status = 200, origin = "*") {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "Content-Type, Authorization"
    }
  });
}

function fail(error, message, status = 400) {
  return { ok: false, error, message, status };
}

async function bitpin(path) {
  try {
    const r = await fetch(API_BASE + path, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15000)
    });
    const data = await r.json();

    if (!r.ok) {
      return { ok: false, status: 502, error: "BITPIN_API_ERROR" };
    }

    return { ok: true, data };
  } catch {
    return { ok: false, status: 502, error: "BITPIN_CONNECTION_ERROR" };
  }
}

function listOf(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.results)) return data.results;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.data?.results)) return data.data.results;
  return [];
}

async function init(db) {
  await db.batch([
    db.prepare(`
      INSERT OR IGNORE INTO paper_wallet
      (id, initial_balance_toman, cash_balance_toman)
      VALUES (1, ?, ?)
    `).bind(INITIAL_BALANCE, INITIAL_BALANCE),

    db.prepare(`
      INSERT OR IGNORE INTO paper_settings (id)
      VALUES (1)
    `)
  ]);
}

async function walletSummary(db) {
  await init(db);

  const w = await db.prepare(
    "SELECT * FROM paper_wallet WHERE id=1"
  ).first();

  const o = await db.prepare(`
    SELECT COUNT(*) AS count,
    COALESCE(SUM(entry_value_toman + entry_fee_toman),0) AS invested
    FROM paper_trades WHERE status='OPEN'
  `).first();

  const c = await db.prepare(`
    SELECT COUNT(*) AS count,
    COALESCE(SUM(realized_pnl_toman),0) AS pnl
    FROM paper_trades WHERE status='CLOSED'
  `).first();

  return {
    initialBalanceToman: w.initial_balance_toman,
    cashBalanceToman: w.cash_balance_toman,
    realizedPnlToman: w.realized_pnl_toman,
    openTrades: o.count,
    investedToman: o.invested,
    closedTrades: c.count,
    totalRealizedPnlToman: c.pnl,
    equityToman: w.cash_balance_toman + o.invested
  };
}

function ema(values, period) {
  if (values.length < period) return null;

  const k = 2 / (period + 1);
  let v = values[0];

  for (let i = 1; i < values.length; i++) {
    v = values[i] * k + v * (1 - k);
  }

  return v;
}

function rsi(values, period = 14) {
  if (values.length < period + 1) return null;

  let gains = 0;
  let losses = 0;

  for (let i = values.length - period; i < values.length; i++) {
    const d = values[i] - values[i - 1];

    if (d > 0) gains += d;
    else losses -= d;
  }

  if (losses === 0) return 100;
  if (gains === 0) return 0;

  return 100 - 100 / (1 + gains / losses);
}

function analyze(closes) {
  const fast = ema(closes.slice(-60), 9);
  const slow = ema(closes.slice(-100), 21);
  const strength = rsi(closes, 14);

  if (fast === null || slow === null || strength === null) {
    return {
      signal: "WAIT",
      score: 0,
      indicators: {
        ema9: fast,
        ema21: slow,
        rsi14: strength
      }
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

  if (buy >= 65 && buy > sell) signal = "BUY";
  if (sell >= 65 && sell > buy) signal = "SELL";

  return {
    signal,
    score: Math.min(100, Math.max(buy, sell)),
    indicators: {
      ema9: fast,
      ema21: slow,
      rsi14: strength
    }
  };
}

async function getCandles(base, resolution) {
  const now = Math.floor(Date.now() / 1000);

  const q = new URLSearchParams({
    symbol: base + "_IRT",
    res: resolution,
    from: String(now - 7 * 86400),
    to: String(now)
  });

  const result = await bitpin(
    "/api/v1/mkt/candles/?" + q
  );

  if (!result.ok) return result;

  const closes = listOf(result.data).map(row =>
    Number(
      Array.isArray(row)
        ? row[4]
        : row?.close ?? row?.c ?? row?.closing_price
    )
  ).filter(x => Number.isFinite(x) && x > 0);

  return { ok: true, closes };
}

/*
 * Automatic market scanner.
 * It only analyzes markets and stores signals.
 * It NEVER opens trades or sends real orders.
 */
async function scanMarkets(db) {
  const results = [];

  for (const base of SCAN_SYMBOLS) {
    const symbol = base + "/IRT";

    try {
      const candleResult = await getCandles(
        base,
        SCAN_RESOLUTION
      );

      if (!candleResult.ok) {
        results.push({
          symbol,
          ok: false,
          error: candleResult.error
        });
        continue;
      }

      const closes = candleResult.closes;

      if (closes.length < 100) {
        results.push({
          symbol,
          ok: false,
          error: "NOT_ENOUGH_CANDLES",
          candles: closes.length
        });
        continue;
      }

      const analysis = analyze(closes);

      const saved = await db.prepare(`
        INSERT INTO paper_signals
        (symbol, timeframe, signal, score, indicators_json)
        VALUES (?, ?, ?, ?, ?)
      `).bind(
        symbol,
        SCAN_RESOLUTION,
        analysis.signal,
        analysis.score,
        JSON.stringify(analysis.indicators)
      ).run();

      results.push({
        symbol,
        ok: true,
        signal: analysis.signal,
        score: analysis.score,
        candles: closes.length,
        signalId: saved.meta?.last_row_id ?? null
      });

    } catch (error) {
      console.error("SCAN_SYMBOL_ERROR", symbol, error?.stack || error);

      results.push({
        symbol,
        ok: false,
        error: "SCAN_PROCESSING_ERROR"
      });
    }
  }

  const successful = results.filter(x => x.ok).length;

  console.log(JSON.stringify({
    event: "automatic_market_scan",
    mode: "PAPER_ONLY",
    resolution: SCAN_RESOLUTION,
    total: SCAN_SYMBOLS.length,
    successful,
    failed: SCAN_SYMBOLS.length - successful,
    results,
    timestamp: new Date().toISOString()
  }));

  return {
    ok: successful > 0,
    total: SCAN_SYMBOLS.length,
    successful,
    failed: SCAN_SYMBOLS.length - successful,
    results
  };
}

async function openTrade(db, body) {
  const symbol = String(body.symbol || "").toUpperCase();
  const quantity = Number(body.quantity);
  const price = Number(body.price);
  const score = Number(body.score);

  if (!/^[A-Z0-9]{2,15}\/IRT$/.test(symbol)) {
    return fail(
      "INVALID_SYMBOL",
      "فعلاً فقط بازارهای IRT مجاز هستند."
    );
  }

  if (
    !Number.isFinite(quantity) || quantity <= 0 ||
    !Number.isFinite(price) || price <= 0
  ) {
    return fail(
      "INVALID_AMOUNT",
      "مقدار یا قیمت معتبر نیست."
    );
  }

  if (
    !Number.isInteger(score) ||
    score < 65 ||
    score > 100
  ) {
    return fail(
      "LOW_SCORE",
      "امتیاز سیگنال باید بین ۶۵ تا ۱۰۰ باشد."
    );
  }

  await init(db);

  const s = await db.prepare(
    "SELECT * FROM paper_settings WHERE id=1"
  ).first();

  if (!s || Number(s.trading_enabled) !== 1) {
    return fail(
      "PAPER_TRADING_DISABLED",
      "معاملات آزمایشی در تنظیمات دیتابیس غیرفعال هستند.",
      403
    );
  }

  const w = await db.prepare(
    "SELECT * FROM paper_wallet WHERE id=1"
  ).first();

  const open = await db.prepare(`
    SELECT COUNT(*) AS count
    FROM paper_trades
    WHERE status='OPEN'
  `).first();

  if (
    open.count >=
    Math.min(Number(s.max_open_trades), MAX_OPEN_TRADES)
  ) {
    return fail(
      "MAX_OPEN_TRADES",
      "حداکثر تعداد معاملات باز تکمیل شده است."
    );
  }

  const duplicate = await db.prepare(`
    SELECT id FROM paper_trades
    WHERE symbol=? AND status='OPEN'
  `).bind(symbol).first();

  if (duplicate) {
    return fail(
      "DUPLICATE_TRADE",
      "برای این نماد معامله بازی وجود دارد."
    );
  }

  // Bitpin IRT prices are Rial; wallet values are Toman.
  const priceToman = price / 10;
  const value = quantity * priceToman;
  const fee = value * FEE_RATE;
  const total = value + fee;
  const allocationLimit = w.cash_balance_toman * MAX_ALLOCATION;

  if (total > allocationLimit) {
    return fail(
      "ALLOCATION_LIMIT",
      "مبلغ معامله از سقف ۱۰ درصد موجودی نقدی بیشتر است."
    );
  }

  if (total > w.cash_balance_toman) {
    return fail(
      "INSUFFICIENT_BALANCE",
      "موجودی مجازی کافی نیست."
    );
  }

  const result = await db.batch([
    db.prepare(`
      UPDATE paper_wallet
      SET cash_balance_toman=cash_balance_toman-?,
          updated_at=CURRENT_TIMESTAMP
      WHERE id=1 AND cash_balance_toman>=?
    `).bind(total, total),

    db.prepare(`
      INSERT INTO paper_trades
      (symbol,side,status,quantity,entry_price,entry_value_toman,
       entry_fee_toman,strategy,signal_score)
      VALUES (?,'BUY','OPEN',?,?,?,?, 'EMA_RSI_SCORE',?)
    `).bind(
      symbol,
      quantity,
      priceToman,
      value,
      fee,
      score
    )
  ]);

  if (!result?.[0]?.meta?.changes) {
    return fail(
      "BALANCE_UPDATE_FAILED",
      "تغییر موجودی انجام نشد.",
      409
    );
  }

  return {
    ok: true,
    mode: "PAPER_ONLY",
    message: "معامله مجازی ثبت شد.",
    symbol,
    quantity,
    entryPriceToman: priceToman,
    valueToman: value,
    feeToman: fee,
    totalReservedToman: total,
    realOrderSent: false
  };
}

async function closeTrade(db, id, price) {
  if (
    !Number.isInteger(id) || id <= 0 ||
    !Number.isFinite(price) || price <= 0
  ) {
    return fail(
      "INVALID_PARAMETERS",
      "شناسه یا قیمت نامعتبر است."
    );
  }

  const trade = await db.prepare(`
    SELECT * FROM paper_trades
    WHERE id=? AND status='OPEN'
  `).bind(id).first();

  if (!trade) {
    return fail(
      "TRADE_NOT_FOUND",
      "معامله باز پیدا نشد.",
      404
    );
  }

  const priceToman = price / 10;
  const proceeds = trade.quantity * priceToman;
  const exitFee = proceeds * FEE_RATE;

  const pnl = proceeds - exitFee -
    trade.entry_value_toman -
    trade.entry_fee_toman;

  const returned = proceeds - exitFee;

  const result = await db.batch([
    db.prepare(`
      UPDATE paper_trades
      SET status='CLOSED',
          exit_price=?,
          exit_value_toman=?,
          exit_fee_toman=?,
          realized_pnl_toman=?,
          closed_at=CURRENT_TIMESTAMP
      WHERE id=? AND status='OPEN'
    `).bind(
      priceToman,
      proceeds,
      exitFee,
      pnl,
      id
    ),

    db.prepare(`
      UPDATE paper_wallet
      SET cash_balance_toman=cash_balance_toman+?,
          realized_pnl_toman=realized_pnl_toman+?,
          updated_at=CURRENT_TIMESTAMP
      WHERE id=1 AND EXISTS (
        SELECT 1 FROM paper_trades
        WHERE id=? AND status='CLOSED'
      )
    `).bind(returned, pnl, id)
  ]);

  if (!result?.[0]?.meta?.changes) {
    return fail(
      "CLOSE_FAILED",
      "بستن معامله انجام نشد.",
      409
    );
  }

  return {
    ok: true,
    mode: "PAPER_ONLY",
    tradeId: id,
    proceedsToman: proceeds,
    exitFeeToman: exitFee,
    realizedPnlToman: pnl,
    realOrderSent: false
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
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "Content-Type, Authorization"
      }
    });
  }

  if (
    request.method !== "GET" &&
    request.method !== "POST"
  ) {
    return json(
      { ok: false, error: "METHOD_NOT_ALLOWED" },
      405,
      origin
    );
  }

  const db = env.DB;

  if (!db) {
    return json(
      { ok: false, error: "D1_NOT_CONFIGURED" },
      500,
      origin
    );
  }

  const path = url.pathname;

  if (path === "/" || path === "/health") {
    return json({
      ok: true,
      service: "AZN AI",
      exchange: "BITPIN",
      mode: "PAPER_ONLY",
      database: "D1",
      automaticScanner: true,
      scanInterval: "5 minutes",
      realOrdersEnabled: false,
      withdrawalsEnabled: false,
      transfersEnabled: false
    }, 200, origin);
  }

  if (request.method === "POST") {
    const token = env.PAPER_API_TOKEN;
    const auth = request.headers.get("Authorization") || "";

    if (!token || auth !== "Bearer " + token) {
      return json({
        ok: false,
        error: "UNAUTHORIZED",
        message: "توکن دسترسی معتبر نیست."
      }, 401, origin);
    }
  }

  if (path === "/api/status") {
    const market = await bitpin("/api/v1/mkt/markets/");

    await init(db);

    const w = await db.prepare(
      "SELECT initial_balance_toman FROM paper_wallet WHERE id=1"
    ).first();

    return json({
      ok: market.ok,
      service: "AZN AI",
      exchange: "BITPIN",
      mode: "PAPER_ONLY",
      marketDataConnected: market.ok,
      databaseConnected: true,
      initialBalanceToman: w.initial_balance_toman,
      automaticScannerConfigured: true,
      realOrdersEnabled: false,
      error: market.ok ? null : market.error
    }, 200, origin);
  }

  if (
    path === "/api/paper/wallet" &&
    request.method === "GET"
  ) {
    return json({
      ok: true,
      mode: "PAPER_ONLY",
      wallet: await walletSummary(db)
    }, 200, origin);
  }

  if (
    path === "/api/paper/settings" &&
    request.method === "GET"
  ) {
    await init(db);

    const settings = await db.prepare(
      "SELECT * FROM paper_settings WHERE id=1"
    ).first();

    return json({
      ok: true,
      settings
    }, 200, origin);
  }

  if (
    path === "/api/paper/trades" &&
    request.method === "GET"
  ) {
    const status = url.searchParams.get("status");
    let result;

    if (["OPEN", "CLOSED", "CANCELLED"].includes(status)) {
      result = await db.prepare(`
        SELECT * FROM paper_trades
        WHERE status=?
        ORDER BY id DESC
        LIMIT 100
      `).bind(status).all();
    } else {
      result = await db.prepare(`
        SELECT * FROM paper_trades
        ORDER BY id DESC
        LIMIT 100
      `).all();
    }

    return json({
      ok: true,
      trades: result.results || []
    }, 200, origin);
  }

  if (
    path === "/api/paper/signals" &&
    request.method === "GET"
  ) {
    const result = await db.prepare(`
      SELECT * FROM paper_signals
      ORDER BY id DESC
      LIMIT 100
    `).all();

    return json({
      ok: true,
      signals: result.results || []
    }, 200, origin);
  }

  if (
    path === "/api/paper/open" &&
    request.method === "POST"
  ) {
    let body;

    try {
      body = await request.json();
    } catch {
      return json(
        fail("INVALID_JSON", "JSON معتبر نیست."),
        400,
        origin
      );
    }

    const result = await openTrade(db, body);

    return json(
      result,
      result.ok ? 200 : result.status || 400,
      origin
    );
  }

  if (
    path === "/api/paper/close" &&
    request.method === "POST"
  ) {
    let body;

    try {
      body = await request.json();
    } catch {
      return json(
        fail("INVALID_JSON", "JSON معتبر نیست."),
        400,
        origin
      );
    }

    const result = await closeTrade(
      db,
      Number(body.id),
      Number(body.price)
    );

    return json(
      result,
      result.ok ? 200 : result.status || 400,
      origin
    );
  }

  if (
    path === "/api/markets" &&
    request.method === "GET"
  ) {
    const result = await bitpin(
      "/api/v1/mkt/markets/?page=1"
    );

    if (!result.ok) {
      return json(result, 502, origin);
    }

    const markets = listOf(result.data).filter(item => {
      const symbol = String(
        item?.code || item?.symbol || item?.name || ""
      ).toUpperCase();

      return (
        symbol.endsWith("_IRT") ||
        symbol.endsWith("/IRT")
      );
    });

    return json({
      ok: true,
      exchange: "BITPIN",
      quote: "IRT",
      count: markets.length,
      data: markets
    }, 200, origin);
  }

  if (
    path === "/api/analyze" &&
    request.method === "GET"
  ) {
    const base = (
      url.searchParams.get("base") || ""
    ).toUpperCase();

    const resolution =
      url.searchParams.get("resolution") || "1h";

    const allowed = [
      "1m", "5m", "15m", "30m",
      "1h", "3h", "4h", "6h", "1d", "1w"
    ];

    if (
      !/^[A-Z0-9]{2,15}$/.test(base) ||
      !allowed.includes(resolution)
    ) {
      return json(
        fail(
          "INVALID_PARAMETERS",
          "پارامترها معتبر نیستند."
        ),
        400,
        origin
      );
    }

    const candleResult = await getCandles(
      base,
      resolution
    );

    if (!candleResult.ok) {
      return json(candleResult, 502, origin);
    }

    const closes = candleResult.closes;
    const a = analyze(closes);

    const saved = await db.prepare(`
      INSERT INTO paper_signals
      (symbol,timeframe,signal,score,indicators_json)
      VALUES (?,?,?,?,?)
    `).bind(
      base + "/IRT",
      resolution,
      a.signal,
      a.score,
      JSON.stringify(a.indicators)
    ).run();

    return json({
      ok: true,
      service: "AZN AI",
      exchange: "BITPIN",
      mode: "PAPER_ONLY",
      symbol: base + "/IRT",
      resolution,
      candles: closes.length,
      signal: a.signal,
      score: a.score,
      indicators: a.indicators,
      signalId: saved.meta?.last_row_id ?? null,
      realOrdersEnabled: false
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
        "AZN AI error:",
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
      try {
        if (!env.DB) {
          throw new Error("D1_NOT_CONFIGURED");
        }

        await init(env.DB);

        const result = await scanMarkets(env.DB);

        console.log(JSON.stringify({
          event: "automatic_scan_finished",
          mode: "PAPER_ONLY",
          result,
          realOrdersEnabled: false,
          timestamp: new Date().toISOString()
        }));

      } catch (error) {
        console.error(
          "AUTOMATIC_SCAN_FAILED",
          error?.stack || error
        );
      }
    })());
  }
};
