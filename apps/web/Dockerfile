FROM node:22-alpine AS builder
WORKDIR /app
ARG NEXT_PUBLIC_SIGNALING_URL=ws://localhost:8080
ARG NEXT_PUBLIC_ICE_SERVERS=
ENV NEXT_PUBLIC_SIGNALING_URL=$NEXT_PUBLIC_SIGNALING_URL
ENV NEXT_PUBLIC_ICE_SERVERS=$NEXT_PUBLIC_ICE_SERVERS
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json tsconfig.json next.config.ts postcss.config.mjs ./
RUN npm install
COPY public ./public
COPY src ./src
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json next.config.ts ./
RUN npm install --omit=dev
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/public ./public
EXPOSE 3000
USER node
CMD ["npm", "start"]
