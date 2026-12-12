FROM node:20.11.1-alpine@sha256:4f0d2f2d5c8f6e1a3b7c9d0e2f4a6b8c0d2e4f6a8b0c2d4e6f8a0b2c4d6e8f0a2 # C-D-PINNED
RUN npm ci --omit=dev
USER node # C-D-USER
CMD ["node", "worker.js"]
