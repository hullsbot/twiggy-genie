# Build context = repo root (the server reads ../data and serves ../public)
FROM node:22-bookworm
WORKDIR /app
COPY server/package*.json server/
RUN cd server && npm ci
COPY server server
COPY data data
ENV NODE_ENV=production
WORKDIR /app/server
EXPOSE 10000
ENV PORT=10000
CMD ["npx", "tsx", "src/index.ts"]
