#Requires -Version 7
# Checks for the MSIX pilot scripts that need PowerShell but not Windows:
# every script parses, and the pure decision functions behave. Prints one JSON
# object per check ({ name, passed, detail }) for msix-pilot-scripts.unit.test.mjs.
param([Parameter(Mandatory)][string]$PilotDir, [Parameter(Mandatory)][string]$Fixture)
$ErrorActionPreference = 'Stop'
function Out-Check([string]$Name, [bool]$Passed, [string]$Detail = '') {
  [pscustomobject]@{ name = $Name; passed = $Passed; detail = $Detail } | ConvertTo-Json -Compress
}

foreach ($f in Get-ChildItem $PilotDir -Include '*.ps1', '*.psm1' -Recurse) {
  $tokens = $null; $errors = $null
  [void][System.Management.Automation.Language.Parser]::ParseFile($f.FullName, [ref]$tokens, [ref]$errors)
  Out-Check "parses: $($f.Name)" ($errors.Count -eq 0) (($errors | ForEach-Object Message) -join '; ')
}

Import-Module (Join-Path $PilotDir 'PilotCommon.psm1') -Force
Out-Check 'importing PilotCommon runs nothing Windows-specific' $true

$up      = [pscustomobject]@{ ifIndex = 1; ConnectionState = 'Connected' }
$down    = [pscustomobject]@{ ifIndex = 2; ConnectionState = 'Disconnected' }
$hostOnly = [pscustomobject]@{ ifIndex = 3; ConnectionState = 'Connected' }
$route1  = [pscustomobject]@{ DestinationPrefix = '0.0.0.0/0'; ifIndex = 1; InterfaceAlias = 'Ethernet' }
$route2  = [pscustomobject]@{ DestinationPrefix = '::/0'; ifIndex = 2; InterfaceAlias = 'Wi-Fi' }
$local   = [pscustomobject]@{ DestinationPrefix = '172.20.0.0/20'; ifIndex = 3; InterfaceAlias = 'vEthernet (WSL)' }

$p = Get-OfflineProblem -Interfaces $down, $hostOnly -Routes $route2, $local
Out-Check 'offline: a host-only switch without a default route passes' ($p.Count -eq 0) ($p -join '; ')
$p = Get-OfflineProblem -Interfaces $up, $down -Routes $route1
Out-Check 'offline: a default route on a connected interface is flagged' ($p.Count -eq 1 -and $p[0] -match 'default route 0.0.0.0/0 via Ethernet') ($p -join '; ')
$p = Get-OfflineProblem -Interfaces $down -Profiles ([pscustomobject]@{ InterfaceAlias = 'Wi-Fi'; IPv4Connectivity = 4; IPv6Connectivity = 1 })
Out-Check 'offline: a connection profile with internet access is flagged' ($p.Count -eq 1) ($p -join '; ')
$p = Get-OfflineProblem -Interfaces $down -Profiles ([pscustomobject]@{ InterfaceAlias = 'vEthernet (WSL)'; IPv4Connectivity = 1; IPv6Connectivity = 1 })
Out-Check 'offline: a no-traffic profile passes' ($p.Count -eq 0) ($p -join '; ')
$p = Get-OfflineProblem -Interfaces $down -Physical ([pscustomobject]@{ Name = 'Ethernet'; Status = 'Up' }), ([pscustomobject]@{ Name = 'Wi-Fi'; Status = 'Disconnected' })
Out-Check 'offline: only physical adapters that are up are flagged' ($p.Count -eq 1 -and $p[0] -eq 'physical adapter up: Ethernet') ($p -join '; ')
$p = Get-OfflineProblem -Interfaces $down -Vpns ([pscustomobject]@{ Name = 'Work'; ConnectionStatus = 'Connected' }), ([pscustomobject]@{ Name = 'Old'; ConnectionStatus = 'Disconnected' })
Out-Check 'offline: a Windows VPN that is not disconnected is flagged' ($p.Count -eq 1 -and $p[0] -match 'Work') ($p -join '; ')
$p = Get-OfflineProblem -Interfaces $down -Tunnels ([pscustomobject]@{ Name = 'wg0'; Status = 'Up'; InterfaceDescription = 'WireGuard Tunnel' }), ([pscustomobject]@{ Name = 'vEthernet (WSL)'; Status = 'Up'; InterfaceDescription = 'Hyper-V Virtual Ethernet Adapter' })
Out-Check 'offline: a VPN or tunnel adapter that is up is flagged; a Hyper-V switch is not' ($p.Count -eq 1 -and $p[0] -match 'wg0') ($p -join '; ')
$threw = $false; try { Get-OfflineProblem -Interfaces @() | Out-Null } catch { $threw = $true }
Out-Check 'offline: no interfaces at all is an error, not a pass' $threw

$s = Get-WackSummary ([xml](Get-Content $Fixture -Raw))
Out-Check 'WACK: the overall result is read from the REPORT attribute' ($s.Overall -eq 'PASS') $s.Overall
Out-Check 'WACK: failed optional tests are listed' (@($s.FailedOptional).Count -eq 1 -and $s.FailedOptional[0] -eq 'Blocked executables') (@($s.FailedOptional) -join ', ')
$s = Get-WackSummary ([xml]'<REPORT><REQUIREMENTS /></REPORT>')
Out-Check 'WACK: a report without OVERALL_RESULT gives an empty result (the gate fails closed)' ($s.Overall -eq '') $s.Overall


# Identity: the run's identity.json, the package manifests and the upload
# candidate's recorded hash.
$itmp = Join-Path ([IO.Path]::GetTempPath()) "pilot-id-$([guid]::NewGuid())"
try {
  $real = [pscustomobject]@{ name = '12345Example.SciREPL'; publisher = 'CN=00000000-1111-2222-3333-444444444444'; publisherDisplayName = 'Example'; placeholder = $false }
  Out-Check 'identity: a valid record has no problem' ($null -eq (Get-IdentityRecordProblem $real))
  Out-Check 'identity: a publisher without CN= is refused' ($null -ne (Get-IdentityRecordProblem ([pscustomobject]@{ name = 'A.B'; publisher = 'Example'; placeholder = $false })))
  Out-Check 'identity: a record that does not say whether it is the placeholder is refused' ($null -ne (Get-IdentityRecordProblem ([pscustomobject]@{ name = 'A.B'; publisher = 'CN=x' })))

  function New-IdRun([string]$Name, [object]$Identity) {
    $d = Join-Path $itmp $Name
    foreach ($sub in 'A', 'B', 'upload') { New-Item -ItemType Directory -Force (Join-Path $d $sub) | Out-Null }
    if ($Identity) { $Identity | ConvertTo-Json | Set-Content (Join-Path $d 'identity.json') }
    '{"appVersion":"1.5.0"}' | Set-Content (Join-Path $d 'A/build-info.json')
    '{"appVersion":"1.5.1"}' | Set-Content (Join-Path $d 'B/build-info.json')
    $d
  }
  function New-FakeMsix([string]$Path, [string]$Name, [string]$Publisher, [string]$Version, [string]$Arch = 'x64') {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::Open($Path, 'Create')
    try {
      $w = New-Object IO.StreamWriter($zip.CreateEntry('AppxManifest.xml').Open())
      try {
        $w.Write("<?xml version=`"1.0`" encoding=`"utf-8`"?><Package xmlns=`"http://schemas.microsoft.com/appx/manifest/foundation/windows10`"><Identity Name=`"$Name`" Publisher=`"$Publisher`" Version=`"$Version`" ProcessorArchitecture=`"$Arch`" /></Package>")
      } finally { $w.Dispose() }
    } finally { $zip.Dispose() }
    Get-Item $Path
  }

  $legacy = New-IdRun 'legacy' $null
  Remove-Item (Join-Path $legacy 'upload') -Recurse   # runs 1-5 had no upload\
  Resolve-PilotRun $legacy | Out-Null
  Out-Check 'identity: a run without identity.json uses the placeholder' ((Get-PilotPackageName) -eq 'SciREPL.FreePilot.LocalTest' -and (Get-PilotIdentity).placeholder -eq $true)
  $noId = New-IdRun 'no-identity' $null   # has upload\ (new layout) but no identity.json
  $threw = $false; try { Resolve-PilotRun $noId | Out-Null } catch { $threw = $_.Exception.Message -match 'identity.json' }
  Out-Check 'identity: a run with upload\ but no identity.json is refused, not treated as the placeholder' $threw
  Remove-Item (Join-Path $noId 'upload') -Recurse
  $runR = New-IdRun 'real' $real
  Resolve-PilotRun $runR | Out-Null
  Out-Check "identity: a run's identity.json sets the package name every step uses" ((Get-PilotPackageName) -eq '12345Example.SciREPL' -and (Get-PilotIdentity).publisher -eq $real.publisher)
  $bad = New-IdRun 'bad' ([pscustomobject]@{ name = 'A.B'; publisher = 'nope'; placeholder = $false })
  $threw = $false; try { Resolve-PilotRun $bad | Out-Null } catch { $threw = $true }
  Out-Check 'identity: an invalid identity.json stops the step' $threw
  Resolve-PilotRun $runR | Out-Null

  $aFile = New-FakeMsix (Join-Path $runR 'upload/SciREPL-1.5.0.0-x64.msix') $real.name $real.publisher '1.5.0.0'
  $m = Read-MsixIdentity $aFile.FullName
  Out-Check 'manifest: the identity is read from the package' ($m.Name -eq $real.name -and $m.Publisher -eq $real.publisher -and $m.Version -eq '1.5.0.0' -and $m.Architecture -eq 'x64') "$($m | ConvertTo-Json -Compress)"
  Out-Check 'manifest: a package matching the run identity, version and x64 passes' ((@(Get-PackageIdentityProblem -Manifest $m -Identity $real -Version '1.5.0.0' -Label A)).Count -eq 0)
  $p = @(Get-PackageIdentityProblem -Manifest ([pscustomobject]@{ Name = $real.name; Publisher = 'CN=SciREPL Local Test'; Version = '1.5.0.0'; Architecture = 'x64' }) -Identity $real -Version '1.5.0.0' -Label A)
  Out-Check 'manifest: another publisher is refused' ($p.Count -eq 1 -and $p[0] -match 'publisher') ($p -join '; ')
  $p = @(Get-PackageIdentityProblem -Manifest ([pscustomobject]@{ Name = $real.name.ToLower(); Publisher = $real.publisher; Version = '1.5.0.0'; Architecture = 'arm64' }) -Identity $real -Version '1.5.1.0' -Label B)
  Out-Check 'manifest: name case, architecture and version are each checked' ($p.Count -eq 3) ($p -join '; ')
  $bFile = New-FakeMsix (Join-Path $runR 'B/SciREPL-1.5.1.0-x64-upgrade-test.msix') $real.name 'CN=Someone Else' '1.5.1.0'
  $threw = $false; try { Assert-PilotPackageIdentity $runR B $bFile.FullName | Out-Null } catch { $threw = $true }
  Out-Check "manifest: B with another publisher fails the run's check" $threw
  Out-Check "manifest: A passes the run's check against its build version" ((Assert-PilotPackageIdentity $runR A $aFile.FullName).Version -eq '1.5.0.0')

  $hash = (Get-FileHash $aFile.FullName -Algorithm SHA256).Hash
  [pscustomobject]@{ file = $aFile.Name; sha256 = $hash; uploadable = $true } | ConvertTo-Json | Set-Content (Join-Path $runR 'upload/candidate.json')
  Out-Check 'upload: the candidate with its recorded hash is found' ((Get-PilotUploadCandidate $runR).Hash -eq $hash)
  $threw = $false; try { Get-PilotPackage $runR A | Out-Null } catch { $threw = $_.Exception.Message -match 'Step3' }
  Out-Check 'upload: before step 3, A has no test copy and the steps say so' $threw
  [IO.File]::AppendAllText($aFile.FullName, 'x')
  $threw = $false; try { Get-PilotUploadCandidate $runR | Out-Null } catch { $threw = $_.Exception.Message -match 'recorded at build time' }
  Out-Check 'upload: a candidate whose bytes changed is refused' $threw
  Copy-Item $bFile.FullName (Join-Path $runR 'upload/other.msix')
  $threw = $false; try { Get-PilotUploadCandidate $runR | Out-Null } catch { $threw = $true }
  Out-Check 'upload: a second package in upload is refused' $threw
  # Signed packages are used only through signed.json, re-hashed at use.
  $signedA = New-FakeMsix (Join-Path $runR 'A/SciREPL-1.5.0.0-x64.msix') $real.name $real.publisher '1.5.0.0'
  $threw = $false; try { Get-PilotSignedPackage $runR A | Out-Null } catch { $threw = $_.Exception.Message -match 'signing record' }
  Out-Check 'signed: without signed.json (step 3 stopped part-way) the package is refused' $threw
  $rec = [ordered]@{ complete = $false; A = [ordered]@{ dir = 'A'; name = $signedA.Name; sha256 = (Get-FileHash $signedA.FullName -Algorithm SHA256).Hash } }
  $rec | ConvertTo-Json | Set-Content (Join-Path $runR 'signed.json')
  $threw = $false; try { Get-PilotSignedPackage $runR A | Out-Null } catch { $threw = $true }
  Out-Check 'signed: an incomplete signing record is refused' $threw
  $rec.complete = $true; $rec.B = [ordered]@{ dir = 'B'; name = 'b.msix'; sha256 = 'X' }
  $rec | ConvertTo-Json | Set-Content (Join-Path $runR 'signed.json')
  Out-Check 'signed: the recorded signed package is returned' ((Get-PilotSignedPackage $runR A).FullName -eq $signedA.FullName)
  Remove-Item $signedA.FullName
  $swap = New-FakeMsix (Join-Path $runR 'A/SciREPL-1.5.0.0-x64.msix') $real.name $real.publisher '1.5.0.0' 'x64'
  [IO.File]::AppendAllText($swap.FullName, ' ')
  $threw = $false; try { Get-PilotSignedPackage $runR A | Out-Null } catch { $threw = $_.Exception.Message -match 'step 3 signed' }
  Out-Check 'signed: a substituted package with the same identity and version is refused' ($threw -and $null -eq (@(Get-PackageIdentityProblem -Manifest (Read-MsixIdentity $swap.FullName) -Identity $real -Version '1.5.0.0' -Label A) | Select-Object -First 1))
  Out-Check 'signed: the block map hash is read from inside the package' ((Get-MsixEntryHash $aFile.FullName 'AppxManifest.xml') -match '^[0-9A-F]{64}$')
  Resolve-PilotRun $legacy | Out-Null   # back to the placeholder for the ownership checks below
} finally {
  Remove-Item $itmp -Recurse -Force -ErrorAction SilentlyContinue
}

# Install ownership. Get-AppxPackage and Remove-AppxPackage are stand-ins
# defined here (the real ones exist only on Windows); %LOCALAPPDATA% points at
# a temporary folder.
$tmp = Join-Path ([IO.Path]::GetTempPath()) "pilot-test-$([guid]::NewGuid())"
$savedLocal = $env:LOCALAPPDATA
$env:LOCALAPPDATA = Join-Path $tmp 'local'
$family = 'SciREPL.FreePilot.LocalTest_2xd92v2yysscm'
$global:pilotInstalled = @()
$global:pilotRemoved = @()
function global:Get-AppxPackage { param([string]$Name) $global:pilotInstalled }
function global:Remove-AppxPackage { param([string]$Package) $global:pilotRemoved += $Package; $global:pilotInstalled = @() }
# -Payload names the block map the install carries: 'A' and 'B' are every
# run's signed A and B (New-Run records them); anything else is another build.
# -KeepData keeps the data folder (and its marker), as a same-family upgrade does.
function Install-Fake([string]$Version, [switch]$NoDataFolder, [string]$Kind = 'Developer', [string]$Payload = 'A', [switch]$KeepData) {
  $loc = Join-Path $tmp "install/$([guid]::NewGuid())"
  New-Item -ItemType Directory -Force $loc | Out-Null
  Set-Content (Join-Path $loc 'AppxBlockMap.xml') "blockmap-$Payload" -NoNewline
  $global:pilotInstalled = @([pscustomobject]@{
    PackageFamilyName = $family; Version = $Version; PackageFullName = "SciREPL.FreePilot.LocalTest_$($Version)_x64__2xd92v2yysscm"
    SignatureKind = $Kind; InstallLocation = $loc
  })
  $data = Join-Path $env:LOCALAPPDATA "Packages\$family"
  if ($KeepData) { return }
  if (Test-Path $data) { Remove-Item $data -Recurse -Force }
  if (-not $NoDataFolder) { New-Item -ItemType Directory -Force (Join-Path $data 'LocalState') | Out-Null }
}
function Get-TextHash([string]$Text) {
  $f = Join-Path $tmp "hash-$([guid]::NewGuid())"; Set-Content $f $Text -NoNewline
  try { (Get-FileHash $f -Algorithm SHA256).Hash } finally { Remove-Item $f }
}
function New-Run([string]$Name) {
  $d = Join-Path $tmp $Name; New-Item -ItemType Directory -Force $d | Out-Null
  [pscustomobject]@{
    complete = $true; thumbprint = 'X'
    A = [pscustomobject]@{ dir = 'A'; name = 'a.msix'; sha256 = 'X'; blockMapSha256 = (Get-TextHash 'blockmap-A') }
    B = [pscustomobject]@{ dir = 'B'; name = 'b.msix'; sha256 = 'X'; blockMapSha256 = (Get-TextHash 'blockmap-B') }
  } | ConvertTo-Json | Set-Content (Join-Path $d 'signed.json')
  $d
}
try {
  $run1 = New-Run 'run-1'; $run2 = New-Run 'run-2'

  Install-Fake '1.5.0.0'
  Complete-PilotInstall $run1 '1.5.0.0' -WaitSeconds 0
  Out-Check 'ownership: step 6 marks its own fresh install' ((Get-PilotInstallRecord $run1).Marked -eq $true)
  Out-Check "ownership: the run's own install passes the step 8 check" ("$((Assert-PilotOwnsInstall $run1).Version)" -eq '1.5.0.0')

  # Run 1 is cleaned up, then run 2 installs the same package version.
  $left = Remove-PilotRunPackage $run1
  Out-Check "cleanup: a run's own install is removed" ($null -eq $left -and $global:pilotRemoved.Count -eq 1) "$left"
  Install-Fake '1.5.0.0'
  Complete-PilotInstall $run2 '1.5.0.0' -WaitSeconds 0
  $global:pilotRemoved = @()
  $left = Remove-PilotRunPackage $run1
  Out-Check "cleanup: rerunning an old run's cleanup leaves a newer install of the same version alone" ($global:pilotRemoved.Count -eq 0 -and $left -match 'marked by another run') "$left"
  $threw = $false; try { Assert-PilotOwnsInstall $run1 | Out-Null } catch { $threw = $true }
  Out-Check "upgrade: an old run's step 8 refuses a newer run's install" $threw
  $threw = $false; try { Complete-PilotInstall $run1 '1.5.0.0' -WaitSeconds 0 } catch { $threw = $true }
  Out-Check "mark: an already marked install can't be marked again by another run" ($threw -and (Get-PilotInstallRecord $run1).RunId -ne (Read-PilotJson (Get-PilotMarkerPath $family)).RunId)
  $left = Remove-PilotRunPackage $run2
  Out-Check "cleanup: the newer run's own cleanup removes it" ($null -eq $left -and $global:pilotRemoved.Count -eq 1) "$left"

  # The data folder never appears: step 6 fails and records nothing.
  $run3 = New-Run 'run-3'
  Install-Fake '1.5.0.0' -NoDataFolder
  $threw = $false; try { Complete-PilotInstall $run3 '1.5.0.0' -WaitSeconds 0 } catch { $threw = $true }
  Out-Check 'mark: without a data folder step 6 fails and leaves no record' ($threw -and -not (Test-Path (Join-Path $run3 'install-record.json')))
  $global:pilotRemoved = @()
  $left = Remove-PilotRunPackage $run3
  Out-Check 'cleanup: an unmarked install is left alone' ($global:pilotRemoved.Count -eq 0 -and $left -match 'install-record.json') "$left"

  # Dot's case: run 3's A was never marked; run 4 then installs the same
  # version and is still waiting for first launch. Nothing of run 3's can
  # claim or remove run 4's install, before or after run 4 marks it.
  $run4 = New-Run 'run-4'
  Install-Fake '1.5.0.0' -NoDataFolder
  $global:pilotRemoved = @()
  $left3 = Remove-PilotRunPackage $run3
  $threw = $false; try { Assert-PilotOwnsInstall $run3 | Out-Null } catch { $threw = $true }
  New-Item -ItemType Directory -Force (Join-Path $env:LOCALAPPDATA "Packages\$family\LocalState") | Out-Null
  Complete-PilotInstall $run4 '1.5.0.0' -WaitSeconds 0
  $left3b = Remove-PilotRunPackage $run3
  Out-Check "cleanup: an old unmarked run can't claim or remove a later install of the same version, pending or marked" ($global:pilotRemoved.Count -eq 0 -and $threw -and $left3 -and $left3b -and -not (Test-Path (Join-Path $run3 'install-record.json'))) "$left3 / $left3b"
  Out-Check "ownership: the later run owns its install" ("$((Assert-PilotOwnsInstall $run4).Version)" -eq '1.5.0.0')

  # Step 6 marks only the version it just installed.
  $run5 = New-Run 'run-5'
  $global:pilotInstalled[0].Version = '1.5.1.0'
  $threw = $false; try { Complete-PilotInstall $run5 '1.5.0.0' -WaitSeconds 0 } catch { $threw = $true }
  Out-Check 'mark: a different installed version is not marked' ($threw -and -not (Test-Path (Join-Path $run5 'install-record.json')))

  # Dot's case: the marker survives a same-family upgrade, so it proves the
  # profile, not the package. A later install that inherits it is left alone.
  $run6 = New-Run 'run-6'
  Install-Fake '1.5.0.0'
  Complete-PilotInstall $run6 '1.5.0.0' -WaitSeconds 0
  Out-Check 'mark: step 6 records the signature kind Windows reports' ((Get-PilotInstallRecord $run6).SignatureKind -eq 'Developer')
  Install-Fake '1.5.0.0' -Kind 'Store' -Payload 'A' -KeepData
  $global:pilotRemoved = @()
  $left = Remove-PilotRunPackage $run6
  Out-Check "cleanup: a Store install of the same build that inherited this run's marker is left alone" ($global:pilotRemoved.Count -eq 0 -and $left -match 'Store install') "$left"
  $threw = $false; try { Assert-PilotOwnsInstall $run6 | Out-Null } catch { $threw = $true }
  Out-Check 'upgrade: step 8 refuses a Store install that inherited the marker' $threw
  Install-Fake '1.6.0.0' -Payload 'later-build' -KeepData
  $left = Remove-PilotRunPackage $run6
  Out-Check "cleanup: a later test-signed build that inherited the marker is left alone" ($global:pilotRemoved.Count -eq 0 -and $left -match 'neither') "$left"
  Install-Fake '1.5.0.0' -Kind '' -KeepData
  $left = Remove-PilotRunPackage $run6
  Out-Check 'cleanup: an install with no reported signature kind is left alone' ($global:pilotRemoved.Count -eq 0 -and $left -match 'no signature kind') "$left"
  Install-Fake '1.5.1.0' -Payload 'B' -KeepData
  Out-Check "upgrade: this run's B, upgraded in place, is still this run's" ("$((Assert-PilotOwnsInstall $run6).Version)" -eq '1.5.1.0')
  Remove-Item (Join-Path $run6 'signed.json')
  $left = Remove-PilotRunPackage $run6
  Out-Check 'cleanup: without a complete signing record the package is left alone' ($global:pilotRemoved.Count -eq 0 -and $left -match 'signing record') "$left"
  $legacy = (Get-PilotInstallRecord $run4) | Select-Object * -ExcludeProperty SignatureKind
  $p = Get-InstallOwnershipProblem -Record $legacy -FamilyName $family -Marker ([pscustomobject]@{ RunId = $legacy.RunId }) -Package ([pscustomobject]@{ SignatureKind = 'Developer' })
  Out-Check 'cleanup: an install record from before #157 (no signature kind) is not trusted' ($p -match 'no signature kind') "$p"
  $run7 = New-Run 'run-7'
  Install-Fake '1.5.0.0' -Kind 'Store'
  $threw = $false; try { Complete-PilotInstall $run7 '1.5.0.0' -WaitSeconds 0 } catch { $threw = $true }
  Out-Check 'mark: step 6 refuses to mark a Store install' ($threw -and -not (Test-Path (Join-Path $run7 'install-record.json')))

  $global:pilotInstalled = @()
  Out-Check 'cleanup: nothing installed is not an error' ($null -eq (Remove-PilotRunPackage $run3))
  $p = Get-InstallOwnershipProblem -Record $null -FamilyName $family -Marker $null
  Out-Check 'cleanup: without an install record the package is left alone' ($p -match 'install-record.json') "$p"
} finally {
  $env:LOCALAPPDATA = $savedLocal
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
