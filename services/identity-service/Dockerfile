FROM node:20.11.0-alpine3.18 AS install
WORKDIR /app
RUN apk add --no-cache git openssh-client
RUN git config --global url."https://github.com/".insteadOf "ssh://git@github.com/"
COPY package.json yarn.lock ./
RUN yarn

FROM node:20.11.0-alpine3.18 as build
WORKDIR /app
COPY prisma ./prisma/
COPY --from=install /app/node_modules ./node_modules
RUN apk add openssl curl
RUN npx prisma generate
COPY . .
RUN yarn build

FROM node:20.11.0-alpine3.18
WORKDIR /app
RUN apk add openssl curl
COPY --from=build /app/dist ./dist
COPY --from=build /app/package*.json ./
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/node_modules ./node_modules
EXPOSE 3332
# npm is not needed at runtime and its bundled deps (cross-spawn, tar) carry CVEs
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
CMD [ "sh", "-c", "./node_modules/.bin/prisma migrate deploy && exec node dist/main" ]