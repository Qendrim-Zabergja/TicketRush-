FROM node:22.12.0-alpine3.21
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY *.js ./
ENV PORT=8081
EXPOSE 8081
USER node
HEALTHCHECK --interval=3s --timeout=2s --start-period=5s --retries=10 CMD wget -qO- http://127.0.0.1:$PORT/health || exit 1
CMD ["node", "--require", "./tracing.js", "server.js"]
