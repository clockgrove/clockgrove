# Build with the repository root as context. Keep native and LGPL dependencies replaceable.
FROM node:26.15.0-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends fonts-dejavu-core && rm -rf /var/lib/apt/lists/*
WORKDIR /clockgrove
COPY . .
ENV CI=true
RUN npm install --global "$(node -p "require('./package.json').packageManager.split('+')[0]")" \
 && pnpm install --frozen-lockfile --ignore-scripts --filter clockgrove-workspace --filter "@clockgrove/media-factory..." \
 && node scripts/feature-lists.mjs \
 && mkdir -p /usr/share/doc/clockgrove-media \
 && cp -r apps/media-factory/NOTICE.md apps/media-factory/licenses LICENSE THIRD_PARTY_NOTICES.md /usr/share/doc/clockgrove-media/
ENV NODE_ENV=production
USER node
ENTRYPOINT ["/clockgrove/apps/media-factory/clockgrove-media"]
