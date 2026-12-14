FROM node:22-bookworm-slim AS base
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/server/package.json ./packages/server/

FROM base AS build
RUN npm ci --workspace=packages/shared --workspace=packages/server --include-workspace-root --include=dev --ignore-scripts
COPY tsconfig.base.json ./
COPY packages/shared/ ./packages/shared/
COPY packages/server/ ./packages/server/
RUN npm run build:server

FROM base AS runtime
ENV NODE_ENV=production PORT=3000
RUN npm ci --workspace=packages/shared --workspace=packages/server --omit=dev --ignore-scripts
COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/packages/server/dist ./packages/server/dist
COPY --from=build /app/packages/server/db/schema.sql ./packages/server/db/schema.sql
USER node
EXPOSE 3000
CMD ["node", "packages/server/dist/main.js"]
