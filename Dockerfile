FROM node:24-bookworm-slim AS headless
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/kalut-review
COPY package.json npm-shrinkwrap.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && npm install --global --ignore-scripts --no-audit --no-fund @openai/codex@0.172.0 @anthropic-ai/claude-code@2.1.231 \
    && node "$(npm root --global)/@anthropic-ai/claude-code/install.cjs" \
    && codex --version && claude --version \
    && ln -s /usr/local/bin/codex node_modules/.bin/codex \
    && ln -s /usr/local/bin/claude node_modules/.bin/claude \
    && npm cache clean --force
COPY src src
COPY LICENSE NOTICE ./
ENTRYPOINT ["node","/opt/kalut-review/src/worker.mjs"]
