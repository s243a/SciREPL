#Requires -Version 7
<#
.SYNOPSIS
  Pilot step 6: repeat the clean-install checks, then install package A.
.DESCRIPTION
  Run in a normal (not administrator) window. Afterwards, by hand: start
  SciREPL from the Start menu (portable-canary must not appear), create the
  store-canary notebook and change one setting.

  Gives the run a random RunId, kept in install-record.json and in a marker
  in the package's data folder; step 8 and cleanup act only on an install
  that carries it. If Windows creates the data folder only at first launch,
  the script asks you to start SciREPL and waits for it before marking.
#>
param([Parameter(Mandatory)][string]$Run)
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'PilotCommon.psm1') -Force
Initialize-PilotAppx
$pilot = Resolve-PilotRun $Run

Assert-NoProfileOverride
Assert-PilotNotInstalled 'The pilot package is still installed after WACK: uninstall it first.'
Assert-NoLeftoverData
Assert-NoRealStoreProfile 'A SciREPL-Free-Store folder appeared in the real %APPDATA%.'
Assert-PortableUnchanged $pilot 'The portable profile changed before install (during WACK?).'

$expected = "$((Get-PilotBuildInfo $pilot A).appVersion).0"
$a = Get-PilotSignedPackage $pilot A   # the file step 3 signed, re-hashed now
Assert-PilotPackageIdentity $pilot A $a.FullName | Out-Null   # the run's identity, x64, A's version
Add-AppxPackage $a.FullName
# Check the result rather than trusting error propagation through the
# Windows PowerShell compatibility session.
$installed = @(Get-AppxPackage (Get-PilotPackageName))
if ($installed.Count -ne 1 -or "$($installed[0].Version)" -ne $expected) {
  throw "Expected $expected installed; found [$(($installed | ForEach-Object { "$($_.Version)" }) -join ', ')]."
}
# Mark this install as the run's, so only this run's scripts upgrade or remove it.
Complete-PilotInstall $pilot $expected -OnWaiting {
  Write-Host "Windows hasn't created the package's data folder yet. Start SciREPL from the Start menu now (that is step 1 below); this waits up to 10 minutes."
}
# After marking, so a mismatch leaves an install this run's cleanup can remove.
# (The manifest was already checked before the install.)
if ("$($installed[0].Publisher)" -cne (Get-PilotIdentity).publisher) {
  throw "The installed package's publisher is '$($installed[0].Publisher)', not this run's '$((Get-PilotIdentity).publisher)'. Run Cleanup.ps1."
}
# Now, on this run's own install, the check step 8 and cleanup rely on: in
# this normal window Windows must report a non-Store signature kind and let
# the installed AppxBlockMap.xml be hashed to signed.json's A. If not, the
# guard stays as it is: record the error; cleanup will leave the package.
$pkg = @(Get-AppxPackage (Get-PilotPackageName))[0]
try {
  $blockMap = (Get-FileHash -LiteralPath (Join-Path "$($pkg.InstallLocation)" 'AppxBlockMap.xml') -Algorithm SHA256 -ErrorAction Stop).Hash
} catch {
  throw "This window can't hash the installed AppxBlockMap.xml ($($_.Exception.Message)), so step 8 and cleanup will refuse this install. Record this error."
}
$problem = Get-PilotInstallProblem $pilot $pkg
if ($problem) { throw "The ownership check fails on this run's own install: $problem. Record this; step 8 and cleanup will refuse it." }
"Ownership check: SignatureKind '$($pkg.SignatureKind)', installed block map $blockMap = signed.json A."
"Installed $expected and marked it as this run's install."
