# Skrip bantu UAT (bukan bagian aplikasi di production): memuat .env di folder ini lalu menjalankan test_10users_apply_api.mjs.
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
# Path berkas log di folder skrip ini.
$log = Join-Path $PSScriptRoot "test_10users_apply_api.log"
# Beri tahu pengguna lokasi log.
Write-Host "Running API form filling test for 10 users... (log: $log)"
# Jalankan uji pengisian formulir lewat API; keluaran ditulis ke layar dan ke berkas log.
node test_10users_apply_api.mjs *>&1 | Tee-Object -FilePath $log
