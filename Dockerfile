FROM node:22-alpine
RUN apk add --no-cache openssl
RUN npm install -g pnpm@12.23.0

EXPOSE 3000

WORKDIR /app

ENV NODE_ENV=production

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY extensions/payment-customization/package.json ./extensions/payment-customization/

RUN pnpm install --frozen-lockfile --prod

COPY . .

RUN npm run build

CMD ["npm", "run", "docker-start"]
