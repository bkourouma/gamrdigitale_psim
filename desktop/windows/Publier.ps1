# Publier.ps1 - Construit PsimAlerte.exe (un seul fichier, Windows 64 bits).
#
# Usage, depuis le dossier desktop\windows :
#   powershell -ExecutionPolicy Bypass -File Publier.ps1
#
# Le script verifie que dotnet (SDK .NET 8) est installe, lance les tests,
# puis publie PsimAlerte.exe dans le dossier "publication".
#
# ATTENTION : la premiere publication telecharge les composants d'execution
# Microsoft depuis nuget.org. Une connexion Internet est donc necessaire.
# Aucun paquet tiers n'est utilise.

$ErrorActionPreference = 'Stop'

$racine = $PSScriptRoot
if (-not $racine) {
    $racine = (Get-Location).Path
}

$projetApp   = Join-Path $racine 'PsimAlerte\PsimAlerte.csproj'
$projetTests = Join-Path $racine 'PsimAlerte.Tests'
$sortie      = Join-Path $racine 'publication'
$exe         = Join-Path $sortie 'PsimAlerte.exe'

function Invoke-Etape {
    param(
        [string]$Titre,
        [string[]]$Arguments
    )
    Write-Host ''
    Write-Host "==> $Titre" -ForegroundColor Cyan
    & dotnet @Arguments
    if ($LASTEXITCODE -ne 0) {
        Write-Host "ERREUR : l'etape '$Titre' a echoue (code $LASTEXITCODE). Publication arretee." -ForegroundColor Red
        exit $LASTEXITCODE
    }
}

# 1. Verifier que dotnet est present.
$dotnet = Get-Command dotnet -ErrorAction SilentlyContinue
if (-not $dotnet) {
    Write-Host "ERREUR : dotnet est introuvable. Installez le SDK .NET 8 puis relancez ce script." -ForegroundColor Red
    exit 1
}

# 2. Tests.
Invoke-Etape -Titre 'Tests' -Arguments @(
    'run', '--project', $projetTests, '-c', 'Release'
)

# 3. Publication.
Invoke-Etape -Titre 'Publication de PsimAlerte.exe' -Arguments @(
    'publish', $projetApp,
    '-c', 'Release',
    '-r', 'win-x64',
    '--self-contained', 'true',
    '-p:PublishSingleFile=true',
    '-p:IncludeNativeLibrariesForSelfExtract=true',
    '-p:EnableCompressionInSingleFile=true',
    '-p:DebugType=none',
    '-o', $sortie
)

if (-not (Test-Path -LiteralPath $exe)) {
    Write-Host "ERREUR : PsimAlerte.exe est introuvable dans $sortie." -ForegroundColor Red
    exit 1
}

Write-Host ''
Write-Host 'Publication terminee.' -ForegroundColor Green
Write-Host "Fichier a copier sur le poste : $exe"
exit 0
