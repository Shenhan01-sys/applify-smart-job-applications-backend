# Skrip bantu UAT (bukan bagian aplikasi di production): memuat .env di folder ini lalu menjalankan ulang test_10users_ai.mjs, dengan log ke berkas.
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
$log = Join-Path $PSScriptRoot "retry_failed_users.log"
# Beri tahu pengguna lokasi log.
Write-Host "Retrying failed users with alternative models... (log: $log)"
# Jalankan uji; semua keluaran (*>&1) ditulis ke layar dan ke berkas log lewat Tee-Object.
node test_10users_ai.mjs *>&1 | Tee-Object -FilePath $log
