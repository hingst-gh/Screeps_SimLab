FROM node:22-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git util-linux \
  && rm -rf /var/lib/apt/lists/*

ENV SIMLAB_CONTAINER=1
ENV NODE_ENV=production

WORKDIR /work
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .

ENTRYPOINT ["node", "--no-warnings", "sim/cli.ts"]
