# IPMS in one image: the app, plus the prisma/tsx tooling the one-off `setup`
# service needs (migrations, bucket, optional seed). Built once, used twice.
#
# Two stages, split on the only step that needs the internet:
#
#   deps  node + pnpm + every package. Slow, NEEDS INTERNET - but nothing in it
#         depends on the server's IP, so Docker caches it after the first build.
#   app   copies the source and builds. NO internet. It bakes in VITE_BASE_URL,
#         so a new IP rebuilds only this stage - which is what lets the server
#         move to a different router with Wi-Fi off.
#
# VITE_BASE_URL is declared AFTER the install on purpose: an ARG whose value
# changes invalidates every RUN below it, and putting it first would re-download
# every package each time the IP changed.
FROM node:24-bookworm-slim AS deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
ENV CYPRESS_INSTALL_BINARY=0
RUN pnpm install --frozen-lockfile

FROM deps AS app

# Inlined into the client bundle at build time. Must be exactly what users type
# in the browser, no trailing slash.
ARG VITE_BASE_URL=http://localhost:4000
# The external CSM form link. Optional - empty means the banner shows the QR only.
ARG VITE_CSM_FORM_URL=

COPY . .

# Plain Node server output (.output/server/index.mjs), see vite.config.ts.
ENV LAN_BUILD=1 VITE_BASE_URL=${VITE_BASE_URL} VITE_CSM_FORM_URL=${VITE_CSM_FORM_URL}
RUN pnpm exec vite build

ENV NODE_ENV=production PORT=4000
EXPOSE 4000
CMD ["node", ".output/server/index.mjs"]
