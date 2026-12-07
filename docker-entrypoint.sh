#!/bin/sh
# Boot sequence (docs/deploy.md): apply pending migrations, then serve.
set -e

echo "[entrypoint] applying database migrations..."
node dist/db/migrate.js

echo "[entrypoint] starting registry..."
exec node dist/main.js
