FROM node:22-alpine
WORKDIR /app
COPY package.json server.js ./
ENV PORT=8081
EXPOSE 8081
USER node
HEALTHCHECK --interval=10s --timeout=2s --retries=3 CMD wget -qO- http://127.0.0.1:8081/health || exit 1
CMD ["node", "server.js"]
