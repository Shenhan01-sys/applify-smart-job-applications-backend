// Tes unit untuk services/queue.service.ts: batas lamaran per platform (PlatformLimiter) sebelum tugas masuk antrean automation_queue.
// Jenis: unit dengan FakeDb dan pembatas palsu. Jalankan: npx tsx --test tests/queue-platform-limit.test.ts
// Padanan Laravel: tes job dispatch dengan RateLimiter di-mock (Queue::fake + mock limiter).
import { test } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { FakeDb } from './helpers/fakeDb.ts'  // database palsu di memori
import { QueueService, type PlatformLimiter } from '../services/queue.service.ts'  // QueueService = penambah tugas ke antrean; PlatformLimiter = antarmuka pembatas
import { PlatformLimitReachedError, clientErrorReply } from '../services/queue-guard.ts'  // galat khusus saat batas tercapai, dan pembuat balasan HTTP untuk klien

const FUTURE = '2999-01-01T00:00:00.000Z'  // tanggal kedaluwarsa jauh di depan supaya persetujuan tidak dianggap kedaluwarsa
// Pabrik: baris persetujuan (approval_requests) berstatus approved untuk platform tertentu.
const approval = (platform: string | null) => ({
  id: 'a1', user_id: 'u1', job_id: 'j1', application_id: null, status: 'approved', expires_at: FUTURE, platform,  // baris persetujuan palsu: approved milik u1
})
// Pembatas palsu: mencatat panggilan (platform, user) dan mengembalikan diizinkan atau tidak sesuai parameter.
const limiter = (allowed: boolean, calls: Array<[string, string]> = []): PlatformLimiter => ({
  async checkPlatformLimit(platform, userId) {  // dipanggil layanan sebelum menambah tugas
    calls.push([platform, userId])  // catat platform dan pengguna
    return { allowed, remaining: allowed ? 5 : 0, resetAt: new Date(Date.now() + 3600_000) }  // balas diizinkan atau tidak, dengan sisa dan waktu reset
  },
})

// Perilaku: batas platform tercapai membuat penambahan ditolak dan tidak ada baris antrean yang tertulis.
test('addApprovedApplyJob: batas platform tercapai -> PlatformLimitReachedError dan tidak ada baris antrean', async () => {
  const db = new FakeDb({ approval_requests: [approval('JobStreet')] })  // persetujuan untuk JobStreet
  const calls: Array<[string, string]> = []  // penampung panggilan pembatas
  const svc = new QueueService(db as any, limiter(false, calls))  // layanan memakai pembatas yang selalu menolak
  await assert.rejects(svc.addApprovedApplyJob('u1', 'a1'), (e: any) => e instanceof PlatformLimitReachedError && e.code === 'platform_limit_reached' && e.statusCode === 429)  // harus ditolak dengan PlatformLimitReachedError
  assert.deepEqual(calls, [['jobstreet', 'u1']])  // pembatas dipanggil dengan nama platform huruf kecil dan user
  assert.equal(((db as any).tables?.automation_queue ?? []).length, 0)  // tabel antrean kosong
})

// Perilaku: jalur ekstensi (isi formulir di browser pengguna) juga dibatasi.
test('addApprovedExtensionApplyJob juga dibatasi', async () => {
  const db = new FakeDb({ approval_requests: [approval('glints')] })  // persetujuan untuk Glints
  const svc = new QueueService(db as any, limiter(false))  // layanan dengan pembatas yang menolak
  await assert.rejects(svc.addApprovedExtensionApplyJob('u1', 'a1'), PlatformLimitReachedError)  // ditolak dengan galat yang sama
})

// Perilaku: batas belum tercapai, tugas masuk antrean dan mendapat id.
test('batas belum tercapai -> job masuk antrean', async () => {
  const db = new FakeDb({ approval_requests: [approval('kalibrr')] })  // persetujuan untuk Kalibrr
  const svc = new QueueService(db as any, limiter(true))  // layanan dengan pembatas yang mengizinkan
  const { id } = await svc.addApprovedApplyJob('u1', 'a1')  // tambah tugas, ambil id
  assert.ok(id)  // id tugas terbentuk
})

// Perilaku: persetujuan tanpa platform tidak memanggil pembatas sama sekali.
test('platform kosong tidak memanggil pembatas', async () => {
  const db = new FakeDb({ approval_requests: [approval(null)] })  // persetujuan tanpa platform
  const calls: Array<[string, string]> = []
  const svc = new QueueService(db as any, limiter(false, calls))  // pembatas yang akan menolak (tapi tidak dipanggil)
  await svc.addApprovedApplyJob('u1', 'a1')  // tambah tugas
  assert.equal(calls.length, 0)  // pembatas tidak dipanggil
})

// Perilaku: addApplyJob (isi tanpa kirim) dan addScanJob (cari lowongan) bukan lamaran terkirim, jadi tidak kena batas.
test('addApplyJob (isi formulir tanpa kirim) dan addScanJob tidak melewati batas platform', async () => {
  const db = new FakeDb()  // database kosong
  const calls: Array<[string, string]> = []
  const svc = new QueueService(db as any, limiter(false, calls))  // layanan dengan pembatas penolak
  await svc.addScanJob('u1', { keywords: 'x' })  // tugas pencarian
  await svc.addApplyJob('u1', { job_id: 'j1' })  // tugas isi formulir
  assert.equal(calls.length, 0)  // tetap tanpa panggilan pembatas
})

// Perilaku: galat batas platform dipetakan ke HTTP 429 dengan pesan Indonesia.
test('clientErrorReply: 429 platform_limit_reached berbahasa Indonesia', () => {
  const r = clientErrorReply(new PlatformLimitReachedError('jobstreet'))  // bentuk balasan HTTP dari galat batas
  assert.equal(r?.statusCode, 429)  // status 429 (Too Many Requests)
  assert.equal(r?.body.code, 'platform_limit_reached')  // kode galat untuk klien
  assert.match(r!.body.error, /Batas lamaran ke jobstreet/)  // pesan menyebut platformnya
})
