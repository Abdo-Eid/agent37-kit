# A template for an AI app builder: Agent37's base image (Node 24, Python 3, git,
# ripgrep, build tools) without its browser terminal on port 7681, plus a second
# user for code you don't trust.
#
#   npx agent37 templates build templates/builder --name my-builder
#   (or the API: see guides/custom-templates.md)
#
# Pin the base by date tag for reproducible builds; `latest` moves.
FROM ghcr.io/agent37-platform/base:2026.10.24a

USER root

# Tools a builder agent reaches for on every project. Installing them here saves
# that time on every new instance.
# Not under /home/node: at runtime the instance's own disk is mounted there and
# hides whatever the image put in it. The base image points npm's global folder
# at ~/.npm-global, so install to /usr/local explicitly.
RUN NPM_CONFIG_PREFIX=/usr/local npm install -g pnpm@10 \
  # A user with no access to the platform tokens in process 1's environment.
  # Run untrusted code as it: exec as root, then start a clean environment, since
  # runuser passes the caller's on:
  #   runuser -u runner -- env -i HOME=/home/runner PATH=/usr/local/bin:/usr/bin:/bin <command>
  && useradd --create-home --shell /bin/bash runner

COPY --chmod=0755 entrypoint.sh /usr/local/bin/builder-entrypoint.sh

USER node

# Same boot as agent37-base (tini reaps leftover processes, the documented hooks
# run), but no terminal: the entrypoint waits instead of running ttyd.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/builder-entrypoint.sh"]
