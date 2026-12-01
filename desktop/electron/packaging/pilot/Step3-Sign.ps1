#Requires -Version 7
#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Pilot step 3: check both packages against the run's identity, create a test
  certificate, trust it in LocalMachine\TrustedPeople, sign a copy of A and
  package B, and verify both signatures.
.DESCRIPTION
  Changes the machine: adds a self-signed certificate to CurrentUser\My and
  LocalMachine\TrustedPeople (never Trusted Root). Its thumbprint is saved in
  <Run>\thumbprint.txt so Cleanup.ps1 removes exactly this certificate.

  Before anything is created or signed, both packages are checked against
  <Run>\identity.json (the owner's identity, recorded at build time): package
  name, publisher, x64, and each package's own build version, with B newer
  than A. The certificate's subject is the run's publisher.

  A's unsigned package in <Run>\upload is the upload candidate and is never
  modified: its hash must match upload\candidate.json before and after. The
  test signature goes on a copy in <Run>\A. B is signed in place (it is never
  uploaded). <Run>\signed-packages.csv records, for each, the unsigned and
  signed SHA-256. Last of all, <Run>\signed.json records each signed file,
  its SHA-256 and its block-map hash; steps 5, 6, 8 and cleanup require it,
  so a step 3 that stopped part-way leaves nothing they will use.
#>
param([Parameter(Mandatory)][string]$Run)
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'PilotCommon.psm1') -Force
$pilot = Resolve-PilotRun $Run
$identity = Get-PilotIdentity

$signtool = Get-ChildItem 'C:\Program Files (x86)\Windows Kits\10\bin\10.*\x64\signtool.exe' -ErrorAction SilentlyContinue |
            Sort-Object FullName -Descending | Select-Object -First 1
if (-not $signtool) { throw 'signtool.exe not found: install the Windows SDK.' }
if (Test-Path "$pilot\thumbprint.txt") { throw 'This run already has a test certificate.' }
if (@(Get-ChildItem -LiteralPath "$pilot\A" -Filter '*.msix' -File).Count) { throw 'A already has a package; this run was signed before.' }

# Check before creating or signing anything.
$candidate = Get-PilotUploadCandidate $pilot
if ([bool]$candidate.Record.uploadable -eq [bool]$identity.placeholder) { throw 'upload\candidate.json and identity.json disagree about the identity.' }
$b = Get-PilotPackage $pilot B
$ma = Assert-PilotPackageIdentity $pilot A $candidate.File.FullName
$mb = Assert-PilotPackageIdentity $pilot B $b.FullName
if ([version]$mb.Version -le [version]$ma.Version) { throw "B ($($mb.Version)) is not newer than A ($($ma.Version))." }
$bUnsigned = (Get-FileHash -LiteralPath $b.FullName -Algorithm SHA256).Hash
"Identity checked: $($identity.name) / $($identity.publisher), x64; A $($ma.Version), B $($mb.Version)"

$aCopy = Join-Path "$pilot\A" $candidate.File.Name
Copy-Item -LiteralPath $candidate.File.FullName -Destination $aCopy
if ((Get-FileHash -LiteralPath $aCopy -Algorithm SHA256).Hash -ne $candidate.Hash) { throw 'The copy of A does not match the upload candidate.' }

# Subject must equal the run's publisher.
$cert = New-SelfSignedCertificate -Type Custom -Subject $identity.publisher `
  -KeyUsage DigitalSignature -FriendlyName 'SciREPL MSIX local test' `
  -CertStoreLocation Cert:\CurrentUser\My `
  -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.3', '2.5.29.19={text}')
$thumb = $cert.Thumbprint
Set-Content "$pilot\thumbprint.txt" $thumb   # Cleanup.ps1 removes only this certificate
Export-Certificate -Cert $cert -FilePath "$pilot\scirepl-test.cer" | Out-Null
Import-Certificate -FilePath "$pilot\scirepl-test.cer" -CertStoreLocation Cert:\LocalMachine\TrustedPeople | Out-Null

$signed = @{}
foreach ($p in @(
    [pscustomobject]@{ Which = 'A'; Path = $aCopy; Unsigned = $candidate.Hash },
    [pscustomobject]@{ Which = 'B'; Path = $b.FullName; Unsigned = $bUnsigned })) {
  $name = Split-Path $p.Path -Leaf
  & $signtool.FullName sign /fd SHA256 /sha1 $thumb $p.Path
  if ($LASTEXITCODE -ne 0) { throw "Signing $name failed (exit $LASTEXITCODE)." }
  & $signtool.FullName verify /pa $p.Path
  if ($LASTEXITCODE -ne 0) { throw "The signature on $name did not verify under the test trust setup (exit $LASTEXITCODE)." }
  $signer = (Get-AuthenticodeSignature $p.Path).SignerCertificate
  if (-not $signer -or $signer.Thumbprint -ne $thumb) { throw "$name is signed by '$($signer.Thumbprint)', not the test certificate $thumb." }
  Assert-PilotPackageIdentity $pilot $p.Which $p.Path | Out-Null
  $signedHash = (Get-FileHash -LiteralPath $p.Path -Algorithm SHA256).Hash
  [pscustomobject]@{
    Which = $p.Which; UnsignedHash = $p.Unsigned; SignedHash = $signedHash; Path = $p.Path
  } | Export-Csv "$pilot\signed-packages.csv" -Append -NoTypeInformation
  $signed[$p.Which] = [ordered]@{
    dir = $p.Which; name = $name; sha256 = $signedHash; unsignedSha256 = $p.Unsigned
    blockMapSha256 = (Get-MsixEntryHash $p.Path)
  }
}

# The upload candidate must be byte for byte what was built.
Get-PilotUploadCandidate $pilot | Out-Null
# Only now: the record later steps require.
[ordered]@{ complete = $true; thumbprint = $thumb; A = $signed['A']; B = $signed['B'] } |
  ConvertTo-Json | Set-Content -LiteralPath "$pilot\signed.json"
"Signed and verified test copies with $thumb. Upload candidate unchanged: $($candidate.File.FullName) (SHA-256 $($candidate.Hash))"
