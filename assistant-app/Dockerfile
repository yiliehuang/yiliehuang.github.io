FROM node:24-bookworm-slim AS builder
ENV NEXT_TELEMETRY_DISABLED=1
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils \
    && rm -rf /var/lib/apt/lists/* && corepack enable
WORKDIR /repo/assistant-app
COPY assistant-app/package.json assistant-app/pnpm-lock.yaml assistant-app/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY assistant-app/ ./
COPY files/*.pdf /repo/files/
RUN pnpm library && pnpm build

FROM node:24-bookworm-slim
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=10000 ACADEMIC_MODE=live
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --chown=node:node --from=builder /repo/assistant-app/package.json /repo/assistant-app/next.config.ts ./
COPY --chown=node:node --from=builder /repo/assistant-app/node_modules ./node_modules
COPY --chown=node:node --from=builder /repo/assistant-app/.next ./.next
COPY --chown=node:node --from=builder /repo/assistant-app/.generated ./.generated
COPY --chown=node:node files/ask-me/conversation.jpg ./public/conversation.jpg
USER node
EXPOSE 10000
CMD ["node", "node_modules/next/dist/bin/next", "start", "--hostname", "0.0.0.0"]
