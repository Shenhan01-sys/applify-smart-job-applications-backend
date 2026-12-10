#!/usr/bin/env node
// Skrip bantu UAT, bukan bagian aplikasi di production. MENULIS baris subscriptions milik satu pengguna dummy untuk menguji nilai paket yang diterima database.
// Impor pembuat klien Supabase.
import { createClient } from "@supabase/supabase-js";
// Klien admin Supabase (kunci service role dari env), tanpa sesi tersimpan.
const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
// Ambil sampai 1000 pengguna Auth.
const { data: lu } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
// Pengguna dummy pertama (email @example.com).
const demo = (lu.users || []).find((u) => u.email && u.email.endsWith("@example.com"));
// Tidak ada pengguna dummy: cetak pesan dan keluar tanpa galat.
if (!demo) { console.log("no demo user"); process.exit(0); }
// Daftar paket uji.
const plans = [
  { plan_name: "Free", ai_model_tier: "free" },  // Paket Free dengan tier model AI free
  { plan_name: "Pro", ai_model_tier: "pro" },  // Paket Pro dengan tier model AI pro
  { plan_name: "Annual", ai_model_tier: "pro" },  // Paket Annual dengan tier model AI pro
];
// Untuk tiap paket:
for (const p of plans) {
  // Upsert (insert, atau update bila sudah ada) satu baris subscriptions pengguna dummy dengan status aktif dan kuota uji.
  const { error } = await admin.from("subscriptions").upsert({ user_id: demo.id, ...p, status: "active", monthly_quota: 10, used_quota: 0, daily_apply_quota: 10 });
  // Cetak paket beserta hasilnya: ALLOW bila diterima, REJECT bila ditolak.
  console.log(JSON.stringify(p), error ? "REJECT " + error.message : "ALLOW");
}
