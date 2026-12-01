FROM node:22.23.5-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

COPY --chown=node:node worker.mjs ./worker.mjs
USER node

CMD ["node", "worker.mjs"]
