[CmdletBinding()]
param(
    # Write the bundle's file hashes to this file, to use later as a baseline.
    [string]$OutFile,
    # Compare the bundle with a file written earlier by -OutFile. Any difference fails.
    [string]$BaselineFile
)

# Builds the portable browser bundle (the one embedded in AUDIT.exe) into a temporary folder and lists the SHA-256 of
# every output file. A change that must not alter behavior, such as rewriting import specifiers, must give identical
# hashes: build a baseline before the change with -OutFile, then build again after it with -BaselineFile.

$ErrorActionPreference = "Stop"
$projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")).Path
$vite = Join-Path $projectRoot "node_modules\.bin\vite.cmd"
if (-not (Test-Path -LiteralPath $vite)) { throw "Vite is not installed. Run pnpm install --frozen-lockfile first." }
if (-not $OutFile -and -not $BaselineFile) { throw "Give -OutFile, -BaselineFile, or both." }

$temporaryBase = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath())
$outDir = Join-Path $temporaryBase ("audit-bundle-compare-" + [Guid]::NewGuid().ToString("N"))

try {
    Push-Location $projectRoot
    try { & $vite build --config vite.portable.config.ts --outDir $outDir --emptyOutDir --logLevel warn }
    finally { Pop-Location }
    if ($LASTEXITCODE -ne 0) { throw "The portable bundle build failed." }

    $prefixLength = $outDir.TrimEnd([System.IO.Path]::DirectorySeparatorChar).Length + 1
    $lines = @(Get-ChildItem -LiteralPath $outDir -Recurse -File | ForEach-Object {
        $relative = $_.FullName.Substring($prefixLength).Replace([System.IO.Path]::DirectorySeparatorChar, '/')
        "{0}  {1}" -f (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant(), $relative
    } | Sort-Object { $_.Substring(66) })
    if ($lines.Count -eq 0) { throw "The portable bundle build wrote no files." }

    if ($OutFile) {
        Set-Content -LiteralPath $OutFile -Value $lines -Encoding ascii
        Write-Host "Wrote $($lines.Count) bundle file hashes to $OutFile."
    }
    if ($BaselineFile) {
        $baseline = @(Get-Content -LiteralPath $BaselineFile | Where-Object { $_ })
        $differences = @(Compare-Object -ReferenceObject $baseline -DifferenceObject $lines)
        if ($differences.Count -gt 0) {
            foreach ($difference in $differences) {
                $side = if ($difference.SideIndicator -eq "<=") { "baseline only" } else { "this build only" }
                Write-Host ("  {0}: {1}" -f $side, $difference.InputObject)
            }
            throw "The portable bundle differs from the baseline in $($differences.Count) line(s)."
        }
        Write-Host "The portable bundle is identical to the baseline ($($lines.Count) files)."
    }
}
finally {
    if (Test-Path -LiteralPath $outDir) { Remove-Item -LiteralPath $outDir -Recurse -Force }
}
