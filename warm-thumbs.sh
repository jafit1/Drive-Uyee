#!/bin/bash
# warm-thumbs.sh — generate/cache thumbnail untuk SEMUA file Drive.
# Idempotent: file yang sudah punya thumb di disk dilewati. Aman diulang.
# Dijalankan di background; progres di warm-thumbs.log. Tahan restart karena
# tiap eksekusi hanya mengerjakan yang belum ber-thumb.
set -u
APP_DIR="$HOME/workspace/drive-uyee"
KEY=$(grep '^DRIVE_API_KEY=' "$APP_DIR/.env" | cut -d= -f2-)
LOG="$APP_DIR/warm-thumbs.log"
cd "$APP_DIR" || exit 1

curl -s -m 6 -o /dev/null -w "%{http_code}" "http://127.0.0.1:3002/api/settings/status" | grep -q 200 || {
  echo "$(date -u +%FT%TZ) warm batal: app tidak 200" >> "$LOG"; exit 1; }

curl -s -m 60 "http://127.0.0.1:3002/api/files?api_key=$KEY&limit=1000" -o /tmp/warm-files.json || exit 1
python3 -c "
import json
d = json.load(open('/tmp/warm-files.json'))
print('\n'.join(x['file_key'] for x in d))
" > /tmp/warm-keys.txt
TOTAL=$(wc -l < /tmp/warm-keys.txt)
echo "$(date -u +%FT%TZ) warm start: $TOTAL file" >> "$LOG"

: > /tmp/warm-todo.txt
while read -r k; do
  ls "data/thumbs/$k".* >/dev/null 2>&1 || echo "$k" >> /tmp/warm-todo.txt
done < /tmp/warm-keys.txt
TODO=$(wc -l < /tmp/warm-todo.txt)
echo "$(date -u +%FT%TZ) warm todo: $TODO file belum punya thumb" >> "$LOG"
[ "$TODO" -eq 0 ] && { echo "$(date -u +%FT%TZ) warm selesai: semua sudah ber-thumb" >> "$LOG"; exit 0; }

# 4 paralel; endpoint sendiri membatasi slot thumb (8) + konversi Office (1).
: > "$LOG.codes"
export KEY LOG
cat /tmp/warm-todo.txt | xargs -P 4 -I{} bash "$APP_DIR/warm-one.sh" {}
OK=$(grep -c '^200$' "$LOG.codes" 2>/dev/null || echo 0)
BAD=$(grep -vc '^200$' "$LOG.codes" 2>/dev/null || echo 0)
HAVE=$(ls data/thumbs/ | wc -l)
echo "$(date -u +%FT%TZ) warm selesai: 200=$OK non-200=$BAD, thumb di disk=$HAVE" >> "$LOG"
