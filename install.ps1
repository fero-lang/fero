# Installs fero, or upgrades it to the latest release (Windows):
#
#   irm https://raw.githubusercontent.com/fero-lang/fero/main/install.ps1 | iex
#   & ([scriptblock]::Create((irm .../install.ps1))) v0.3.0     (a given release)
#
# The release's package (bin\fero.exe and lib\std) goes to $env:FERO_HOME
# (%USERPROFILE%\.fero by default), replacing what is there; its SHA-256 is
# checked against the release's SHA256SUMS; its bin is added to the user's
# PATH.

param([string]$Version = "")

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$repo = "https://github.com/fero-lang/fero"
$ferohome = if ($env:FERO_HOME) { $env:FERO_HOME } else { Join-Path $env:USERPROFILE ".fero" }

if (-not [Environment]::Is64BitOperatingSystem) { throw "fero install: no release for 32-bit Windows" }
$arch = $env:PROCESSOR_ARCHITECTURE
if ($arch -ne "AMD64" -and $arch -ne "ARM64") { throw "fero install: no release for $arch" }
# (Windows on Arm runs the x64 package.)

if ($Version -eq "") {
    # The latest release: where /releases/latest redirects (.../tag/vX).
    $r = Invoke-WebRequest -Uri "$repo/releases/latest" -Method Head -UseBasicParsing
    $url = if ($r.BaseResponse.ResponseUri) { $r.BaseResponse.ResponseUri.AbsoluteUri } else { $r.BaseResponse.RequestMessage.RequestUri.AbsoluteUri }
    $Version = $url.Split("/")[-1]
    if (-not $Version.StartsWith("v")) { throw "fero install: no release found at $repo" }
}

$pkg = "fero-$Version-windows-x64"
$tmp = Join-Path ([IO.Path]::GetTempPath()) ("fero-install-" + [Guid]::NewGuid())
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    Write-Host "Downloading $pkg"
    $zip = Join-Path $tmp "$pkg.zip"
    $sums = Join-Path $tmp "SHA256SUMS"
    $pkgUrl = "$repo/releases/download/$Version/$pkg.zip"
    $sumsUrl = "$repo/releases/download/$Version/SHA256SUMS"
    $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
    try {
        if ($curl) {
            $curlArgs = @("-fL", "--retry", "5", "--retry-delay", "3", "-o", $zip, $pkgUrl)
            if (-not [Console]::IsErrorRedirected -and -not $env:CI) {
                $curlArgs = @("-fL", "--progress-bar", "--retry", "5", "--retry-delay", "3", "-o", $zip, $pkgUrl)
            } else {
                $curlArgs = @("-fsSL", "--retry", "5", "--retry-delay", "3", "-o", $zip, $pkgUrl)
            }
            & $curl.Source @curlArgs
            if ($LASTEXITCODE -ne 0) { throw "curl failed with exit code $LASTEXITCODE" }
            & $curl.Source -fsSL --retry 5 --retry-delay 3 -o $sums $sumsUrl
            if ($LASTEXITCODE -ne 0) { throw "curl failed with exit code $LASTEXITCODE" }
        } else {
            Invoke-WebRequest -Uri $pkgUrl -OutFile $zip -UseBasicParsing
            Invoke-WebRequest -Uri $sumsUrl -OutFile $sums -UseBasicParsing
        }
    } catch {
        throw "fero install: no package $pkg in release $Version"
    }
    $want = ""
    foreach ($line in Get-Content $sums) {
        $f = $line -split "\s+"
        if ($f.Length -ge 2 -and $f[1] -eq "$pkg.zip") { $want = $f[0].ToLower() }
    }
    $got = (Get-FileHash -Algorithm SHA256 $zip).Hash.ToLower()
    if ($want -eq "" -or $want -ne $got) { throw "fero install: checksum mismatch for $pkg.zip" }
    Expand-Archive -Path $zip -DestinationPath $tmp -Force

    # Replace bin\fero.exe and lib\std while preserving other user-installed binaries in bin\.
    New-Item -ItemType Directory -Force -Path (Join-Path $ferohome "bin") | Out-Null
    # (FERO_HOME may be a prefix whose lib holds other files.)
    New-Item -ItemType Directory -Force -Path (Join-Path $ferohome "lib") | Out-Null
    $dstStd = Join-Path (Join-Path $ferohome "lib") "std"
    if (Test-Path $dstStd) { Remove-Item -Recurse -Force $dstStd }
    Move-Item (Join-Path (Join-Path (Join-Path $tmp $pkg) "lib") "std") $dstStd
    $dstBin = Join-Path (Join-Path $ferohome "bin") "fero.exe"
    if (Test-Path $dstBin) { Remove-Item -Force $dstBin }
    Move-Item (Join-Path (Join-Path (Join-Path $tmp $pkg) "bin") "fero.exe") $dstBin
} finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
Write-Host "fero $Version installed in $ferohome"

$bin = Join-Path $ferohome "bin"
$path = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not $path) { $path = "" }
if (-not ($path.Split(";") -contains $bin)) {
    [Environment]::SetEnvironmentVariable("Path", ($bin + ";" + $path).TrimEnd(";"), "User")
    Write-Host "Added $bin to your PATH (new terminals see it)"
}
