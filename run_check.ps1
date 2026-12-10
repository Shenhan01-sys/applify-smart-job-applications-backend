# Skrip bantu UAT (bukan bagian aplikasi di production): memuat .env di folder ini lalu menjalankan check_dummy_profiles.mjs.
# Path berkas .env di folder skrip ini.
$envPath = Join-Path $PSScriptRoot '.env'
# Bila berkasnya ada:
if (Test-Path $envPath) {
  # Baca tiap baris.
  Get-Content $envPath | ForEach-Object {
    # Cocokkan baris NAMA=NILAI.
    if ($_ -match '^(\w+)=(.*)$') {
      # Pasang sebagai variabel lingkungan proses.
      [System.Environment]::SetEnvironmentVariable($Matches[1], $Matches[2])
    }
  }
}
# Jalankan skrip pemeriksa profil dummy.
node check_dummy_profiles.mjs