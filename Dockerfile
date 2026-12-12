# Paperclip with the Linear plugin (plugins/linear) baked in at
# /opt/paperclip-plugins/paperclip-linear, the Matrix plugin (plugins/matrix)
# at /opt/paperclip-plugins/paperclip-matrix, and the SSH sandbox provider at
# /opt/paperclip-plugins/sandbox-ssh. Pinned to the Paperclip release the
# plugins are tested against; upgrade the base image, the SDK pins in
# plugins/*/package.json, the version in the LABEL, and the patches in
# patches/ (docs/paperclip-patches.md) together.

# The build stage runs on the build machine's own architecture: its output is
# plain JavaScript, so the final multi-arch image needs no emulation.
FROM --platform=$BUILDPLATFORM node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f AS build
WORKDIR /src
RUN corepack enable
# The workspace manifests first, so the install layer is cached until a
# dependency changes. Only the plugins and the packages they use install.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
# pnpm applies the plugin SDK patch (patchedDependencies) at install.
COPY patches/@paperclipai__plugin-sdk@2026.1117.0.patch ./patches/
COPY packages/shared/package.json ./packages/shared/
COPY plugins/linear/package.json ./plugins/linear/
COPY plugins/matrix/package.json ./plugins/matrix/
RUN corepack prepare --activate && pnpm install --frozen-lockfile \
      --filter @ryanjdillon/paperclip-linear... --filter @ryanjdillon/paperclip-matrix...
COPY packages/shared ./packages/shared
COPY plugins/linear ./plugins/linear
COPY plugins/matrix ./plugins/matrix
RUN pnpm --filter @ryanjdillon/paperclip-linear --filter @ryanjdillon/paperclip-matrix build

FROM ghcr.io/paperclipai/paperclip:2026.1117.0@sha256:bdf38d10544dc6c831e16dc027f23ad586353ef3be1a1b2c6979e63b956aceb1
LABEL org.opencontainers.image.source="https://github.com/ryanjdillon/paperclip-linear" \
      org.opencontainers.image.description="Paperclip 2026.1117.0 with the paperclip-linear, paperclip-matrix and sandbox-ssh plugins" \
      org.opencontainers.image.licenses="MIT"
# Patch the prebuilt Paperclip runtime (docs/paperclip-patches.md). The
# script checks the target files against SHA256SUMS, applies each patch with
# git apply, and checks the result parses; the verify script then calls the
# patched host handlers. Any mismatch fails the build.
COPY patches/paperclip-image /tmp/paperclip-patches
COPY scripts/apply-paperclip-patches.sh scripts/verify-paperclip-patches.mjs /tmp/paperclip-patches/bin/
RUN sh /tmp/paperclip-patches/bin/apply-paperclip-patches.sh /tmp/paperclip-patches /app \
 && node /tmp/paperclip-patches/bin/verify-paperclip-patches.mjs /app/server/dist-runtime \
 && rm -rf /tmp/paperclip-patches
# The worker bundles are self-contained, so each plugin needs only its
# manifest package and dist/. Root-owned and read-only to the runtime user.
COPY plugins/linear/package.json /opt/paperclip-plugins/paperclip-linear/package.json
COPY --from=build /src/plugins/linear/dist /opt/paperclip-plugins/paperclip-linear/dist
COPY plugins/matrix/package.json /opt/paperclip-plugins/paperclip-matrix/package.json
COPY --from=build /src/plugins/matrix/dist /opt/paperclip-plugins/paperclip-matrix/dist
# The SSH sandbox provider (github.com/ryanjdillon/paperclip-image, sandbox-ssh/):
# the environment driver that runs sandbox agents, such as gemini_local over
# ACP, on an SSH server. Its image holds only /package.json and /dist.
COPY --from=ghcr.io/ryanjdillon/paperclip-sandbox-ssh@sha256:e08b88c85c4ff3d5fb940068df6f87ea7c502e2813c8767e628da9d33f628d64 / /opt/paperclip-plugins/sandbox-ssh/
