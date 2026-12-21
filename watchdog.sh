#!/bin/bash
# Watchdog Drive Uyee: pastikan app (3002) + relay Rust + tunnel-client Pages hidup.
# Dijalankan cron tiap 5 menit. /srv & /etc TIDAK persisten di VM ini,
# jadi semua state di ~/workspace (persisten) — JANGAN pindah ke /srv.
# Jalur utama: relay WebSocket Rust (cepat, ~1 dtk). Jalur cadangan: tunnel
# D1 Pages (lambat, ~2,5 dtk) — TETAP jalan supaya [[path]].js bisa fallback.
APP_DIR="$HOME/workspace/drive-uyee"
RELAY_BIN="$HOME/workspace/drive-uyee-relay/client/target/release/relay-client"
RELAY_WS_URL="wss://drive-uyee-relay.maxluno47.workers.dev/__relay/ws"
LOG="$APP_DIR/watchdog.log"  # persisten: /tmp terhapus tiap VM diganti

# --- app ---
# Cek robust: proses node yang cmdline-nya memuat path absolut server.js
# Drive ini. Pola lama pgrep -f "[d]rive-uyee/server.js" false-positive
# bila cmdline pemanggil (mis. perintah diagnostik) mengandung teks itu,
# sehingga app yang mati tidak pernah di-start ulang. Proses node
# server.js milik WA panel/Status Hub tidak cocok (path berbeda).
app_alive() {
  # comm proses node adalah "MainThread" (bukan "node"), jadi pgrep -x
  # tidak bisa dipakai; periksa cmdline semua proses: argv0 harus node
  # dan argumennya memuat path absolut server.js Drive ini. Shell
  # diagnostik yang cmdline-nya mengandung teks itu argv0-nya bash,
  # jadi tidak false-positive.
  local proc cmd argv0
  for proc in /proc/[0-9]*/cmdline; do
    cmd=$(tr '\0' ' ' < "$proc" 2>/dev/null) || continue
    argv0=${cmd%% *}
    case "$argv0" in
      node|*/node)
        case "$cmd" in
          *"$APP_DIR/server.js"*) return 0 ;;
        esac
        ;;
    esac
  done
  # Cadangan: port 3002 benar-benar melayani status app.
  [ "$(curl -s -m 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:3002/api/settings/status 2>/dev/null)" = "200" ]
}
if ! app_alive; then
  if ! ss -ltn 2>/dev/null | grep -q ':3002 '; then
    cd "$APP_DIR" || exit 1
    (setsid nohup node start.js >>/tmp/drive-uyee.log 2>&1 < /dev/null &)
    echo "$(date -u +%FT%TZ) watchdog: app di-start ulang" >> "$LOG"
  fi
fi

# --- tunnel client (Pages polling -> 127.0.0.1:3002) ---
start_tunnel_client() {
  cd "$HOME/workspace/Hermuse" || exit 1
  # Proxy egress: pakai env cron bila ada, fallback file simpanan.
  if [ -z "${HTTPS_PROXY:-}" ] && [ -f "$APP_DIR/.proxy-env" ]; then
    set -a; . "$APP_DIR/.proxy-env"; set +a
  fi
  # TUNNEL_POLL_MS=3000: poll idle maks ±28,8 ribu/hari (kuota Workers free
  # 100 ribu/hari; 400 ms lama = ±216 ribu/hari, biang kuota habis 2026-12-15).
  (setsid nohup env TUNNEL_BASE_URL=https://drive-uyee-tunnel.pages.dev TUNNEL_LOCAL=http://127.0.0.1:3002 TUNNEL_KEY_FILE="$HOME/.tunnel-key" TUNNEL_POLL_MS=3000 NODE_USE_ENV_PROXY=1 node tunnel-client.mjs >>/tmp/drive-tunnel-client.log 2>&1 < /dev/null &)
}

if ! pgrep -f "[t]unnel-client.mjs" >/dev/null 2>&1; then
  start_tunnel_client
  echo "$(date -u +%FT%TZ) watchdog: tunnel-client di-start ulang" >> "$LOG"
  sleep 5
fi

# --- relay client Rust (WebSocket persisten -> Worker drive-uyee-relay) ---
start_relay_client() {
  # Proxy egress: pakai env cron bila ada, fallback file simpanan.
  if [ -z "${HTTPS_PROXY:-}" ] && [ -f "$APP_DIR/.proxy-env" ]; then
    set -a; . "$APP_DIR/.proxy-env"; set +a
  fi
  (setsid nohup env RELAY_WS_URL="$RELAY_WS_URL" TUNNEL_KEY_FILE="$HOME/.tunnel-key" RELAY_LOCAL=http://127.0.0.1:3002 "$RELAY_BIN" >>/tmp/relay-client.log 2>&1 < /dev/null &)
}

if ! pgrep -f "[r]elay-client$" >/dev/null 2>&1; then
  start_relay_client
  echo "$(date -u +%FT%TZ) watchdog: relay-client di-start ulang" >> "$LOG"
  sleep 5
fi

# --- public health check: proses hidup belum tentu polling jalan ---
# (14:47 WIB: client pid 2105 hidup tapi poll loop hang diam-diam -> publik 504.)
# Coba 2x dulu (tunnel kadang lambat sesaat); bila tetap bukan 200, restart tunnel-client sekali.
PUB_OK=0
for _try in 1 2; do
  if [ "$(curl -s -m 25 -o /dev/null -w '%{http_code}' https://drive-uyee-tunnel.pages.dev/ 2>/dev/null)" = "200" ]; then PUB_OK=1; break; fi
  sleep 3
done
if [ "$PUB_OK" = "0" ]; then
  # JANGAN bunuh relay-client di sini: publik lambat biasanya karena
  # relay sedang jenuh transfer besar, dan membunuhnya mengubah lambat
  # menjadi 502 untuk semua request yang sedang jalan (teramati
  # 2026-12-21). Relay-client reconnect sendiri bila WS-nya mati, dan
  # prosesnya yang mati sudah ditangani bagian relay di atas. Yang
  # di-restart hanya tunnel-client (poll loop-nya pernah hang diam).
  echo "$(date -u +%FT%TZ) watchdog: publik tidak 200 (2x coba), restart tunnel-client saja" >> "$LOG"
  pkill -f "[t]unnel-client.mjs" 2>/dev/null
  sleep 2
  start_tunnel_client
  echo "$(date -u +%FT%TZ) watchdog: tunnel-client di-start ulang (public check)" >> "$LOG"
  sleep 5
  curl -s -m 25 -o /dev/null https://drive-uyee-tunnel.pages.dev/ || echo "$(date -u +%FT%TZ) watchdog: publik MASIH tidak 200 setelah restart tunnel" >> "$LOG"
fi
