# Ubuntu 24.04 runtime matching the official Playwright image's OS family.
# Base digests are the exact versions used by the passing image build. Review
# base updates with the browser smoke test before selecting a new runtime digest.
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS node
FROM ubuntu:24.04@sha256:9c7f200c07e3d4a03e7249d2c16bf66a51120fb876aa2242cf31451412543289
COPY --from=node /usr/local/ /usr/local/
ENV PATH=/usr/local/bin:$PATH
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ARG PLAYWRIGHT_VERSION
RUN set -eux; \
    test "$PLAYWRIGHT_VERSION" = '1.65.1'; \
    apt-get update; apt-get install -y --no-install-recommends ca-certificates git libatomic1; \
    useradd --create-home --uid 10001 --shell /usr/sbin/nologin codexia-browser; \
    mkdir -p /tmp/pw-install; \
    npm install --prefix /tmp/pw-install --no-audit --no-fund --no-save "playwright@${PLAYWRIGHT_VERSION}"; \
    node /tmp/pw-install/node_modules/playwright/cli.js install --with-deps --only-shell chromium; \
    git --version; \
    runuser -u codexia-browser -- env HOME=/home/codexia-browser node -e 'const {chromium} = require("/tmp/pw-install/node_modules/playwright"); (async () => { if (process.getuid() === 0) throw new Error("Browser smoke must use the runtime account"); const browser = await chromium.launch({headless:true}); const page = await browser.newPage(); await page.setContent("<title>minimal-playwright-smoke</title>"); if (await page.title() !== "minimal-playwright-smoke") throw new Error("Browser smoke assertion failed"); await browser.close(); })().catch(err => { console.error(err); process.exitCode = 1; });'; \
    rm -rf /tmp/pw-install /root/.npm /root/.cache /var/lib/apt/lists/*
# Runtime tools and installed browsers must execute without root privileges.
ENV HOME=/home/codexia-browser
USER codexia-browser
LABEL org.opencontainers.image.source="https://github.com/yohn-jp/codexia"
