# Container written by the app builder (full-stack starter). No packages are installed: the app uses Node built-ins only.
#   docker build -t app .
#   docker run -p 3000:3000 -v app-data:/app/data -e STRIPE_WEBHOOK_SECRET=whsec_... app
# Pin the base image by digest before deploying (docker buildx imagetools inspect node:24-alpine).
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3000 DB_PATH=/app/data/app.db
COPY package.json ./
COPY src ./src
COPY public ./public
RUN mkdir -p /app/data && chown node:node /app/data
USER node
VOLUME ["/app/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1
CMD ["node", "src/server.js"]
