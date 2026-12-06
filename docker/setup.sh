#!/bin/sh
# One-off job, run by `docker compose up`: safe to run again, every step is idempotent.
set -e

echo "[setup] applying database migrations"
pnpm exec prisma migrate deploy

echo "[setup] making sure the storage bucket exists"
node docker/create-bucket.mjs

if [ "$SEED_DEMO_DATA" = "true" ]; then
  echo "[setup] seeding the starting accounts"
  pnpm exec prisma db seed
fi

echo "[setup] done"
