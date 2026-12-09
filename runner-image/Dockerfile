# Same Ubuntu runtime family as actions/runner, without sudo or a Docker client.
FROM mcr.microsoft.com/dotnet/runtime-deps:8.0-noble@sha256:7745316518f2abec3e133889558c2e8d4b616d3ca138db4c5b8c0914a0af3919
ARG TARGETARCH
ARG KALUT_VERSION
ARG REVISION
LABEL org.opencontainers.image.source="https://github.com/Kalut-AI/Kalut-review" \
      org.opencontainers.image.version="${KALUT_VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.description="Ephemeral GitHub Actions runner with Kalut Review"

RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates curl git tar gzip libatomic1 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --no-log-init --uid 1001 --shell /bin/bash runner
WORKDIR /home/runner/actions-runner
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) arch=x64; digest=baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40 ;; \
      arm64) arch=arm64; digest=670adb2f268fe21dcbb58b3db0e0aa9d5b3bddfe2c651481336e561ff86de945 ;; \
      *) exit 1 ;; \
    esac; \
    curl --fail --show-error --silent --location --retry 3 \
      "https://github.com/actions/runner/releases/download/v2.338.2/actions-runner-linux-$arch-2.338.2.tar.gz" -o runner.tar.gz; \
    echo "$digest  runner.tar.gz" | sha256sum --check -; \
    tar --no-same-owner -xzf runner.tar.gz; \
    rm runner.tar.gz; \
    ln -s "$PWD/externals/node24/bin/node" /usr/local/bin/node; \
    chown runner:runner .

COPY --chmod=0555 kalut /usr/local/bin/kalut
COPY --chmod=0555 start.sh /usr/local/bin/kalut-runner
COPY --chmod=0444 validate-jit.mjs /usr/local/lib/validate-jit.mjs
USER runner
ENV HOME=/home/runner ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT=1
RUN test "$(kalut --version)" = "$KALUT_VERSION" && node -e 'process.exit(process.versions.node.split(".")[0] === "24" ? 0 : 1)'
ENTRYPOINT ["/usr/local/bin/kalut-runner"]
