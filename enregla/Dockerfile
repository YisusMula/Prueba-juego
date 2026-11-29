# syntax=docker/dockerfile:1
# Construir desde la carpeta enregla/:   docker build -t enregla .

# --- Dependencias y build del servidor ---------------------------------------
FROM node:22-bookworm-slim AS server-build
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci
COPY server/ ./
RUN npm run build && npm prune --omit=dev

# --- Build del frontend (solo si existe web/) --------------------------------
FROM node:22-bookworm-slim AS web-build
WORKDIR /src
# Datos legales y públicos que se incrustan en la web (ver web/.env.example). El build de producción
# FALLA si faltan los obligatorios: pásalos con --build-arg (o en web/.env.production).
ARG VITE_APP_NAME
ARG VITE_PUBLIC_URL
ARG VITE_SUPPORT_EMAIL
ARG VITE_OWNER_NAME
ARG VITE_OWNER_CITY
ARG VITE_OWNER_PHOTO_URL
ARG VITE_LEGAL_OWNER_NAME
ARG VITE_LEGAL_TAX_ID
ARG VITE_LEGAL_ADDRESS
ARG VITE_LEGAL_CONTACT_EMAIL
ARG VITE_LEGAL_HOSTING_PROVIDER
ARG VITE_LEGAL_LAST_UPDATED
ARG VITE_LEGAL_REGISTRY_DATA
ARG VITE_LEGAL_HOSTING_LOCATION
ARG VITE_LEGAL_EMAIL_PROVIDER
ARG VITE_LEGAL_JURISDICTION
ARG VITE_ALLOW_PLACEHOLDER_LEGAL
# Se copia el contexto (filtrado por .dockerignore) para poder comprobar si web/ existe.
COPY . .
# La demo (npm run build:demo) se compila aparte y el servidor la sirve bajo /demo/ (no usa ninguna VITE_*).
RUN mkdir -p /app/web/dist /app/web/dist-demo && \
    if [ -f web/package.json ]; then \
      cd web && (if [ -f package-lock.json ]; then npm ci; else npm install; fi) && npm run build && \
      npm run build:demo && \
      cp -r dist/. /app/web/dist/ && cp -r dist-demo/. /app/web/dist-demo/; \
    else \
      echo "web/ no existe: la imagen servirá solo la API"; \
    fi

# --- Imagen final ------------------------------------------------------------
FROM node:22-bookworm-slim AS runtime
# NODE_ENV=production siempre: pino-pretty es dependencia de desarrollo y no está en la imagen.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000
WORKDIR /app/server
COPY --from=server-build --chown=node:node /app/server/package.json ./package.json
COPY --from=server-build --chown=node:node /app/server/node_modules ./node_modules
COPY --from=server-build --chown=node:node /app/server/dist ./dist
COPY --from=server-build --chown=node:node /app/server/migrations ./migrations
# Fuentes Unicode del PDF (DejaVu Sans + licencia): dist/modules/reports/pdf.js las busca en ../../../assets.
COPY --from=server-build --chown=node:node /app/server/assets ./assets
COPY --from=web-build --chown=node:node /app/web/dist /app/web/dist
COPY --from=web-build --chown=node:node /app/web/dist-demo /app/web/dist-demo
# Si el build web está vacío (sin index.html) el servidor lo ignora y sirve solo la API; sin dist-demo/index.html no hay /demo/.
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
