# Image backend Applify (Fastify, TypeScript). Dipakai Railway, docker compose, dan EC2.
# Tiga tahap:
#   build      memasang SEMUA dependency (tsc ada di devDependencies) lalu menjalankan `npm run build`
#   prod-deps  memasang dependency produksi saja
#   production tahap akhir: hanya dist, node_modules produksi, package.json, dan config/job-boards.json

# Tahap 1 (build): mulai dari image dasar Node 22 versi Alpine dan beri nama "build".
FROM node:22-alpine AS build
# Folder kerja di dalam image.
WORKDIR /app
# Playwright tidak perlu mengunduh browser; image akhir memakai Chromium dari paket Alpine.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
# Salin file package dulu supaya lapisan npm ci tersimpan di cache selama dependency tidak berubah.
COPY package.json package-lock.json ./
# Pasang dependency persis sesuai package-lock.json, termasuk devDependencies (tsc).
RUN npm ci
# Salin seluruh kode sumber (kecuali yang ada di .dockerignore).
COPY . .
# Kompilasi TypeScript ke folder dist/ (perintah build di package.json).
RUN npm run build

# Tahap 2 (prod-deps): khusus dependency produksi.
FROM node:22-alpine AS prod-deps
# Folder kerja.
WORKDIR /app
# Lewati unduhan browser Playwright (tidak dipakai di tahap ini).
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
# Salin file package.
COPY package.json package-lock.json ./
# Pasang dependency tanpa devDependencies, lalu bersihkan cache npm supaya image kecil.
RUN npm ci --omit=dev && npm cache clean --force

# Tahap 3 (production): image akhir yang dijalankan.
FROM node:22-alpine AS production
# Folder kerja.
WORKDIR /app

# Chromium sistem untuk klien portal berbasis browser (LinkedIn, cadangan Glints).
# Paket Alpine yang dipasang: Chromium dan pustaka pendukungnya (nss, freetype, harfbuzz, ca-certificates, ttf-freefont); baris lanjutan berikutnya tidak diberi komentar agar perintah tidak terputus.
RUN apk add --no-cache \
    chromium \
    nss \
    freetype \
    harfbuzz \
    ca-certificates \
    ttf-freefont

# Variabel lingkungan tetap: mode produksi, port 4000, dan path Chromium sistem untuk Playwright.
ENV NODE_ENV=production \
    PORT=4000 \
    PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium

# Ambil node_modules produksi dari tahap 2, dimiliki pengguna node.
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
# Ambil hasil kompilasi dist/ dari tahap 1.
COPY --from=build --chown=node:node /app/dist ./dist
# Worker thread parse PDF (services/linkedin-pdf.ts, resolveWorkerScriptUrl). tsc tidak menyalin .mjs ke dist,
# dan kode mencarinya di ../../services dari dist/services. Tanpa berkas ini parse PDF diam-diam turun ke thread utama.
COPY --chown=node:node services/pdf-parse-worker.mjs ./services/pdf-parse-worker.mjs
# Salin package.json ke image akhir.
COPY --chown=node:node package.json ./
# Daftar papan lowongan dibaca saat jalan (services/mcp-registry.ts). Tanpa berkas ini daftarnya diam-diam kosong.
COPY --chown=node:node config ./config

# Jalankan sebagai pengguna node (bukan root) demi keamanan.
USER node

# Railway menyuntikkan PORT. Server mendengarkan 0.0.0.0:$PORT.
EXPOSE 4000

# Pemeriksaan kesehatan Docker: tiap 30 detik memanggil GET /health lewat fetch Node. Keluar 0 bila respons sukses, 1 bila tidak; 3 kali gagal berturut-turut menandai kontainer unhealthy.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Perintah awal kontainer: jalankan server hasil kompilasi (dist/api/index.js).
CMD ["node", "dist/api/index.js"]
