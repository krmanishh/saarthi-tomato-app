FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY schema.sql tsconfig.json ./
COPY src ./src
USER node
EXPOSE 3000
CMD ["node", "--import", "tsx", "src/server.ts"]
