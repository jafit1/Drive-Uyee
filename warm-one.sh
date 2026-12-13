#!/bin/bash
# warm-one.sh — kerjakan satu fileKey: minta thumbnail-nya ke endpoint
# (endpoint yang men-generate + menyimpan). KEY dan LOG diambil dari env.
curl -s -m 180 -o /dev/null -w "%{http_code}\n" "http://127.0.0.1:3002/api/thumb/$1?api_key=$KEY" >> "$LOG.codes"
