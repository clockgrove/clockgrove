# The media desk's container image, built by a world's deploy from Clockgrove's own pinned source
# (docs/runbooks/media-desk-deploy.md). The build context is the repository's root; what it may read
# is in the root's .dockerignore. The desk's dependencies are installed as their own unmodified
# packages, never bundled, so the LGPL parts that `@clockgrove/assetgrove-make` and `heic-decode`
# bring stay replaceable, and their notices ship with the image.
FROM node:26.15.0-bookworm-slim
# Give sharp a sans-serif face for the labels on rasterized turn maps.
RUN apt-get update && apt-get install -y --no-install-recommends fonts-dejavu-core && rm -rf /var/lib/apt/lists/*
ENV CI=true
WORKDIR /clockgrove
COPY . .
# Node 26's image brings no Corepack, so npm installs the pnpm that package.json pins.
RUN npm install --global "$(node -p "require('./package.json').packageManager.split('+')[0]")"
# Only the desk and the workspace packages it uses are installed, with the repository root's own
# packages. The install keeps devDependencies: the start command's TypeScript hook loads esbuild,
# which only the repository root declares, as a devDependency. NODE_ENV is set to production after
# it.
# No package's install script runs: every native part the desk uses (sharp's libvips, esbuild)
# comes as its own prebuilt platform package.
RUN pnpm install --frozen-lockfile --ignore-scripts \
    --filter clockgrove-workspace --filter "@clockgrove/media-desk..." \
  && mkdir -p /usr/share/doc/clockgrove-media-desk \
  && cp -r apps/media-desk/NOTICE.md apps/media-desk/licenses LICENSE THIRD_PARTY_NOTICES.md \
    /usr/share/doc/clockgrove-media-desk/
# The lists of feature modules are in no checkout, and the desk's own user cannot write them here.
RUN node scripts/feature-lists.mjs
ENV NODE_ENV=production
USER node
WORKDIR /clockgrove/apps/media-desk
EXPOSE 8080
# The desk's own start command, as `pnpm --filter @clockgrove/media-desk start` runs it.
CMD ["node", "--import", "../../packages/simulator/cli/typescript-hooks.mjs", "src/main.ts"]
