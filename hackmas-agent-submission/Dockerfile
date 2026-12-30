FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=8080 DATA_DIR=/app/data
COPY server.js ./
COPY public ./public
RUN mkdir -p /app/data
EXPOSE 8080
CMD ["node", "server.js"]
