const BINANCE_FUTURES_REST_CANDIDATES = ["https://fapi.binance.com", "https://testnet.binancefuture.com"];
const BINANCE_WS_HOSTS = [
  "wss://fstream.binance.com/stream?streams=",
  "wss://fstream1.binance.com/stream?streams=",
  "wss://fstream2.binance.com/stream?streams="
];
let BINANCE_FUTURES_REST = BINANCE_FUTURES_REST_CANDIDATES[0];

const TIMEFRAMES = ["1m", "5m", "15m", "1h", "4h"];
const KLINE_LIMIT = 120;
const WHALE_NOTIONAL_THRESHOLD = 250000;

const state = {
  symbols: [],
  selectedSymbol: "BTCUSDT",
  cards: new Map(),
  data: new Map(),
  ws: null,
  wsHostIndex: 0,
  reconnectAttempt: 0,
  manualClose: false,
  lastTickerPrice: null,
  book: { bids: [], asks: [] },
  updateLock: false,
  lastBookTickTs: 0,
  renderTimer: null,
  boundarySyncTimer: null,
};

const pairSearch = document.getElementById("pairSearch");
const pairSelect = document.getElementById("pairSelect");
const refreshButton = document.getElementById("refreshButton");
const dashboard = document.getElementById("dashboard");
const template = document.getElementById("timeframeCardTemplate");
const connectionStatus = document.getElementById("connectionStatus");
const activePair = document.getElementById("activePair");
const lastUpdate = document.getElementById("lastUpdate");
const globalWhaleBuyList = document.getElementById("globalWhaleBuyList");
const globalWhaleSellList = document.getElementById("globalWhaleSellList");

const fmt = (v, d = 4) => (v == null || Number.isNaN(v) ? "-" : Number(v).toLocaleString("id-ID", { maximumFractionDigits: d }));
const now = () => new Date().toLocaleTimeString("id-ID");

async function fetchJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Gagal memuat ${url} (${r.status})`);
  return r.json();
}

async function chooseWorkingRestBase() {
  for (const base of BINANCE_FUTURES_REST_CANDIDATES) {
    try {
      const r = await fetch(`${base}/fapi/v1/ping`);
      if (r.ok) {
        BINANCE_FUTURES_REST = base;
        return;
      }
    } catch (_) {}
  }
  throw new Error("Endpoint Binance REST tidak bisa diakses.");
}

function createCards() {
  dashboard.innerHTML = "";
  state.cards.clear();
  state.data.clear();

  for (const tf of TIMEFRAMES) {
    const frag = template.content.cloneNode(true);
    const card = frag.querySelector(".card");
    card.dataset.tf = tf;
    card.querySelector(".tf-title").textContent = `⏰ Timeframe ${tf}`;
    dashboard.appendChild(frag);

    const mounted = dashboard.querySelector(`.card[data-tf="${tf}"]`);
    state.cards.set(tf, mounted);
    state.data.set(tf, {
      candles: [],
      liveCandle: null,
      analysis: null,
      whales: { bids: [], asks: [] },
      position: { status: "IDLE", signal: "TUNGGU", entry: null, tp: null, sl: null },
    });
  }
}

async function loadExchangeInfo() {
  const info = await fetchJson(`${BINANCE_FUTURES_REST}/fapi/v1/exchangeInfo`);
  const syms = info.symbols
    .filter((s) => s.contractType === "PERPETUAL" && s.status === "TRADING")
    .map((s) => s.symbol)
    .sort();

  state.symbols = syms;
  renderPairOptions(syms);

  if (!syms.includes(state.selectedSymbol)) state.selectedSymbol = syms[0] || "BTCUSDT";
  pairSelect.value = state.selectedSymbol;
  activePair.textContent = `📌 Pair Aktif: ${state.selectedSymbol}`;
}

function renderPairOptions(list) {
  pairSelect.innerHTML = "";
  list.forEach((s) => {
    const o = document.createElement("option");
    o.value = s;
    o.textContent = s;
    pairSelect.appendChild(o);
  });
}

function avg(a) {
  return a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
}
function ema(v, p) {
  if (v.length < p) return v[v.length - 1] || 0;
  const m = 2 / (p + 1);
  let out = avg(v.slice(0, p));
  for (let i = p; i < v.length; i++) out = (v[i] - out) * m + out;
  return out;
}
function detectTrend(c) {
  if (c.length < 30) return "Netral";
  const close = c.map((x) => x.close);
  const a = ema(close, 9);
  const b = ema(close, 21);
  if (a > b) return "Bullish";
  if (a < b) return "Bearish";
  return "Netral";
}
function detectSNR(c) {
  if (c.length < 20) return { support: null, resistance: null };
  const r = c.slice(-40);
  return { support: Math.min(...r.map((x) => x.low)), resistance: Math.max(...r.map((x) => x.high)) };
}
function distPct(a, b) {
  return !a || !b ? Infinity : Math.abs((a - b) / b) * 100;
}

function detectWhales(book, px) {
  const parse = (side, t) =>
    (side || [])
      .map(([p, q]) => ({ price: +p, qty: +q, notional: +p * +q, type: t }))
      .filter((x) => x.notional >= WHALE_NOTIONAL_THRESHOLD)
      .sort((a, b) => b.notional - a.notional);

  const bids = parse(book.bids, "BUY");
  const asks = parse(book.asks, "SELL");
  return {
    bids,
    asks,
    whaleBuyBelow: bids.find((x) => x.price < px) || null,
    whaleSellAbove: asks.find((x) => x.price > px) || null,
  };
}

function candidate(candles, book) {
  const currentPrice = state.lastTickerPrice ?? candles[candles.length - 1]?.close ?? null;
  if (!currentPrice)
    return {
      trend: "Netral",
      support: null,
      resistance: null,
      whale: { bids: [], asks: [] },
      signal: "TUNGGU",
      entry: null,
      tp: null,
      sl: null,
      confidence: 0,
      notes: "Data belum cukup.",
      currentPrice,
    };

  const trend = detectTrend(candles);
  const { support, resistance } = detectSNR(candles);
  const whale = detectWhales(book, currentPrice);
  const wBuy = whale.whaleBuyBelow;
  const wSell = whale.whaleSellAbove;

  const nearSell = wSell ? distPct(currentPrice, wSell.price) <= 0.35 : false;
  const nearBuy = wBuy ? distPct(currentPrice, wBuy.price) <= 0.35 : false;
  const rValid = resistance ? distPct(wSell?.price, resistance) <= 0.55 : false;
  const sValid = support ? distPct(wBuy?.price, support) <= 0.55 : false;

  let signal = "TUNGGU";
  let entry = null;
  let tp = null;
  let sl = null;
  let confidence = 0;
  let notes = "⏳ Tunggu Konfirmasi.";

  if (trend === "Bullish" && wSell && nearSell && rValid) {
    signal = "SHORT";
    entry = wSell.price;
    tp = support || currentPrice * 0.995;
    sl = wSell.price * 1.0035;
    confidence = 82;
    notes = "Trend bullish + whale SELL dekat resistance terkonfirmasi. Setup SHORT valid.";
  } else if (trend === "Bearish" && wBuy && nearBuy && sValid) {
    signal = "LONG";
    entry = wBuy.price;
    tp = resistance || currentPrice * 1.005;
    sl = wBuy.price * 0.9965;
    confidence = 83;
    notes = "Trend bearish + whale BUY dekat support terkonfirmasi. Setup LONG valid.";
  }

  return { trend, support, resistance, whale, signal, entry, tp, sl, confidence, notes, currentPrice };
}

function evalPosition(pos, candle, px) {
  if (!pos || pos.status !== "SIGNAL_ACTIVE") return pos;
  const hi = candle?.high ?? px;
  const lo = candle?.low ?? px;

  if (pos.signal === "LONG") {
    if (hi >= pos.tp) return { ...pos, status: "TP_HIT" };
    if (lo <= pos.sl) return { ...pos, status: "SL_HIT" };
  } else if (pos.signal === "SHORT") {
    if (lo <= pos.tp) return { ...pos, status: "TP_HIT" };
    if (hi >= pos.sl) return { ...pos, status: "SL_HIT" };
  }
  return pos;
}

function posLabel(p) {
  if (p.status === "SIGNAL_ACTIVE") return "🔵 POSISI AKTIF";
  if (p.status === "TP_HIT") return "🟢 TP HIT";
  if (p.status === "SL_HIT") return "🔴 SL HIT";
  return "🟡 TUNGGU";
}

function buildFinal(item) {
  const c = candidate(item.candles, state.book);
  const latest = item.candles[item.candles.length - 1];
  let pos = item.position;

  if (pos.status === "SIGNAL_ACTIVE") pos = evalPosition(pos, latest, c.currentPrice);
  else if (pos.status === "IDLE" && (c.signal === "LONG" || c.signal === "SHORT")) {
    pos = { status: "SIGNAL_ACTIVE", signal: c.signal, entry: c.entry, tp: c.tp, sl: c.sl };
  }

  item.position = pos;
  item.whales = { bids: c.whale.bids.slice(0, 3), asks: c.whale.asks.slice(0, 3) };

  let signal = "TUNGGU";
  let signalText = "⏳ Tunggu Konfirmasi";
  let notes = c.notes;
  let confidence = c.confidence;
  let entry = c.entry;
  let tp = c.tp;
  let sl = c.sl;

  if (pos.status === "SIGNAL_ACTIVE") {
    signal = pos.signal;
    signalText = signal === "LONG" ? "🟢 LONG" : "🔴 SHORT";
    entry = pos.entry;
    tp = pos.tp;
    sl = pos.sl;
    confidence = Math.max(80, c.confidence);
    notes = `Sinyal ${signal} terkunci. Monitoring sampai TP/SL tercapai.`;
  } else if (pos.status === "TP_HIT") {
    signalText = "✅ TP HIT";
    confidence = 100;
    notes = "Posisi selesai TP. Menunggu setup baru.";
  } else if (pos.status === "SL_HIT") {
    signalText = "🛑 SL HIT";
    confidence = 100;
    notes = "Posisi selesai SL. Menunggu setup baru.";
  }

  return {
    trend: c.trend,
    support: c.support,
    resistance: c.resistance,
    entry,
    tp,
    sl,
    signal,
    signalText,
    confidence,
    notes,
    currentPrice: c.currentPrice,
    positionLabel: posLabel(pos),
    whaleBids: item.whales.bids,
    whaleAsks: item.whales.asks,
  };
}

function getCandlesWithLiveTick(item) {
  const candles = item?.candles || [];
  if (!candles.length) return candles;

  const arr = candles.slice();
  const px = state.lastTickerPrice;
  if (!px) return arr;

  const baseLast = arr[arr.length - 1];
  const live = item.liveCandle || baseLast;

  const liveClose = px;
  const liveHigh = Math.max(live.high, liveClose, baseLast.high);
  const liveLow = Math.min(live.low, liveClose, baseLast.low);

  arr[arr.length - 1] = {
    ...baseLast,
    ...live,
    close: liveClose,
    high: liveHigh,
    low: liveLow,
  };

  return arr;
}

function drawCandles(canvas, item, a) {
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;

  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = "#0c1426";
  ctx.fillRect(0, 0, w, h);
  if (!item?.candles?.length) return;

  const d = getCandlesWithLiveTick(item).slice(-60);
  const highs = d.map((x) => x.high);
  const lows = d.map((x) => x.low);
  const max = Math.max(...highs);
  const min = Math.min(...lows);
  const pad = (max - min) * 0.08 || 1;
  const hi = max + pad;
  const lo = min - pad;
  const y = (p) => h - ((p - lo) / (hi - lo)) * (h - 16) - 8;

  const step = (w - 20) / d.length;
  const bw = Math.max(3, step * 0.55);

  d.forEach((c, i) => {
    const x = 10 + i * step + step / 2;
    const yh = y(c.high);
    const yl = y(c.low);
    const yo = y(c.open);
    const yc = y(c.close);
    const up = c.close >= c.open;

    ctx.strokeStyle = up ? "#18c47f" : "#ff5f6d";
    ctx.beginPath();
    ctx.moveTo(x, yh);
    ctx.lineTo(x, yl);
    ctx.stroke();

    ctx.fillStyle = up ? "rgba(24,196,127,0.9)" : "rgba(255,95,109,0.9)";
    ctx.fillRect(x - bw / 2, Math.min(yo, yc), bw, Math.max(1, Math.abs(yc - yo)));
  });

  const livePx = state.lastTickerPrice ?? a.currentPrice;
  if (livePx) {
    ctx.strokeStyle = "rgba(255,203,71,0.95)";
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(0, y(livePx));
    ctx.lineTo(w, y(livePx));
    ctx.stroke();

    ctx.setLineDash([]);
    ctx.fillStyle = "rgba(255,203,71,0.95)";
    ctx.font = "11px Segoe UI";
    ctx.fillText(`⚡ ${fmt(livePx, 5)}`, 8, Math.max(12, y(livePx) - 4));
  }

  if (a.support) {
    ctx.strokeStyle = "rgba(24,196,127,.8)";
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(0, y(a.support));
    ctx.lineTo(w, y(a.support));
    ctx.stroke();
  }
  if (a.resistance) {
    ctx.strokeStyle = "rgba(255,95,109,.8)";
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(0, y(a.resistance));
    ctx.lineTo(w, y(a.resistance));
    ctx.stroke();
  }
  ctx.setLineDash([]);
}

function renderGlobalWhales() {
  if (!globalWhaleBuyList || !globalWhaleSellList) return;

  globalWhaleBuyList.innerHTML = "";
  globalWhaleSellList.innerHTML = "";

  const bestBid = Number(state.book?.bids?.[0]?.[0] ?? 0);
  const bestAsk = Number(state.book?.asks?.[0]?.[0] ?? 0);
  const fallbackMid = bestBid && bestAsk ? (bestBid + bestAsk) / 2 : bestBid || bestAsk || 0;
  const px = state.lastTickerPrice || fallbackMid;
  const whales = detectWhales(state.book, px);
  const topBids = whales.bids.slice(0, 8);
  const topAsks = whales.asks.slice(0, 8);
  const row = (w) => `💧 ${fmt(w.price, 5)} | Qty ${fmt(w.qty, 3)} | Ntl ${fmt(w.notional, 0)}`;

  topBids.forEach((w) => {
    const li = document.createElement("li");
    li.textContent = row(w);
    globalWhaleBuyList.appendChild(li);
  });

  topAsks.forEach((w) => {
    const li = document.createElement("li");
    li.textContent = row(w);
    globalWhaleSellList.appendChild(li);
  });

  if (!topBids.length) {
    const li = document.createElement("li");
    li.textContent = "Belum ada whale BUY signifikan.";
    globalWhaleBuyList.appendChild(li);
  }

  if (!topAsks.length) {
    const li = document.createElement("li");
    li.textContent = "Belum ada whale SELL signifikan.";
    globalWhaleSellList.appendChild(li);
  }
}

function renderCard(tf) {
  const card = state.cards.get(tf);
  const item = state.data.get(tf);
  if (!card || !item) return;

  item.analysis = buildFinal(item);
  const a = item.analysis;

  const set = (k, v) => {
    const el = card.querySelector(`[data-field="${k}"]`);
    if (el) el.textContent = v;
  };

  card.querySelector(".price-badge").textContent = `💲 Harga: ${fmt(a.currentPrice, 5)}`;
  set("trend", a.trend);
  set("support", fmt(a.support, 5));
  set("resistance", fmt(a.resistance, 5));
  set("entry", fmt(a.entry, 5));
  set("tp", fmt(a.tp, 5));
  set("sl", fmt(a.sl, 5));
  set("confidence", `${a.confidence}%`);
  set("notes", a.notes);
  set("positionStatus", a.positionLabel);

  const se = card.querySelector('[data-field="signal"]');
  se.classList.remove("signal-long", "signal-short", "signal-wait");
  se.textContent = a.signalText;
  if (a.signal === "LONG") se.classList.add("signal-long");
  else if (a.signal === "SHORT") se.classList.add("signal-short");
  else se.classList.add("signal-wait");

  drawCandles(card.querySelector(".mini-chart"), item, a);
}

async function fetchKlines(symbol, interval) {
  const rows = await fetchJson(
    `${BINANCE_FUTURES_REST}/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=${KLINE_LIMIT}`
  );
  return rows.map((r) => ({
    openTime: r[0],
    open: +r[1],
    high: +r[2],
    low: +r[3],
    close: +r[4],
    volume: +r[5],
    closeTime: r[6],
  }));
}
async function fetchOrderBook(symbol) {
  return fetchJson(`${BINANCE_FUTURES_REST}/fapi/v1/depth?symbol=${symbol}&limit=100`);
}

async function initializeDataForSymbol(symbol) {
  connectionStatus.textContent = "🟡 Status: Sinkronisasi data awal...";
  await Promise.all(
    TIMEFRAMES.map(async (tf) => {
      const candles = await fetchKlines(symbol, tf);
      state.data.set(tf, {
        candles,
        liveCandle: candles[candles.length - 1] ? { ...candles[candles.length - 1] } : null,
        analysis: null,
        whales: { bids: [], asks: [] },
        position: { status: "IDLE", signal: "TUNGGU", entry: null, tp: null, sl: null },
      });
    })
  );
  state.book = await fetchOrderBook(symbol);
  TIMEFRAMES.forEach(renderCard);
  renderGlobalWhales();
  lastUpdate.textContent = `⏱️ Update Terakhir: ${now()}`;
}

function closeWs() {
  state.manualClose = true;
  if (state.ws) {
    state.ws.onopen = null;
    state.ws.onmessage = null;
    state.ws.onerror = null;
    state.ws.onclose = null;
    state.ws.close();
  }
  state.ws = null;
}

function buildCombinedStreamUrl(symbol, hostPrefix) {
  const s = symbol.toLowerCase();
  const streams = [`${s}@bookTicker`, ...TIMEFRAMES.map((tf) => `${s}@kline_${tf}`)].join("/");
  return `${hostPrefix}${streams}`;
}

function connectWebSocket(symbol) {
  closeWs();
  state.manualClose = false;

  const host = BINANCE_WS_HOSTS[state.wsHostIndex];
  const url = buildCombinedStreamUrl(symbol, host);
  connectionStatus.textContent = `🟡 Status: Menghubungkan realtime Binance (${state.wsHostIndex + 1}/${BINANCE_WS_HOSTS.length})...`;

  const ws = new WebSocket(url);
  state.ws = ws;

  ws.onopen = () => {
    state.reconnectAttempt = 0;
    connectionStatus.textContent = "🟢 Live Binance Realtime";
  };

  ws.onmessage = async (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      const data = payload.data || payload; // combined stream / normal stream

      if (data.e === "bookTicker") {
        state.lastTickerPrice = (+data.b + +data.a) / 2;
        state.lastBookTickTs = Date.now();
      }

      if (data.e === "kline") {
        const tf = data.k.i;
        const item = state.data.get(tf);
        if (item) {
          const c = {
            openTime: data.k.t,
            open: +data.k.o,
            high: +data.k.h,
            low: +data.k.l,
            close: +data.k.c,
            volume: +data.k.v,
            closeTime: data.k.T,
          };

          const arr = item.candles || [];
          if (arr.length && arr[arr.length - 1].openTime === c.openTime) {
            arr[arr.length - 1] = c;
          } else {
            arr.push(c);
            if (arr.length > KLINE_LIMIT) arr.shift();
          }

          item.candles = arr;
          item.liveCandle = { ...c };
          state.data.set(tf, item);
        }
      }

      if (!state.updateLock) {
        state.updateLock = true;
        setTimeout(async () => {
          try {
            state.book = await fetchOrderBook(state.selectedSymbol);
            TIMEFRAMES.forEach(renderCard);
            renderGlobalWhales();
            lastUpdate.textContent = `⏱️ Update Terakhir: ${now()}`;
          } catch (_) {
          } finally {
            state.updateLock = false;
          }
        }, 400);
      }
    } catch (_) {}
  };

  ws.onerror = () => {
    connectionStatus.textContent = "🔴 Koneksi Binance gagal (ws error)";
  };

  ws.onclose = () => {
    if (state.manualClose) return;

    connectionStatus.textContent = "🟠 Reconnect Binance...";
    state.reconnectAttempt += 1;

    if (state.reconnectAttempt % 2 === 0) {
      state.wsHostIndex = (state.wsHostIndex + 1) % BINANCE_WS_HOSTS.length;
    }

    const delay = Math.min(10000, 1000 * Math.pow(2, Math.min(4, state.reconnectAttempt)));
    setTimeout(() => {
      if (state.selectedSymbol) connectWebSocket(state.selectedSymbol);
    }, delay);
  };
}

async function switchSymbol(symbol) {
  state.selectedSymbol = symbol;
  activePair.textContent = `📌 Pair Aktif: ${symbol}`;
  await initializeDataForSymbol(symbol);
  connectWebSocket(symbol);
}

function attachEvents() {
  pairSearch.addEventListener("input", () => {
    const q = pairSearch.value.trim().toUpperCase();
    const list = q ? state.symbols.filter((s) => s.includes(q)) : state.symbols;
    renderPairOptions(list);
    if (list.length) pairSelect.value = list[0];
  });

  pairSelect.addEventListener("change", async () => {
    const s = pairSelect.value;
    if (!s || s === state.selectedSymbol) return;
    await switchSymbol(s);
  });

  refreshButton.addEventListener("click", async () => {
    await switchSymbol(state.selectedSymbol);
  });
}

async function syncBoundaryCandles() {
  try {
    for (const tf of TIMEFRAMES) {
      const item = state.data.get(tf);
      if (!item) continue;
      const rows = await fetchKlines(state.selectedSymbol, tf);
      const newest = rows[rows.length - 1];
      const arr = item.candles || [];

      if (!arr.length) {
        item.candles = rows;
        item.liveCandle = newest ? { ...newest } : null;
      } else {
        const last = arr[arr.length - 1];
        if (!last || last.openTime !== newest.openTime) {
          arr.push(newest);
          if (arr.length > KLINE_LIMIT) arr.shift();
          item.candles = arr;
        } else {
          arr[arr.length - 1] = newest;
          item.candles = arr;
        }
        item.liveCandle = newest ? { ...newest } : item.liveCandle;
      }
      state.data.set(tf, item);
    }
  } catch (_) {}
}

function startBoundarySyncLoop() {
  if (state.boundarySyncTimer) clearInterval(state.boundarySyncTimer);
  state.boundarySyncTimer = setInterval(() => {
    syncBoundaryCandles();
  }, 12000);
}

function startRenderLoop() {
  if (state.renderTimer) clearInterval(state.renderTimer);
  state.renderTimer = setInterval(() => {
    if (!state.cards.size) return;
    TIMEFRAMES.forEach((tf) => renderCard(tf));
    renderGlobalWhales();
    lastUpdate.textContent = `⏱️ Update Terakhir: ${now()}`;
  }, 220);
}

async function init() {
  createCards();
  attachEvents();
  await chooseWorkingRestBase();
  await loadExchangeInfo();
  await switchSymbol(state.selectedSymbol);
  startRenderLoop();
  startBoundarySyncLoop();
}

init().catch((e) => {
  connectionStatus.textContent = "🔴 Status: Gagal inisialisasi";
  console.error(e);
});
