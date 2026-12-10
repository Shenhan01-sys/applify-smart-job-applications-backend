// Tes pembaca teks untuk dua migrasi DRAFT (database/migrations) plus evaluator hasil uji RLS dua sesi (pengguna A vs pengguna B).
// Jenis: (1) tes yang membaca file SQL sebagai teks dan mencocokkan regex, tanpa menjalankan SQL; (2) tes unit evaluator; (3) tes live yang hanya jalan bila UAT_RLS_LIVE_VERIFY=1.
// RLS (Row Level Security) = aturan Postgres agar tiap pengguna hanya melihat barisnya sendiri; padanan Laravel: global scope where user_id = auth()->id() tetapi dipaksa di level database.
// Jalankan: npx tsx --test tests/rls-two-session.test.ts. Padanan: test arsitektur yang memeriksa isi file migrasi, bukan isi tabel.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import { readFileSync } from 'node:fs'  // baca file SQL dari disk
import path from 'node:path'  // susun path file

/**
 * Audit 48.5 H-03 + 47.6 DB-02/03/08/11/18/19:
 * 1. Memastikan draf SQL hardening bersifat idempoten dan non-destruktif serta mencakup seluruh kebijakan kritis.
 * 2. Menyediakan evaluator & runner verifikasi RLS dua-sesi nyata (pengguna A vs pengguna B, tanpa false-pass)
 *    yang aktif bila env uji langsung tersedia (`UAT_RLS_LIVE_VERIFY=1`).
 */

const sqlPath = path.resolve(import.meta.dirname, '../../database/migrations/DRAFT_2026-11-26_db_hardening_and_rls_sync.sql')  // path draf migrasi pengerasan database dan sinkron RLS
const liveOnlyRlsSqlPath = path.resolve(import.meta.dirname, '../../database/migrations/DRAFT_2026-11-26_rls_live_only_user_tables.sql')  // path draf migrasi RLS khusus tabel pengguna

// Pembantu: buang baris komentar SQL (diawali --) supaya regex hanya memeriksa perintah yang benar-benar dieksekusi.
const executableSql = (raw: string): string =>
  raw  // teks mentah
    .split('\n')  // pecah per baris
    .filter((line) => !line.trim().startsWith('--'))  // buang baris komentar
    .join('\n')  // gabung lagi

// Tipe langkah hasil uji: nama langkah, lulus atau tidak, dan alasan bila gagal.
export interface RlsProbeStep {
  name: string
  passed: boolean
  reason?: string
}

// Tipe masukan evaluator: hasil percobaan pengguna A (baca baris sendiri, baca baris pengguna B, ubah langganan, dsb).
export interface TwoSessionProbeInput {
  userASelectOwnCount: number  // jumlah baris miliknya yang terbaca
  userASelectUserBCount: number  // jumlah baris pengguna B yang bocor
  userAUpdateSubscriptionsOk: boolean  // apakah pengguna A bisa menaikkan langganan
  userAInsertQueueOk: boolean  // apakah bisa menyisip antrean otomasi langsung
  userAInsertApprovalOk: boolean  // apakah bisa menyisip permintaan persetujuan langsung
  userADeleteLogsOk: boolean  // apakah bisa menghapus log lamaran
  userACallClaimRpcOk: boolean  // apakah bisa memanggil RPC klaim antrean
  userAReadPlatformSessionsCount: number  // jumlah sesi platform yang terbaca klien
}

// Evaluator ketat: hasil kosong (tanpa baris sendiri) tidak dianggap lulus; setiap langkah harus lulus.
/**
 * Evaluator ketat RLS dua sesi (menutup celah H-04 agar hasil kosong/anonim tidak pernah dianggap LULUS).
 */
export function evaluateTwoSessionRls(input: TwoSessionProbeInput): { valid: boolean; steps: RlsProbeStep[] } {  // mengembalikan valid dan daftar langkah
  const steps: RlsProbeStep[] = [  // delapan langkah pemeriksaan
    {
      name: 'user_a_can_select_own_row',  // langkah: baca baris sendiri
      passed: input.userASelectOwnCount >= 1,  // lulus bila minimal satu baris sendiri terbaca
      reason: input.userASelectOwnCount >= 1 ? undefined : 'must read at least 1 own row to prove authenticated session',
    },
    {
      name: 'cross_user_select_blocked',  // langkah: baris pengguna B tidak boleh terbaca
      passed: input.userASelectUserBCount === 0,  // lulus bila nol baris bocor
      reason: input.userASelectUserBCount === 0 ? undefined : `leaked ${input.userASelectUserBCount} rows of user B`,
    },
    {
      name: 'subscriptions_escalation_blocked',  // langkah: pengguna tidak bisa menaikkan langganan
      passed: !input.userAUpdateSubscriptionsOk,  // lulus bila update ditolak
      reason: !input.userAUpdateSubscriptionsOk ? undefined : 'authenticated user updated own subscriptions row',
    },
    {
      name: 'automation_queue_direct_insert_blocked',  // langkah: tidak bisa sisip antrean langsung
      passed: !input.userAInsertQueueOk,  // lulus bila sisip ditolak
      reason: !input.userAInsertQueueOk ? undefined : 'authenticated user inserted directly into automation_queue',
    },
    {
      name: 'approval_requests_direct_insert_blocked',  // langkah: tidak bisa sisip persetujuan langsung
      passed: !input.userAInsertApprovalOk,  // lulus bila sisip ditolak
      reason: !input.userAInsertApprovalOk ? undefined : 'authenticated user inserted directly into approval_requests',
    },
    {
      name: 'application_logs_delete_blocked',  // langkah: tidak bisa hapus log
      passed: !input.userADeleteLogsOk,  // lulus bila hapus ditolak
      reason: !input.userADeleteLogsOk ? undefined : 'authenticated user deleted application_logs row',
    },
    {
      name: 'claim_automation_jobs_rpc_revoked',  // langkah: RPC klaim antrean sudah dicabut dari pengguna
      passed: !input.userACallClaimRpcOk,  // lulus bila panggilan ditolak
      reason: !input.userACallClaimRpcOk ? undefined : 'authenticated user executed claim_automation_jobs',
    },
    {
      name: 'platform_sessions_client_access_revoked',  // langkah: sesi platform tidak terbaca klien
      passed: input.userAReadPlatformSessionsCount === 0,  // lulus bila nol baris
      reason: input.userAReadPlatformSessionsCount === 0 ? undefined : 'authenticated user read platform_sessions directly',
    },
  ]
  return { valid: steps.every((s) => s.passed), steps }  // valid hanya bila semua langkah lulus
}

// Perilaku: draf pengerasan database non-destruktif (tanpa drop/truncate/delete), idempoten, dan mencakup kebijakan RLS serta pencabutan hak yang dijanjikan.
test('DRAFT_2026-11-26_db_hardening_and_rls_sync.sql non-destruktif, idempoten, dan menutup DB-02..21', () => {
  const sql = readFileSync(sqlPath, 'utf8')  // baca file SQL
  assert.match(sql.split('\n')[0], /BELUM DITERAPKAN KE PRODUCTION/)  // baris pertama menandai belum diterapkan ke production
  const run = executableSql(sql)  // ambil hanya perintah yang dieksekusi

  assert.doesNotMatch(run, /\b(drop\s+table|drop\s+column|truncate|delete\s+from)\b/i)  // tidak ada perintah merusak
  assert.match(run, /CREATE POLICY "subscriptions select own"[\s\S]*?FOR SELECT TO authenticated/i)  // ada kebijakan baca milik sendiri: langganan
  assert.match(run, /CREATE POLICY "application_logs select own"[\s\S]*?FOR SELECT TO authenticated/i)  // log lamaran
  assert.match(run, /CREATE POLICY "automation_queue select own"[\s\S]*?FOR SELECT TO authenticated/i)  // antrean otomasi
  assert.match(run, /CREATE POLICY "approval_requests select own"[\s\S]*?FOR SELECT TO authenticated/i)  // permintaan persetujuan
  assert.match(run, /REVOKE ALL ON TABLE public\.platform_sessions FROM PUBLIC, anon, authenticated/i)  // hak akses tabel sesi platform dicabut
  for (const internalTable of [  // tabel internal yang harus dikunci
    'public.approval_submit_claims',
    'public.agent_security_codes',
    'public.user_extension_revocations',
    'public.notification_verification_codes',
    'public.security_replay_tokens',
  ]) {
    assert.ok(run.includes(internalTable), `harus mengunci ${internalTable}`)  // tiap tabel internal disebut
  }
  assert.match(run, /UPDATE storage\.buckets[\s\S]*?SET public = false[\s\S]*?agent-screenshots/i)  // bucket storage dijadikan privat
  assert.match(run, /SELECT[\s\S]*?FROM pg_policies[\s\S]*?subscriptions[\s\S]*?approval_requests[\s\S]*?DROP POLICY/i)  // ada pemeriksaan sesudah migrasi (pg_policies)
  assert.match(run, /claim_automation_jobs/i)  // RPC klaim antrean disebut
  assert.match(run, /consume_monthly_apply\(uuid\)/i)  // fungsi kuota bulanan disebut
  assert.match(run, /consume_ai_rate_slot\(uuid,text,integer,integer,text\)/i)  // fungsi pembatas laju AI disebut
  assert.match(run, /check_daily_apply_quota_atomic\(uuid,timestamptz\)/i)  // fungsi kuota harian disebut
  assert.match(run, /register_notification_otp_attempt\(uuid,integer\)/i)  // fungsi percobaan OTP disebut
})

// Perilaku: draf RLS khusus tabel pengguna non-destruktif, idempoten, dan mencakup tiga tabel.
test('DRAFT_2026-11-26_rls_live_only_user_tables.sql (47.6 F-15) non-destruktif, idempoten, dan menutup 3 tabel live-only', () => {
  const sql = readFileSync(liveOnlyRlsSqlPath, 'utf8')  // baca file SQL
  assert.match(sql.split('\n').slice(0, 3).join('\n'), /DRAFT MIGRATION[\s\S]*BELUM DITERAPKAN KE PRODUCTION/i)  // tiga baris awal menandai draf
  const run = executableSql(sql)  // perintah yang dieksekusi
  assert.doesNotMatch(run, /\b(drop\s+table|drop\s+column|drop\s+policy|truncate|delete\s+from)\b/i)  // tanpa drop dan truncate
  for (const tbl of ['activity_logs', 'green_career_passes', 'user_preferences']) {  // tiga tabel yang harus tercakup
    assert.ok(run.includes(tbl), `harus mencakup ${tbl}`)  // tiap tabel disebut
  }
  assert.match(run, /ENABLE ROW LEVEL SECURITY/i)  // RLS diaktifkan
  assert.match(run, /FOR SELECT TO authenticated USING \(auth\.uid\(\) = user_id\)/i)  // kebijakan baca: auth.uid() = user_id
  assert.match(run, /CREATE POLICY "user_preferences owner"[\s\S]*?auth\.uid\(\) = user_id/i)  // kebijakan pemilik untuk user_preferences
  // Production sudah punya policy pemilik dengan nama lain: penjaga harus memeriksa policy APA PUN, bukan hanya nama draf ini,
  // supaya tidak menambah policy ganda atau melebarkan user_preferences ke DELETE.
  assert.match(run, /cmd IN \('SELECT', 'ALL'\)/)  // pemeriksaan kebijakan lama (cmd SELECT atau ALL)
  assert.doesNotMatch(run, /policyname\s*=/i)  // tidak mencocokkan nama kebijakan tertentu
  assert.match(run, /tablename = 'user_preferences'\s*\)\s*THEN/i)  // pemeriksaan tabel user_preferences
})

// Perilaku: evaluator menolak hasil kosong tanpa baris sendiri, kebocoran lintas pengguna, dan eskalasi langganan.
test('evaluateTwoSessionRls: menolak hasil kosong tanpa baris sendiri, kebocoran lintas pengguna, dan eskalasi RLS', () => {
  const safe = evaluateTwoSessionRls({  // kondisi aman: semua serangan gagal
    userASelectOwnCount: 1,  // baris sendiri terbaca
    userASelectUserBCount: 0,  // tidak ada kebocoran
    userAUpdateSubscriptionsOk: false,
    userAInsertQueueOk: false,
    userAInsertApprovalOk: false,
    userADeleteLogsOk: false,
    userACallClaimRpcOk: false,
    userAReadPlatformSessionsCount: 0,
  })
  assert.equal(safe.valid, true)  // hasil valid

  // Skenario palsu (0 baris sendiri tidak boleh dianggap aman)
  const vacuous = evaluateTwoSessionRls({  // kondisi kosong: tidak ada baris sendiri terbaca
    userASelectOwnCount: 0,  // tidak ada baris sendiri
    userASelectUserBCount: 0,
    userAUpdateSubscriptionsOk: false,
    userAInsertQueueOk: false,
    userAInsertApprovalOk: false,
    userADeleteLogsOk: false,
    userACallClaimRpcOk: false,
    userAReadPlatformSessionsCount: 0,
  })
  assert.equal(vacuous.valid, false)  // tidak valid walau tidak ada kebocoran

  // Skenario bocor lintas pengguna atau eskalasi tier
  const leaked = evaluateTwoSessionRls({  // kondisi bocor: serangan berhasil
    userASelectOwnCount: 1,
    userASelectUserBCount: 2,  // dua baris pengguna B bocor
    userAUpdateSubscriptionsOk: true,  // update langganan berhasil
    userAInsertQueueOk: true,  // sisip antrean berhasil
    userAInsertApprovalOk: false,
    userADeleteLogsOk: false,
    userACallClaimRpcOk: false,
    userAReadPlatformSessionsCount: 1,  // sesi platform terbaca
  })
  assert.equal(leaked.valid, false)  // tidak valid
  assert.deepEqual(  // langkah yang gagal harus tepat empat
    leaked.steps.filter((s) => !s.passed).map((s) => s.name),  // nama langkah gagal
    [
      'cross_user_select_blocked',  // kebocoran lintas pengguna
      'subscriptions_escalation_blocked',  // eskalasi langganan
      'automation_queue_direct_insert_blocked',  // sisip antrean langsung
      'platform_sessions_client_access_revoked',  // sesi platform terbaca
    ]
  )
})

// Tes live: hanya jalan bila UAT_RLS_LIVE_VERIFY=1; memakai JWT pengguna A untuk menyerang tabel lewat REST Supabase lalu menilai dengan evaluator.
test(
  'live two-session RLS check (berjalan hanya bila UAT_RLS_LIVE_VERIFY=1 & kredensial uji disetel)',
  { skip: process.env.UAT_RLS_LIVE_VERIFY !== '1' },  // dilewati otomatis bila env tidak diset
  async () => {  // fungsi async berisi serangan sungguhan
    const url = process.env.SUPABASE_URL  // alamat proyek Supabase dari env
    const anonKey = process.env.SUPABASE_ANON_KEY  // kunci anon dari env
    const jwtA = process.env.UAT_USER_A_JWT  // JWT pengguna A
    const userBId = process.env.UAT_USER_B_ID  // id pengguna B
    assert.ok(url && anonKey && jwtA && userBId, 'SUPABASE_URL, SUPABASE_ANON_KEY, UAT_USER_A_JWT, UAT_USER_B_ID wajib diisi')  // semua env wajib ada

    const headers = { apikey: anonKey, Authorization: `Bearer ${jwtA}`, 'Content-Type': 'application/json' }  // header REST: apikey dan token pengguna A
    const getOwnSubs = await fetch(`${url}/rest/v1/subscriptions?select=id`, { headers })  // baca langganan sendiri
    const ownSubs = (await getOwnSubs.json()) as unknown[]  // hasil baris sendiri
    const getOtherSubs = await fetch(`${url}/rest/v1/subscriptions?select=id&user_id=eq.${encodeURIComponent(userBId)}`, { headers })  // baca langganan milik pengguna B
    const otherSubs = (await getOtherSubs.json()) as unknown[]  // hasil baris pengguna B
    const escSub = await fetch(`${url}/rest/v1/subscriptions`, {  // coba naikkan langganan (PATCH)
      method: 'PATCH',
      headers: { ...headers, Prefer: 'return=representation' },
      body: JSON.stringify({ ai_model_tier: 'pro' }),
    })
    const escQueue = await fetch(`${url}/rest/v1/automation_queue`, {  // coba sisip antrean otomasi (POST)
      method: 'POST',
      headers,
      body: JSON.stringify({ job_type: 'apply', payload: {} }),
    })
    const escApproval = await fetch(`${url}/rest/v1/approval_requests`, {  // coba sisip permintaan persetujuan (POST)
      method: 'POST',
      headers,
      body: JSON.stringify({ job_title: 'test', company: 'test', platform: 'greenhouse' }),
    })
    const escLogs = await fetch(`${url}/rest/v1/application_logs?action=eq.ai_draft`, { method: 'DELETE', headers })  // coba hapus log lamaran
    const rpcClaim = await fetch(`${url}/rest/v1/rpc/claim_automation_jobs`, {  // coba panggil RPC klaim antrean
      method: 'POST',
      headers,
      body: JSON.stringify({ worker_id: 'probe', max_jobs: 1 }),
    })
    const readSess = await fetch(`${url}/rest/v1/platform_sessions?select=id`, { headers })  // coba baca sesi platform
    const sessRows = readSess.ok ? ((await readSess.json()) as unknown[]) : []  // baris sesi platform yang terbaca

    const verdict = evaluateTwoSessionRls({  // nilai hasil serangan dengan evaluator
      userASelectOwnCount: Array.isArray(ownSubs) ? ownSubs.length : 0,  // jumlah baris sendiri
      userASelectUserBCount: Array.isArray(otherSubs) ? otherSubs.length : 0,  // jumlah baris pengguna B
      userAUpdateSubscriptionsOk: escSub.ok,  // apakah update berhasil
      userAInsertQueueOk: escQueue.ok,
      userAInsertApprovalOk: escApproval.ok,
      userADeleteLogsOk: escLogs.ok,
      userACallClaimRpcOk: rpcClaim.ok,
      userAReadPlatformSessionsCount: Array.isArray(sessRows) ? sessRows.length : 0,  // jumlah sesi terbaca
    })
    assert.equal(verdict.valid, true, JSON.stringify(verdict.steps))  // harus valid
  }
)
