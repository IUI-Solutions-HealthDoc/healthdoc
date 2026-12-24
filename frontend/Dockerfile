FROM node:22-alpine AS dev
WORKDIR /code
ENV PUPPETEER_SKIP_DOWNLOAD=true
COPY package.json package-lock.json* ./
RUN npm ci
COPY . .
EXPOSE 3000
CMD ["npm", "run", "dev"]

FROM node:22-alpine AS build
WORKDIR /code
ENV PUPPETEER_SKIP_DOWNLOAD=true
# Every NEXT_PUBLIC_* the application reads must be listed here, because Next
# inlines them into the bundle during `npm run build` below. One that is read
# by the code and missing here is not a runtime warning — it compiles to
# `undefined` and stays that way for the life of the image.
#
# NEXT_PUBLIC_SESSION_IDLE_MINUTES and NEXT_PUBLIC_KEYCLOAK_PUBLIC_URL were
# read by src/ but absent here, so the idle-logout timeout silently fell back
# to its default in every image ever built from this file.
ARG NEXT_PUBLIC_API_BASE_URL
ARG NEXT_PUBLIC_KEYCLOAK_URL
ARG NEXT_PUBLIC_KEYCLOAK_PUBLIC_URL
ARG NEXT_PUBLIC_KEYCLOAK_REALM=healthdoc
ARG NEXT_PUBLIC_OIDC_CLIENT_ID=healthdoc-frontend
ARG NEXT_PUBLIC_SESSION_IDLE_MINUTES
ENV NEXT_PUBLIC_API_BASE_URL=$NEXT_PUBLIC_API_BASE_URL \
    NEXT_PUBLIC_KEYCLOAK_URL=$NEXT_PUBLIC_KEYCLOAK_URL \
    NEXT_PUBLIC_KEYCLOAK_PUBLIC_URL=$NEXT_PUBLIC_KEYCLOAK_PUBLIC_URL \
    NEXT_PUBLIC_KEYCLOAK_REALM=$NEXT_PUBLIC_KEYCLOAK_REALM \
    NEXT_PUBLIC_OIDC_CLIENT_ID=$NEXT_PUBLIC_OIDC_CLIENT_ID \
    NEXT_PUBLIC_SESSION_IDLE_MINUTES=$NEXT_PUBLIC_SESSION_IDLE_MINUTES
COPY package.json package-lock.json* ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine AS prod
# Nothing here installs packages, so npm, corepack and yarn are only extra
# code to patch: they carried most of this image's reported vulnerabilities.
# npx stays as a one-line stand-in because the Railway service starts with
# `npx next start`; drop it when that setting calls `next` directly.
RUN apk upgrade --no-cache \
    && rm -rf /usr/local/lib/node_modules /opt/yarn-* \
       /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
       /usr/local/bin/yarn /usr/local/bin/yarnpkg \
    && printf '#!/bin/sh\nexec "$@"\n' > /usr/local/bin/npx \
    && chmod 755 /usr/local/bin/npx
WORKDIR /code
ENV NODE_ENV=production PATH=/code/node_modules/.bin:$PATH
RUN chown node:node /code
COPY --chown=node:node --from=build /code/.next ./.next
COPY --chown=node:node --from=build /code/public ./public
COPY --chown=node:node --from=build /code/package.json ./
# `next start` reads this at run time. Without it the build kept the setting
# that hides X-Powered-By and the running server still sent the header.
COPY --chown=node:node --from=build /code/next.config.mjs ./
COPY --chown=node:node --from=build /code/node_modules ./node_modules
USER node
EXPOSE 3000
CMD ["next", "start", "-p", "3000"]
