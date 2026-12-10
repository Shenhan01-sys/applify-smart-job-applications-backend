#!/usr/bin/env node
// Applify - probe live DB: for each table, try select(*) limit 1 and print the
// actual column names (if any row exists) or the PGRST error (schema-cache miss).
// Skrip bantu UAT, bukan bagian aplikasi di production. Hanya membaca.
import { createClient } from "@supabase/supabase-js";

// Klien admin Supabase (kunci service role dari env).
const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },  // Tanpa sesi tersimpan dan tanpa penyegaran token
});

// Tabel yang diperiksa.
const tables = ["profiles", "work_experiences", "education", "user_skills", "user_automation_settings", "subscriptions"];
// Untuk tiap tabel:
for (const t of tables) {
  // Padanan SQL: SELECT * FROM <tabel> LIMIT 1.
  const { data, error } = await admin.from(t).select("*").limit(1);
  // Galat: cetak pesan dan lanjut.
  if (error) { console.log(`[${t}] select error: ${error.message}`); continue; }
  // Nama kolom diambil dari baris pertama; tabel kosong dicetak sebagai "(empty table)".
  const keys = data && data[0] ? Object.keys(data[0]).join(", ") : "(empty table)";
  // Cetak nama kolom.
  console.log(`[${t}] cols: ${keys}`);
}
