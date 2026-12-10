# Peta Kode Backend Applify

Dokumen ini membantu membaca folder `backend` (Fastify + TypeScript) untuk keperluan sidang. Isinya tiga bagian: peta folder, alur permintaan utama, dan daftar endpoint penting beserta file dan service yang dipakai. Semua nama file dan jalur di bawah sudah dicocokkan dengan kode pada saat dokumen ini ditulis. Setiap file `.ts` di `api/` dan `mcp/` juga punya komentar kepala yang menjelaskan peran, posisi dalam alur, dan padanan Laravel-nya.

## 1. Peta folder

```
backend/
├── api/                       Pintu HTTP (setara routes/ + app/Http di Laravel)
│   ├── index.ts               Titik masuk server: membuat Fastify, memasang CORS, header keamanan, auth, mendaftarkan semua rute, lalu listen
│   ├── middleware/auth.ts     authMiddleware: memeriksa JWT Supabase (setara middleware auth)
│   └── routes/                16 file rute, satu file per kelompok endpoint (setara Controller)
├── services/                  Logika bisnis (125 file .ts). Rute memanggil service; service bicara ke Supabase, model AI, atau klien portal
├── mcp/                       Sumber lowongan: 13 klien portal + server MCP
│   ├── server.ts              Server MCP (Model Context Protocol) yang membuka klien portal sebagai tool, dipakai worker
│   ├── shared/                types.ts (JobPosting, BaseMCPClient), utils.ts (pencocokan kata kunci, lokasi, skor),
│   │                          board-cache.ts (cache 5 menit), token-fallback.ts (cari ulang per kata), browser.ts (opsi Chromium)
│   ├── <portal>/index.ts      ashby, breezy, dealls, glints, greenhouse, jobstreet, kalibrr, lever, linkedin, manatal,
│   │                          smartrecruiters, teamtailor, workable
│   ├── smoke-portals.ts       Skrip uji asap manual (npm run smoke:portals), bukan bagian server
│   └── __tests__/             Tes klien portal dengan fixture respons asli
├── config/job-boards.json     Daftar papan perusahaan per sumber ATS (dibaca lewat mcpRegistry.boardsFor)
├── migrations/                Draf migrasi SQL (nama berawalan DRAFT_), belum tentu sudah dijalankan
├── docs/                      Catatan tes E2E dan beberapa draf SQL
├── scripts/                   Skrip satu kali (mis. hapus-data-peserta.ts)
├── tests/                     Tes otomatis (242 file tests/*.test.ts); tests/integration (10 file) untuk tes integrasi
├── package.json               Skrip: dev, build, start, test, typecheck, mcp:jobs, smoke:portals
├── Dockerfile, docker-compose.yml, ecosystem.config.cjs, nginx.conf, deploy.sh, aws-*.sh
│                              Berkas untuk menjalankan dan men-deploy server
└── *.mjs, *.ps1              Skrip bantu pengembangan mandiri (seeding data uji, cek profil, uji alur); tidak diimpor oleh api/ atau services/
```

Beberapa service yang paling sering disebut:

| Service | Fungsi singkat |
| --- | --- |
| `services/automation.service.ts` | Otak pencarian lowongan: membaca pengaturan pengguna, memanggil agregator, menyimpan hasil |
| `services/job-aggregation.service.ts` | `aggregateJobs`: menjalankan banyak klien portal, menyaring lokasi dan kata kunci, memberi peringkat |
| `services/mcp-registry.ts` | Mendaftarkan 13 klien portal dan membaca `config/job-boards.json` |
| `services/job-ingest.service.ts` | `ingestJobs`: menyimpan lowongan ke tabel `jobs` dan menghitung skor kecocokan |
| `services/queue.service.ts` | Memasukkan tugas ke tabel `automation_queue` (`addApprovedApplyJob`, `addApprovedExtensionApplyJob`, `addUserJob`) |
| `services/ai-pipeline.service.ts` | Surat lamaran, jawaban formulir, ekstraksi skill, analisis kecocokan, CV |
| `services/apply-channel.ts` | Menentukan kanal pengiriman lamaran (worker, ekstensi, email, manual) |
| `services/approval-*.ts` | Kartu jawaban, penyuntingan, regenerasi, dan pemulihan klaim pada alur persetujuan |
| `services/extension-*.ts` | Token ekstensi, rencana pengisian formulir, antrean dan runner ekstensi |
| `services/session-crypto.ts`, `token-crypto.ts`, `byok-crypto.ts` | Enkripsi sesi portal, token Gmail, dan kunci LLM pengguna |
| `services/notifications.service.ts`, `notification-dispatcher.service.ts`, `kapso-whatsapp.service.ts` | Notifikasi email, WhatsApp, dan dalam aplikasi |
| `services/rate-limit.service.ts` | Batas lamaran per platform dan per hari |

## 2. Alur permintaan utama

Siklus satu permintaan di Fastify, dibandingkan dengan Laravel:

| Tahap Fastify | Di Applify | Padanan Laravel |
| --- | --- | --- |
| Rute dicocokkan lewat prefix | `app.register(rute, { prefix: '/api/jobs' })` di `api/index.ts` | `Route::prefix('api/jobs')->group()` |
| Hook global: plugin CORS, penjaga badan JSON kosong (`onRequest`); header keamanan ditambahkan pada tahap `onSend` | Dipasang di `api/index.ts` (`installEmptyJsonBodyGuard`, `installSecurityHeaders`) | Middleware global (`HandleCors`, header keamanan) |
| Badan permintaan di-parse | Parser JSON bawaan Fastify; beberapa rute memasang `bodyLimit` sendiri | Pembacaan body oleh framework |
| Hook `preHandler` `authMiddleware` | Hanya untuk rute di blok ber-auth; mengisi `request.user` | Middleware `auth` / `auth:sanctum` |
| Validasi | Manual di dalam handler (tanpa `schema:`); jawaban 400 bila salah | `FormRequest` |
| Handler | Fungsi `async (request, reply)` per endpoint | Method Controller |
| Service dan Supabase | Handler memanggil service; query selalu memfilter `user_id` | Service class + Eloquent / Query Builder |
| Serialisasi dan respons | `return { ... }` atau `reply.status(n).send(...)` menjadi JSON | `Resource` / `response()->json()` |

Alur dari frontend sampai database atau antrean worker:

```
Frontend (React, login lewat Supabase Auth, memegang JWT)
   │  HTTPS, header  Authorization: Bearer <JWT>
   ▼
api/index.ts  (Fastify)
   ├─ CORS, header keamanan, penjaga JSON kosong
   ├─ Blok ber-auth: preHandler authMiddleware  ──►  Supabase Auth getUser(token)  (401 / 503 bila gagal)
   └─ Rute di api/routes/*.ts  ──►  validasi manual  ──►  handler
                                                           │
                                                           ▼
                                                    services/*.ts
                                                           │
            ┌──────────────────────────────┬───────────────┴──────────────┬────────────────────────┐
            ▼                              ▼                              ▼                        ▼
   Supabase (service-role,        Klien portal (mcp/*)           Model AI                 Tabel automation_queue
   filter user_id)                lewat mcpRegistry              (ai-pipeline)            (antrean berbasis database)
                                                                                                   │
                                                                          ┌────────────────────────┴───────────┐
                                                                          ▼                                    ▼
                                                              Worker (folder worker/)              Ekstensi browser
                                                              mengambil tugas `apply`              mengambil tugas `extension_apply`
                                                                                                   lewat /api/extension/jobs/claim
```

Tiga jalur yang paling penting:

1. **Cari lowongan.** Frontend memanggil `POST /api/automation/search` (`api/routes/automation.ts`). Rute meneruskan ke `automationService.searchJobs` (`services/automation.service.ts`), yang membaca pengaturan pengguna, memanggil `aggregateJobs` (`services/job-aggregation.service.ts`), lalu klien portal di `mcp/<portal>/index.ts` lewat `mcpRegistry`. Hasil disaring dan diberi skor, kemudian `ingestJobs` menyimpannya ke tabel `jobs`. Worker memakai jalur yang berbeda untuk pencarian: ia memanggil tool `search_all_platforms` pada `mcp/server.ts` lewat HTTP.
2. **Lamar dengan persetujuan.** Frontend membuat draf lewat `POST /api/approvals` (`api/routes/approval.ts`), yang menyimpan baris `approval_requests` berstatus `pending` dan belum memasukkan apa pun ke antrean. Pengguna meninjau di halaman /approvals, lalu `POST /api/approvals/:id/approve` mengubah status secara atomik (kunci optimistis pada status `pending`) dan memanggil `queueService.addApprovedApplyJob` atau `addApprovedExtensionApplyJob` (`services/queue.service.ts`). Keduanya menulis ke tabel `automation_queue`. Pada kanal `email_direct` dan `manual`, rute berhenti tanpa mengantre. Worker mengambil tugas `apply`, ekstensi mengambil tugas `extension_apply`; hasilnya dilaporkan kembali lewat rute `mark-sent` atau `report-run`.
3. **Notifikasi.** Notifikasi kanal pengguna (email atau WhatsApp) dikirim lewat `notificationDispatcher` (`services/notification-dispatcher.service.ts`). Worker memicunya saat status lamaran berubah lewat `POST /api/internal/notifications/application-status` (dilindungi bearer rahasia `INTERNAL_NOTIFY_SECRET`, bukan JWT pengguna). Webhook WhatsApp dari Kapso masuk ke `POST /api/notifications/whatsapp/webhook` dan diverifikasi dengan tanda tangan HMAC.

Rute yang berada di luar blok ber-auth (didaftarkan setelah blok itu di `api/index.ts`): `GET /health`, `/api/platforms`, `/api/oauth` (sebagian), `/api/extension`, `/api/extension/agent`, webhook WhatsApp, dan `/api/internal/notifications`. Masing-masing memverifikasi dirinya sendiri atau memang tidak butuh login.

Dokumentasi Swagger (`/docs`) hanya aktif bila `shouldEnableApiDocs` bernilai benar (bawaan: nyala di lokal, mati di produksi).

## 3. Endpoint penting

Kolom "Akses": **JWT** = lewat `authMiddleware` (JWT Supabase pengguna); **publik** = tanpa login; **token ekstensi** = token khusus `ext_tok_v1.*` yang diterbitkan `POST /api/extension/token`.

| Endpoint | Akses | File rute | Service atau tabel utama |
| --- | --- | --- | --- |
| `GET /health` | publik | `api/index.ts` | tidak menyentuh database |
| `GET /api/platforms`, `GET /api/platforms/:name` | publik | `api/routes/platforms.ts` | tabel `job_platforms` |
| `POST /api/automation/search` | JWT | `api/routes/automation.ts` | `automation.service.ts`, `job-aggregation.service.ts`, `mcp-registry.ts`, `job-ingest.service.ts`, tabel `jobs` |
| `GET` dan `PUT /api/automation/settings` | JWT | `api/routes/automation.ts` | `automation-settings.ts`, tabel `user_automation_settings` |
| `GET /api/automation/logs` | JWT | `api/routes/automation.ts` | tabel `application_logs` |
| `GET` dan `POST /api/automation/queue` | JWT | `api/routes/automation.ts` | `queue.service.ts`, tabel `automation_queue` |
| `POST /api/queue/scan`, `/apply`, `/analyze`, `GET /status` | JWT | `api/routes/queue.ts` | `queue.service.ts`, tabel `automation_queue` |
| `POST /api/ai/cover-letter`, `/answer`, `/extract-skills`, `/analyze-match`, `/fill-form`, `/cv`, `/cv/evaluate` | JWT | `api/routes/ai.ts` | `ai-pipeline.service.ts`, `form-autofill.service.ts`, `ai-guard.service.ts`, `claim-guards.ts` |
| `POST /api/approvals` | JWT | `api/routes/approval.ts` | `approval-answers.service.ts`, `apply-channel.ts`, tabel `approval_requests` |
| `GET /api/approvals/pending`, `/history`, `/:id` | JWT | `api/routes/approval.ts` | tabel `approval_requests` |
| `PATCH /api/approvals/:id/cover-letter`, `/answers` | JWT | `api/routes/approval.ts` | `approval-answer-edit.ts` |
| `POST /api/approvals/:id/approve` | JWT | `api/routes/approval.ts` | `queue.service.ts` (menulis `automation_queue`), `approval_requests` |
| `POST /api/approvals/:id/reject`, `/rerun`, `/mark-sent`, `/not-sent`, `/close`, `/regenerate`, `/resolve-claim` | JWT | `api/routes/approval.ts` | `approval-regenerate.service.ts`, `application-status.service.ts`, `notifications.service.ts`, `approval-claim-recovery.ts` |
| `GET /api/sessions`, `POST` dan `DELETE /api/sessions/:platform` | JWT | `api/routes/sessions.ts` | `session-crypto.ts`, tabel `platform_sessions` |
| `GET /api/linkedin/status`, `/instructions`, `POST /import`, `/verify`, `/refresh` | JWT | `api/routes/linkedin-session.ts` | `session-manager.service.ts`, tabel `platform_sessions` |
| `GET /api/llm-keys`, `PUT` dan `DELETE /api/llm-keys/:provider`, `POST /:provider/test` | JWT | `api/routes/llm-keys.ts` | `byok-crypto.ts`, `byok-providers.ts`, `byok-guard.ts` (kunci terenkripsi) |
| `GET /api/rate-limits/status`, `/platform/:name` | JWT | `api/routes/rate-limit.ts` | `rate-limit.service.ts` |
| `POST /api/jobs/applied-status`, `/:id/enrich`, `GET /:id/channel`, `/:id/salary-benchmark`, `POST /off-portal/parse`, `/off-portal/save`, `/backfill` | JWT | `api/routes/jobs.ts` | `applied-status.ts`, `job-detail.service.ts`, `apply-channel.ts`, `salary-benchmark.service.ts`, `off-portal-*.ts`, `job-backfill.service.ts` |
| `POST /api/profile/import/linkedin-pdf` | JWT | `api/routes/profile-import.ts` | `linkedin-pdf.ts`, `linkedin-import.service.ts` (hanya pratinjau, tidak menulis profil) |
| `POST /api/agent/security-code` | JWT | `api/routes/agent-code.ts` | `security-code-guard.ts`, tabel `agent_security_codes` (dibaca worker) |
| `POST /api/agent-runs/:id/reply` | JWT | `api/routes/extension-agent.ts` | `agent-run.service.ts` |
| `GET` dan `PUT /api/notifications/preferences`, `GET /status`, `/in-app`, `POST /in-app/read`, `/whatsapp/request-otp`, `/whatsapp/verify-otp`, `/whatsapp/test`, `/telegram/test`, `/application-status` | JWT | `api/routes/notifications.ts` (`notificationRoutes`) | `notifications.service.ts`, `in-app-notifications.service.ts`, `kapso-whatsapp.service.ts` |
| `POST /api/notifications/whatsapp/webhook` | publik, tanda tangan HMAC | `api/routes/notifications.ts` (`whatsappWebhookRoutes`) | `kapso-whatsapp.service.ts`, `replay-guard.service.ts` |
| `POST /api/internal/notifications/application-status` | bearer `INTERNAL_NOTIFY_SECRET` | `api/routes/notifications.ts` (`internalNotificationRoutes`) | `notification-dispatcher.service.ts` |
| `POST /api/oauth/google/init` | JWT (diperiksa di dalam rute) | `api/routes/oauth.ts` | `token-crypto.ts` |
| `GET /api/oauth/google/start`, `/google/callback` | publik (pengalihan browser, dijaga tiket dan state bertanda tangan) | `api/routes/oauth.ts` | `token-crypto.ts`, tabel `platform_sessions` (platform `gmail`) |
| `GET /api/oauth/status`, `POST /disconnect` | JWT (diperiksa di dalam rute) | `api/routes/oauth.ts` | tabel `platform_sessions` |
| `POST /api/extension/token`, `/revoke-all` | JWT utama | `api/routes/extension.ts` | `extension-token.ts` |
| `GET /api/extension/pending-approvals`, `POST /plan-form`, `/answers`, `/authorize-submit`, `/classify-submit`, `/report-run`, `/auto-submit-stop`, `GET /documents/:approvalId/:kind` | token ekstensi | `api/routes/extension.ts` | `extension-planner.ts`, `extension-runner.ts`, `extension-documents.ts`, `extension-answers.ts`, `submit-classifier.service.ts` |
| `POST /api/extension/jobs/claim`, `/jobs/:id/heartbeat`, `/jobs/:id/release` | token ekstensi | `api/routes/extension.ts` | `extension-queue.ts`, tabel `automation_queue` |
| `POST /api/extension/agent/start`, `/step`, `/stop` | token ekstensi | `api/routes/extension-agent.ts` | `agent-loop.ts`, `agent-model.ts`, `agent-run.service.ts` |

## 4. Cara menjalankan dan menguji

Perintah berikut ada di `package.json`:

1. `npm run dev` menjalankan server dengan `tsx watch api/index.ts`.
2. `npm run build` lalu `npm start` menjalankan hasil kompilasi (`dist/api/index.js`).
3. `npm test` menjalankan tes di `tests/*.test.ts` dan `mcp/__tests__/*.test.ts`; `npm run test:integration` menjalankan tes integrasi.
4. `npm run typecheck` memeriksa tipe tanpa menghasilkan berkas.
5. `npm run mcp:jobs` menjalankan server MCP lewat stdio; `npm run mcp:jobs:http` lewat HTTP.
6. `npm run smoke:portals` menjalankan uji asap agregasi portal (lihat komentar kepala `mcp/smoke-portals.ts` sebelum memakai opsi `--persist`, karena opsi itu menulis ke tabel `jobs`).
