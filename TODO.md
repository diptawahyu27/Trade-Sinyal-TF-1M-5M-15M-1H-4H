# TODO - Crypto Futures Signal Website (Bahasa Indonesia)

- [x] Buat `index.html` (struktur dashboard, pencarian pair, 5 panel timeframe, panel analisis lengkap)
- [x] Buat `styles.css` (dark mode modern, minimalis, responsif)
- [x] Buat `app.js`:
  - [x] Integrasi Binance Futures Exchange Info API (daftar pair + pencarian)
  - [x] Integrasi Binance Kline API (data awal tiap timeframe)
  - [x] Integrasi Binance Order Book API (deteksi whale cluster)
  - [x] Integrasi Binance WebSocket (update realtime mark price / miniTicker)
  - [x] Analisis independen per timeframe (trend + SNR + whale + validasi sinyal)
  - [x] Render mini chart sederhana per timeframe
  - [x] Render panel analisis lengkap (Trend, Whale, S/R, Entry, TP, SL, Signal, Confidence, Analisis)
- [x] Uji final ringan (pastikan UI berbahasa Indonesia dan logika tidak random)
