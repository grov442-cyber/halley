FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY public ./public
COPY server.ts db.ts chain.cjs guard.cjs positions.cjs pacifica.cjs hyperliquid.cjs ladder.ts watch.ts calib.ts lp.ts lp.cjs internal-wallets.json ./
COPY i18n ./i18n
USER node
EXPOSE 8080
CMD ["node", "server.ts"]
