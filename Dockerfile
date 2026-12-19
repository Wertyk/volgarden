FROM node:26-slim AS build
WORKDIR /work
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/domain/package.json packages/domain/
COPY packages/application/package.json packages/application/
COPY packages/solana/package.json packages/solana/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npx --yes pnpm@12.26.0 install --frozen-lockfile
COPY packages/ packages/
COPY apps/ apps/
COPY evidence/ evidence/
ARG SITE_URL=https://volgarden.fly.dev
RUN npx --yes pnpm@12.26.0 --filter @volgarden/web build && \
    npx --yes pnpm@12.26.0 --filter @volgarden/server build

# esbuild includes the runtime dependency graph in server.mjs.
FROM node:26-slim
ENV NODE_ENV=production
WORKDIR /app/apps/server
COPY --from=build /work/apps/web/dist /app/apps/web/dist
COPY --from=build /work/apps/server/dist/server.mjs dist/server.mjs
RUN mkdir /app/data && chown node:node /app/data
USER node
WORKDIR /app/data
EXPOSE 8080
CMD ["node", "/app/apps/server/dist/server.mjs"]
