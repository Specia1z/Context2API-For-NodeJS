# Self-hosted Turnstile solving service.
#
# Chromium comes from the distro rather than a downloaded build: Debian's
# package pulls in the font and library dependencies that a bare Chrome tarball
# leaves you to discover one crash at a time.
FROM python:3.12-slim

# chromium-common carries the sandbox helper; fonts are needed or text-heavy
# challenges render as boxes, which changes canvas output.
RUN apt-get update && apt-get install -y --no-install-recommends \
        chromium \
        fonts-liberation \
        fonts-dejavu-core \
        ca-certificates \
    && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir websockets httpx

# Distro chromium lands here. Pinned rather than probed so a base-image change
# that moves the binary fails at startup with a clear message, instead of at the
# first solve.
ENV SOLVER_BROWSER_PATH=/usr/bin/chromium

WORKDIR /app
COPY turnstile_solver.py solver_service.py ./

# Non-root. Chrome's sandbox is already disabled inside containers (see
# LINUX_SERVER_FLAGS), so running as root buys nothing and costs isolation.
RUN useradd -m -u 10001 solver && chown -R solver /app
USER solver

# dual = 同时监听 IPv4 与 IPv6。
# 不用 "::"：实测 IPV6_V6ONLY=1，IPv4 客户端会被拒绝。
# 也不用 0.0.0.0：那样 IPv6 客户端连不上。
ENV SOLVER_HOST=dual \
    SOLVER_PORT=8191 \
    SOLVER_HEADLESS=true \
    SOLVER_MAX_CONCURRENT=4

EXPOSE 8191

# /dev/shm defaults to 64MB in Docker and Chrome crashes partway through
# rendering when it runs out. The solver passes --disable-dev-shm-usage, but
# raising the limit is the better fix when you control the run command:
#   docker run --shm-size=1g ...
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
    CMD python -c "import urllib.request,sys; \
    sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8191/health',timeout=3).status==200 else 1)"

CMD ["python", "solver_service.py"]
