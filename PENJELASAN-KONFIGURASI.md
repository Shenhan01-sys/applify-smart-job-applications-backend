# Penjelasan Konfigurasi Backend Applify

File JSON tidak bisa diberi komentar, jadi penjelasan `package.json`, `tsconfig.json`, dan `config/job-boards.json` ada di sini. Berkas konfigurasi lain sudah dijelaskan dengan komentar `#` atau `//` langsung di berkasnya: `.env.example`, `.gitignore`, `Dockerfile`, `docker-compose.yml`, `nginx.conf`, `ecosystem.config.cjs`, `deploy.sh`, `aws-bootstrap.sh`, `aws-userdata.sh`, dan `.railway/railway.ts`.

Analogi untuk Laravel: `package.json` mirip `composer.json` (daftar paket dan perintah), `tsconfig.json` mirip pengaturan compiler, dan `.env.example` mirip `.env.example` di Laravel.

## 1. package.json

### 1.1 Metadata

| Kunci | Nilai | Arti |
|---|---|---|
| `name` | `applify-backend` | Nama paket npm (hanya label; paket ini tidak diterbitkan). |
| `version` | `1.0.0` | Nomor versi proyek. |
| `description` | Applify automation backend - MCP servers, ATS APIs, AI pipeline | Keterangan singkat isi backend. |
| `type` | `module` | Semua berkas `.js` dan `.ts` diperlakukan sebagai ES module (`import`/`export`), bukan CommonJS (`require`). Karena itu berkas `.cjs` seperti `ecosystem.config.cjs` tetap bisa memakai `module.exports`. |
| `engines.node` | `>=22.0.0` | Node.js minimal versi 22. Sejalan dengan image `node:22-alpine` di `Dockerfile`. |

### 1.2 scripts (dijalankan dengan `npm run <nama>`, kecuali `test` dan `start` yang juga bisa `npm test` dan `npm start`)

| Script | Perintah | Kapan dijalankan |
|---|---|---|
| `dev` | `tsx watch api/index.ts` | Pengembangan lokal. Menjalankan server API langsung dari TypeScript dan memulai ulang otomatis saat berkas berubah. Mirip `php artisan serve` dengan reload. |
| `build` | `tsc` | Mengompilasi TypeScript ke folder `dist/` sesuai `tsconfig.json`. Dipakai tahap build di `Dockerfile` dan di `verify`. |
| `start` | `node dist/api/index.js` | Menjalankan server hasil build (produksi). Harus sesudah `build`. |
| `lint` | `eslint .` | Memeriksa gaya dan potensi galat kode. Di folder backend tidak ada berkas konfigurasi ESLint (dugaan: perintah ini belum berfungsi tanpa konfigurasi). |
| `format` | `prettier --write .` | Menulis ulang format semua berkas. Jangan dijalankan saat pekerjaan komentar kode, karena mengubah baris kode. |
| `mcp:jobs` | `tsx mcp/server.ts` | Menjalankan Applify Jobs MCP server (mode stdio) untuk agregasi lowongan multi-portal. |
| `mcp:jobs:http` | `tsx mcp/server.ts --http` | Sama, tetapi mode HTTP. Portnya diatur variabel `APPLIFY_JOBS_MCP_PORT` (lihat `.env.example`). |
| `smoke:portals` | `tsx mcp/smoke-portals.ts` | Uji asap ke portal sungguhan (butuh internet): memastikan tiap papan lowongan menjawab. |
| `test:portals` | `tsx --test "mcp/__tests__/*.test.ts"` | Hanya tes adapter MCP/portal. |
| `test` | `tsx --test "tests/*.test.ts" "mcp/__tests__/*.test.ts"` | Seluruh tes unit backend dengan test runner bawaan Node (`node:test`). |
| `typecheck` | `tsc --noEmit` | Memeriksa tipe TypeScript tanpa menulis berkas keluaran. |
| `test:integration` | `tsx --test --test-concurrency=1 "tests/integration/*.test.ts"` | Tes integrasi. `--test-concurrency=1` menjalankan berkas tes satu per satu supaya tidak saling mengganggu. |
| `verify` | `npm run typecheck && npm run test && npm run test:integration && npm run build` | Pemeriksaan lengkap sebelum rilis; berhenti di langkah pertama yang gagal (`&&`). |

### 1.3 dependencies (dipakai saat aplikasi berjalan)

Tanda `^` pada versi berarti boleh naik ke versi minor atau patch yang lebih baru dalam mayor yang sama. `package-lock.json` mengunci versi pasti yang terpasang (Dockerfile memakai `npm ci`, yang mengikuti kunci itu).

| Paket | Versi | Fungsi | Dipakai di |
|---|---|---|---|
| `fastify` | `^5.0.0` | Framework web (server HTTP, route, plugin). Mirip Laravel untuk routing, tetapi jauh lebih ramping. | `api/index.ts`, `api/middleware/auth.ts`, `api/routes/*.ts`, dan beberapa service. |
| `@fastify/cors` | `^10.0.0` | Plugin CORS: menentukan origin frontend yang boleh memanggil API. | `api/index.ts`, `services/cors-options.ts` |
| `@fastify/swagger` | `^9.0.0` | Membuat dokumen OpenAPI otomatis dari route. | `api/index.ts` |
| `@fastify/swagger-ui` | `^5.0.0` | Halaman UI untuk membaca dokumen OpenAPI tadi. | `api/index.ts` |
| `@fastify/env` | `^5.0.0` | Plugin Fastify untuk membaca dan memvalidasi variabel lingkungan. Terpasang, tetapi tidak diimpor di berkas kode mana pun; variabel lingkungan dibaca langsung lewat `process.env` dan `dotenv`. | Tidak ada (belum dipakai). |
| `dotenv` | `^16.0.0` | Membaca berkas `.env` ke `process.env` (setara pembacaan `.env` oleh Laravel). | `api/index.ts`, `mcp/server.ts`, `mcp/smoke-portals.ts` |
| `pino` | `^9.0.0` | Pustaka logging. Tidak diimpor langsung; Fastify memakai pino sebagai logger bawaan dan `api/index.ts` mengatur opsinya. | `api/index.ts` (lewat opsi logger Fastify) |
| `pino-pretty` | `^13.0.0` | Pemformat log berwarna untuk pengembangan lokal. Disebut sebagai nama transport log. | `api/index.ts` |
| `@supabase/supabase-js` | `^2.49.0` | Klien Supabase (database Postgres, Auth, Storage). Backend memakai kunci service role. | 14 berkas `.ts`, antara lain `api/index.ts`, `api/middleware/auth.ts`, `api/routes/oauth.ts`, `api/routes/extension.ts`, `api/routes/jobs.ts`, `services/job-ingest.service.ts`, `services/job-detail.service.ts`; juga skrip bantu `*.mjs` di root. |
| `axios` | `^1.8.0` | Klien HTTP untuk memanggil penyedia AI. | `services/ai-pipeline.service.ts`, `services/agent-model.ts` |
| `zod` | `^3.24.0` | Skema dan validasi data (mirip `$request->validate()` Laravel, tetapi ditulis di kode). | `mcp/server.ts`, `services/agent-loop.ts` |
| `@modelcontextprotocol/sdk` | `^1.29.0` | SDK resmi MCP (Model Context Protocol) untuk membuat MCP server. | `mcp/server.ts` |
| `langfuse` | `^3.0.0` | Klien Langfuse: mencatat jejak (trace) panggilan LLM untuk pemantauan. | `services/tracing.service.ts` |
| `cheerio` | `^1.0.0` | Parser HTML dengan sintaks mirip jQuery, untuk membaca halaman portal. | `mcp/breezy/index.ts` |
| `playwright` | `^1.50.0` | Otomasi browser Chromium untuk portal yang butuh browser. Image Docker tidak mengunduh browser Playwright (`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`) dan memakai Chromium dari sistem. | `mcp/linkedin/index.ts` (impor biasa), `mcp/glints/index.ts` (impor dinamis `await import('playwright')`), `mcp/shared/browser.ts` |
| `unpdf` | `^1.9.1` | Mengekstrak teks dari PDF (impor CV dan PDF LinkedIn). | `services/linkedin-pdf.ts`, `services/pdf-parse-worker.mjs` |
| `crypto-js` | `^4.2.0` | Pustaka kriptografi untuk enkripsi dan dekripsi sesi platform (misalnya cookie LinkedIn). | `services/session-crypto.ts` |
| `@simular-ai/box` | `1.4.0` (dipatok persis, tanpa `^`) | CLI `simular-box` untuk membangunkan mesin worker di Simular. Kode mencari berkas `bin/simular-box.js`-nya lewat `createRequire`, lalu menjalankannya. Komentar di `services/worker-wake.ts` mencatat versi 1.4.0 yang dicoba langsung. Alasan pemakuan versi tidak tertulis (dugaan: menjaga perilaku CLI tetap sama). | `services/worker-wake.ts` |

### 1.4 devDependencies (hanya saat pengembangan dan build)

| Paket | Versi | Fungsi | Dipakai di |
|---|---|---|---|
| `typescript` | `^5.8.0` | Compiler `tsc` (script `build` dan `typecheck`). | Seluruh kode `.ts` |
| `tsx` | `^4.0.0` | Menjalankan TypeScript langsung tanpa build (script `dev`, `mcp:*`, `smoke:portals`, dan semua tes). | Script di `package.json`, dan `scripts/hapus-data-peserta.ts` |
| `@types/node` | `^22.0.0` | Tipe TypeScript untuk API Node.js (`fs`, `crypto`, `process`, dan seterusnya). | Seluruh kode `.ts` |
| `@types/crypto-js` | `^4.2.0` | Tipe TypeScript untuk `crypto-js`. | `services/session-crypto.ts` |
| `eslint` | `^9.0.0` | Alat lint (script `lint`). | Script `lint` |
| `prettier` | `^3.0.0` | Alat format kode (script `format`). | Script `format` |
| `railway` | `3.17.0` (dipatok persis) | Pustaka konfigurasi infrastruktur-sebagai-kode Railway. Alasan versi dipatok tidak tertulis (dugaan: menjaga format IaC tetap sama). | `.railway/railway.ts` (`import ... from "railway/iac"`) |

## 2. tsconfig.json

| Opsi | Nilai | Arti |
|---|---|---|
| `target` | `ES2022` | Kode JavaScript hasil kompilasi memakai fitur ES2022 (sesuai Node 22, tidak perlu diturunkan). |
| `module` | `NodeNext` | Sistem modul mengikuti aturan Node modern (ES module dan CommonJS sesuai `type` dan ekstensi berkas). Karena itu impor relatif di kode memakai akhiran `.js`, misalnya `./uuid.js`, walaupun berkas aslinya `.ts`. |
| `moduleResolution` | `NodeNext` | Cara mencari modul mengikuti aturan Node yang sama dengan opsi `module`. |
| `lib` | `["ES2022", "DOM"]` | Daftar tipe bawaan yang tersedia. `DOM` ditambahkan supaya tipe seperti `fetch`, `AbortController`, dan `URL` dikenali. |
| `outDir` | `./dist` | Folder hasil kompilasi. |
| `rootDir` | `./` | Akar sumber: struktur folder dipertahankan di `dist/` (karena itu server dijalankan dari `dist/api/index.js`). |
| `strict` | `false` | Mode ketat TypeScript dimatikan: tipe `any` implisit dan nilai `null` lebih longgar. Akibatnya kode memakai `any` di beberapa tempat. |
| `esModuleInterop` | `true` | Membolehkan `import x from 'modul-commonjs'` untuk paket CommonJS. |
| `skipLibCheck` | `true` | Tidak memeriksa tipe di berkas `.d.ts` milik paket (build lebih cepat). |
| `forceConsistentCasingInFileNames` | `true` | Galat bila nama berkas diimpor dengan huruf besar-kecil yang berbeda dari nama aslinya (mencegah masalah antara macOS/Windows dan Linux). |
| `resolveJsonModule` | `true` | Boleh mengimpor berkas `.json` langsung sebagai modul. |
| `declaration` | `true` | Menghasilkan berkas tipe `.d.ts` di `dist/`. |
| `declarationMap` | `true` | Menghasilkan peta dari `.d.ts` ke sumber `.ts` (navigasi di editor). |
| `sourceMap` | `true` | Menghasilkan peta dari JavaScript ke sumber `.ts` (jejak galat menunjuk ke baris TypeScript). |
| `allowSyntheticDefaultImports` | `true` | Boleh `import x from` pada modul yang tidak punya ekspor default (tipe saja). |
| `noUnusedLocals` | `false` | Variabel lokal yang tidak dipakai tidak dianggap galat. |
| `noUnusedParameters` | `false` | Parameter fungsi yang tidak dipakai tidak dianggap galat. |
| `noImplicitReturns` | `true` | Galat bila sebagian jalur fungsi mengembalikan nilai tetapi jalur lain tidak. |
| `noFallthroughCasesInSwitch` | `true` | Galat bila `case` pada `switch` jatuh ke `case` berikutnya tanpa `break` atau `return`. |
| `include` | `["api/**/*", "mcp/**/*", "services/**/*", "types/**/*"]` | Folder yang ikut dikompilasi dan diperiksa tipenya. Folder `types/` tidak ada di backend saat ini. Folder `tests/`, `scripts/`, dan skrip `*.mjs` di root tidak ikut dikompilasi (tes dan skrip dijalankan lewat `tsx`/`node`). |
| `exclude` | `["node_modules", "dist"]` | Folder yang diabaikan. |

## 3. config/job-boards.json

Dibaca saat server berjalan oleh `loadBoards()` di `services/mcp-registry.ts`. Bila berkas ini tidak ada atau rusak, daftar papan kosong (dengan peringatan di log). Path bisa diganti lewat variabel `JOB_BOARDS_CONFIG`. `Dockerfile` menyalin folder `config/` ke image supaya berkas ini ada di produksi.

| Kunci | Isi |
|---|---|
| `_readme`, `_readme_portal_terbuka` | Catatan manusia. Kunci berawalan garis bawah dilewati oleh pembaca, jadi JSON ini punya "komentar" lewat kunci tersebut. |
| `greenhouse`, `lever`, `ashby`, `workable`, `smartrecruiters`, `breezy`, `teamtailor`, `manatal` | Satu kunci per jenis ATS (sistem pelacakan pelamar). Nilainya daftar papan karier perusahaan, tiap elemen berbentuk `{ slug, name, source }`: `slug` = pengenal perusahaan di URL API ATS, `name` = nama tampilan, `source` = URL tempat slug itu ditemukan. |

## 4. Berkas lain di root backend

| Berkas | Keterangan |
|---|---|
| `package-lock.json` | Daftar versi pasti seluruh paket (hasil `npm install`). Sengaja ikut di git karena `Dockerfile` memakai `npm ci`. Tidak diedit manual. |
| `.dockerignore` | Daftar berkas yang tidak ikut konteks build Docker (rahasia `.env`, `node_modules`, `dist`, `.git`, log, skrip `.ps1`, dan sejenisnya). |
| `seed_*.mjs`, `check_*.mjs`, `probe_*.mjs`, `inspect_schema.mjs`, `verify_*.mjs`, `delete_demo_user.mjs`, `reseed_10_profiles.mjs`, `test_*.mjs`, `run_*.ps1`, `launch_seed.ps1` | Skrip bantu pengembangan dan UAT untuk mengisi dan memeriksa pengguna dummy (`@example.com`) di Supabase. Bukan bagian aplikasi yang berjalan di production. Header tiap berkas menyebut hal ini. |
| `scripts/hapus-data-peserta.ts` | Alat baris perintah untuk menghapus data seorang peserta uji (berkas storage, baris tabel, dan akun Auth). Tanpa `--apply` hanya melaporkan. |
