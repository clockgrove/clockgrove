# Context prepared by scripts/ci/media-image-context.mjs.
FROM node:26.15.0-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends fonts-dejavu-core && rm -rf /var/lib/apt/lists/*
WORKDIR /clockgrove/apps/media-factory
COPY runtime/ ./
ENV NODE_ENV=production
USER node
ENTRYPOINT ["/clockgrove/apps/media-factory/clockgrove-media"]
