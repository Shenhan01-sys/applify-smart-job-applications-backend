// Skrip bantu UAT, bukan bagian aplikasi di production: menghitung baris tabel profiles dan mencetak lima contoh. Hanya membaca data.
// Impor pembuat klien Supabase.
import { createClient } from "@supabase/supabase-js";
// Alamat proyek Supabase dari variabel lingkungan.
const SUPABASE_URL = process.env.SUPABASE_URL;
// Kunci service role dari variabel lingkungan.
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
// Klien admin tanpa sesi tersimpan.
const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

// Fungsi pemeriksaan.
async function check() {
  // Padanan SQL: SELECT COUNT(*) FROM profiles.
  const { count } = await admin.from("profiles").select("*", { count: "exact", head: true });
  // Cetak jumlah profil.
  console.log("Total profiles in DB:", count);

  // Padanan SQL: SELECT * FROM profiles LIMIT 5.
  const { data } = await admin.from("profiles").select("*").limit(5);
  // Cetak contoh sebagai JSON rapi.
  console.log("Sample profiles:", JSON.stringify(data, null, 2));
}
// Jalankan pemeriksaan; galat dicetak ke console.
check().catch(e => console.error(e));
