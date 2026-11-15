FROM node:22-alpine
WORKDIR /app
COPY package.json server.js ./
ENV PORT=8083
EXPOSE 8083
USER node
HEALTHCHECK --interval=10s --timeout=2s --retries=3 CMD wget -qO- http://127.0.0.1:8083/health || exit 1
CMD ["node", "server.js"]
