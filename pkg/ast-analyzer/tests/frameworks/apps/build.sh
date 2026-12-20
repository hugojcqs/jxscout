#!/bin/sh
# Builds each fixture application and prints where its bundle is.
for app in "$@"; do
  (cd "$app" && npm install --no-audit --no-fund --loglevel=error >/dev/null 2>&1 && npx vite build >build.log 2>&1 && echo "$app: $(wc -c < dist/app.js) bytes" || { echo "$app: FAILED"; tail -15 build.log; })
done
