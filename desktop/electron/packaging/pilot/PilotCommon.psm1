# PilotCommon.psm1: shared checks for the local MSIX pilot scripts
# (docs/WINDOWS_MSIX_PILOT_SCRIPTS.md). The checks are those of the pasted
# blocks in docs/WINDOWS_MSIX_PILOT.md that ran in pilot run 1.
#
# Importing this module runs nothing Windows-specific, so the pure functions
# (Get-OfflineProblem, Get-WackSummary) can be tested on any platform.

$ErrorActionPreference = 'Stop'

# The placeholder identity. A run folder's identity.json (written by
# build-pilot-packages.mjs from the owner's SCIREPL_MSIX_* values) replaces it
# when Resolve-PilotRun loads the run; runs built before identity.json existed
# keep the placeholder.
$script:PlaceholderIdentity = [pscustomobject]@{
  name = 'SciREPL.FreePilot.LocalTest'; publisher = 'CN=SciREPL Local Test'; placeholder = $true
}
$script:Identity = $script:PlaceholderIdentity
$script:PackageName = $script:Identity.name

function Get-PilotPackageName { $script:PackageName }
function Get-PilotIdentity { $script:Identity }

# PowerShell 7 can't load the Appx module natively; use the Windows PowerShell
# one. -Global so the commands are visible to the calling script.
function Initialize-PilotAppx {
  if ($PSVersionTable.PSEdition -eq 'Core') {
    Import-Module Appx -UseWindowsPowerShell -Global -WarningAction SilentlyContinue
  }
}

# Pure: why an identity record can't be used, or $null.
function Get-IdentityRecordProblem {
  param([object]$Record)
  if (-not $Record) { return 'identity.json is empty' }
  if ("$($Record.name)" -notmatch '^[A-Za-z0-9.-]{3,50}$' -or "$($Record.name)".EndsWith('.')) { return "identity.json has an invalid package name '$($Record.name)'" }
  if ("$($Record.publisher)" -notmatch '^CN=') { return "identity.json has an invalid publisher '$($Record.publisher)'" }
  if ($Record.placeholder -isnot [bool]) { return 'identity.json does not say whether the identity is the placeholder' }
  $null
}

# Loads the run's identity: every later check compares against it.
function Resolve-PilotRun {
  param([Parameter(Mandatory)][string]$Run)
  if (-not (Test-Path -LiteralPath $Run -PathType Container)) {
    throw "Run folder $Run does not exist: build the packages first (npm run pilot:packages -- --run $Run)."
  }
  $path = (Resolve-Path -LiteralPath $Run).Path
  $file = Join-Path $path 'identity.json'
  if (Test-Path -LiteralPath $file -PathType Leaf) {
    $record = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
    $problem = Get-IdentityRecordProblem $record
    if ($problem) { throw "$problem ($file)." }
    $script:Identity = $record
  } elseif (Test-Path -LiteralPath (Join-Path $path 'upload')) {
    # Every run built with upload\ also has identity.json; without it, falling
    # back to the placeholder name would point cleanup at the wrong package.
    throw "$path has upload\ but no identity.json: the run's identity is unknown."
  } else {
    $script:Identity = $script:PlaceholderIdentity
  }
  $script:PackageName = $script:Identity.name
  $path
}

# A or B as installed and tested: for A, the test-signed copy that step 3
# makes in <run>\A (the unsigned original stays in <run>\upload).
function Get-PilotPackage {
  param([Parameter(Mandatory)][string]$RunPath, [Parameter(Mandatory)][ValidateSet('A', 'B')][string]$Which)
  $m = @(Get-ChildItem -LiteralPath (Join-Path $RunPath $Which) -Filter '*.msix' -File)
  if ($m.Count -eq 0 -and $Which -eq 'A' -and (Test-Path -LiteralPath (Join-Path $RunPath 'upload'))) {
    throw 'A has no signed test copy yet: run Step3-Sign.ps1 first.'
  }
  if ($m.Count -ne 1) { throw "Expected one package in $Which; found $($m.Count)." }
  $m[0]
}

# The upload candidate: A's unsigned package and its record. Fails unless the
# file still has the hash recorded at build time.
function Get-PilotUploadCandidate {
  param([Parameter(Mandatory)][string]$RunPath)
  $dir = Join-Path $RunPath 'upload'
  $record = Read-PilotJson (Join-Path $dir 'candidate.json')
  if (-not $record) { throw "No upload\candidate.json in $RunPath (runs built before it existed signed A in place)." }
  $m = @(Get-ChildItem -LiteralPath $dir -Filter '*.msix' -File)
  if ($m.Count -ne 1 -or $m[0].Name -ne $record.file) { throw "upload\ must hold exactly $($record.file); found [$($m.Name -join ', ')]." }
  $hash = (Get-FileHash -LiteralPath $m[0].FullName -Algorithm SHA256).Hash
  if ($hash -ne $record.sha256) { throw "upload\$($record.file) has SHA-256 $hash, not the $($record.sha256) recorded at build time." }
  [pscustomobject]@{ File = $m[0]; Record = $record; Hash = $hash }
}

# AppxManifest.xml's Identity element from a package file.
function Read-MsixIdentity {
  param([Parameter(Mandatory)][string]$Path)
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [IO.Compression.ZipFile]::OpenRead($Path)
  try {
    $entry = $zip.GetEntry('AppxManifest.xml')
    if (-not $entry) { throw "$Path has no AppxManifest.xml." }
    $reader = New-Object IO.StreamReader($entry.Open())
    try { $xml = [xml]$reader.ReadToEnd() } finally { $reader.Dispose() }
  } finally { $zip.Dispose() }
  $id = $xml.Package.Identity
  [pscustomobject]@{
    Name = "$($id.Name)"; Publisher = "$($id.Publisher)"; Version = "$($id.Version)"
    Architecture = "$($id.ProcessorArchitecture)"
  }
}

# SHA-256 of one file inside a package (AppxBlockMap.xml: the per-file hashes
# of the payload, unchanged by signing and installed as-is).
function Get-MsixEntryHash {
  param([Parameter(Mandatory)][string]$Path, [string]$Entry = 'AppxBlockMap.xml')
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [IO.Compression.ZipFile]::OpenRead($Path)
  try {
    $e = $zip.GetEntry($Entry)
    if (-not $e) { throw "$Path has no $Entry." }
    $stream = $e.Open()
    try { (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash } finally { $stream.Dispose() }
  } finally { $zip.Dispose() }
}

# signed.json: written by step 3 only after both packages are signed,
# verified and the upload candidate rechecked. Steps 5, 6, 8 and cleanup
# require it, so a partial step 3 leaves nothing they will use.
function Get-PilotSigningRecord {
  param([Parameter(Mandatory)][string]$RunPath)
  $record = Read-PilotJson (Join-Path $RunPath 'signed.json')
  if (-not $record -or $record.complete -ne $true -or -not $record.A -or -not $record.B) { return $null }
  $record
}

# A or B as signed by step 3, re-hashed now: the file used must be the one
# step 3 signed and recorded. Call immediately before WACK, install or upgrade.
function Get-PilotSignedPackage {
  param([Parameter(Mandatory)][string]$RunPath, [Parameter(Mandatory)][ValidateSet('A', 'B')][string]$Which)
  $record = Get-PilotSigningRecord $RunPath
  if (-not $record) { throw 'This run has no complete signing record (signed.json): run Step3-Sign.ps1 to the end, in a new run folder if it stopped.' }
  $entry = $record.$Which
  if ("$($entry.dir)" -ne $Which -or "$($entry.name)" -notmatch '^[^\\/]+\.msix$') { throw "signed.json has an invalid entry for $Which." }
  $path = Join-Path (Join-Path $RunPath $entry.dir) $entry.name
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "$Which's signed package $path is missing." }
  $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
  if ($hash -ne $entry.sha256) { throw "$path has SHA-256 $hash, not the $($entry.sha256) step 3 signed." }
  Get-Item -LiteralPath $path
}

# SHA-256 of an installed package's AppxBlockMap.xml, or $null if unreadable.
function Get-InstalledBlockMapHash {
  param([object]$Package)
  if (-not $Package -or -not "$($Package.InstallLocation)") { return $null }
  try { (Get-FileHash -LiteralPath (Join-Path "$($Package.InstallLocation)" 'AppxBlockMap.xml') -Algorithm SHA256 -ErrorAction Stop).Hash } catch { $null }
}

# Pure: how a package's manifest identity differs from what the run expects
# (the owner's identity, this package's build version, x64), or none.
function Get-PackageIdentityProblem {
  param([object]$Manifest, [object]$Identity, [string]$Version, [string]$Label)
  $problems = @()
  if ($Manifest.Name -cne $Identity.name) { $problems += "$Label is named '$($Manifest.Name)', not '$($Identity.name)'" }
  if ($Manifest.Publisher -cne $Identity.publisher) { $problems += "$Label has publisher '$($Manifest.Publisher)', not '$($Identity.publisher)'" }
  if ($Manifest.Version -ne $Version) { $problems += "$Label is version $($Manifest.Version), not $Version" }
  if ($Manifest.Architecture -ne 'x64') { $problems += "$Label is for '$($Manifest.Architecture)', not x64" }
  $problems
}

# Checks a package file against the run's identity and the build version of A
# or B. Before signing (step 3) and before each install (steps 6 and 8).
function Assert-PilotPackageIdentity {
  param([Parameter(Mandatory)][string]$RunPath, [Parameter(Mandatory)][ValidateSet('A', 'B')][string]$Which, [Parameter(Mandatory)][string]$Path)
  $version = "$((Get-PilotBuildInfo $RunPath $Which).appVersion).0"
  $manifest = Read-MsixIdentity $Path
  $problems = @(Get-PackageIdentityProblem -Manifest $manifest -Identity $script:Identity -Version $version -Label $Which)
  if ($problems.Count) { throw ($problems -join '; ') }
  $manifest
}

function Get-PilotBuildInfo {
  param([Parameter(Mandatory)][string]$RunPath, [Parameter(Mandatory)][ValidateSet('A', 'B')][string]$Which)
  Get-Content (Join-Path $RunPath "$Which\build-info.json") -Raw | ConvertFrom-Json
}

function Assert-NoProfileOverride {
  foreach ($scope in 'Process', 'User', 'Machine') {
    if ([Environment]::GetEnvironmentVariable('SCIREPL_USER_DATA', $scope)) { throw "SCIREPL_USER_DATA is set ($scope); it overrides both profiles." }
  }
}

function Assert-PilotNotInstalled {
  param([string]$Message = 'The pilot package is already installed: uninstall it first.')
  if (Get-AppxPackage $script:PackageName) { throw $Message }
}

# Any error while scanning stops the caller.
function Assert-NoLeftoverData {
  $leftover = @(Get-ChildItem "$env:LOCALAPPDATA\Packages" -Directory -Filter "$($script:PackageName)_*" -ErrorAction Stop)
  if ($leftover.Count) { throw "Data from an earlier install is still present: $($leftover.FullName -join ', ')" }
}

function Assert-NoRealStoreProfile {
  param([string]$Message = 'The real %APPDATA% already has a SciREPL-Free-Store folder.')
  if (Test-Path "$env:APPDATA\SciREPL-Free-Store") { throw $Message }
}

function Get-PortableSnapshot {
  Get-ChildItem "$env:APPDATA\SciREPL-Free-Electron" -Recurse -File | Get-FileHash | Select-Object Hash, Path
}

function Assert-PortableUnchanged {
  param([Parameter(Mandatory)][string]$RunPath, [Parameter(Mandatory)][string]$Message)
  $before = @(Import-Csv (Join-Path $RunPath 'portable-before.csv'))
  if (-not $before.Count) { throw 'The portable snapshot is empty: redo the baseline in a new run folder.' }
  $diff = Compare-Object $before @(Get-PortableSnapshot) -Property Hash, Path
  if ($diff) { $diff | Format-Table -AutoSize | Out-String | Write-Host; throw $Message }
}

function Assert-BaselineAccount {
  param([Parameter(Mandatory)][string]$RunPath)
  $file = Join-Path $RunPath 'baseline-account.json'
  if (-not (Test-Path $file) -or -not (Test-Path (Join-Path $RunPath 'portable-before.csv'))) { throw 'No baseline: run Step4-Baseline.ps1 first.' }
  $account = Get-Content $file -Raw | ConvertFrom-Json
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  if ($account.Sid -ne $sid -or $account.AppData -ne $env:APPDATA -or $account.LocalAppData -ne $env:LOCALAPPDATA) {
    throw "This window runs as $sid ($env:APPDATA); the baseline belongs to $($account.Sid) ($($account.AppData)). Open the administrator window from the same account."
  }
}

# Which run an install belongs to. Step 6 gives each run a random RunId, kept
# in the run folder (install-record.json) and, once the package's data folder
# exists, in a marker file inside it. The marker survives the A -> B upgrade
# and goes with the uninstall. Only an install whose marker carries this run's
# RunId may be upgraded or removed by this run's scripts.
$script:MarkerName = 'scirepl-pilot-run.json'

function Get-PilotDataFolder {
  param([Parameter(Mandatory)][string]$FamilyName)
  $dir = Join-Path (Join-Path $env:LOCALAPPDATA 'Packages') $FamilyName
  if (Test-Path -LiteralPath $dir -PathType Container) { (Get-Item -LiteralPath $dir).FullName } else { $null }
}

# The marker's folder: LocalState, which Windows creates with the data folder.
function Get-PilotMarkerPath {
  param([Parameter(Mandatory)][string]$FamilyName)
  $data = Get-PilotDataFolder $FamilyName
  if (-not $data) { return $null }
  $state = Join-Path $data 'LocalState'
  if (-not (Test-Path -LiteralPath $state -PathType Container)) { return $null }
  Join-Path $state $script:MarkerName
}

function Read-PilotJson {
  param([string]$Path)
  if ($Path -and (Test-Path -LiteralPath $Path -PathType Leaf)) { Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json } else { $null }
}

function Get-PilotInstallRecord {
  param([Parameter(Mandatory)][string]$RunPath)
  Read-PilotJson (Join-Path $RunPath 'install-record.json')
}

# Pure: why the installed package can't be shown to be this run's install, or
# $null when it can. Inputs: the run's install record, the installed
# package's family name, the marker read from its data folder, the installed
# package, the hash of its installed AppxBlockMap.xml, and the run's signing
# record.
#
# The marker lives in the data folder, which a same-family upgrade keeps, so
# it proves the profile is this run's, not the package. A later install of
# the same family (a Store install, or another build) inherits it. So the
# package itself must also be this run's: signed the way step 6 recorded for
# its own install (never Store), with the payload of this run's A or B. The
# block map can't tell a Store copy of the same build from the pilot's
# (signing doesn't change it); the signature kind does.
function Get-InstallOwnershipProblem {
  param([object]$Record, [string]$FamilyName, [object]$Marker, [object]$Package, [string]$BlockMapHash, [object]$Signing)
  if (-not $Record) { return 'this run has no install-record.json (Step6-InstallA.ps1 writes it)' }
  if (-not $Record.RunId) { return 'the install record has no RunId' }
  if ("$($Record.FamilyName)" -ne $FamilyName) { return "family $FamilyName, recorded $($Record.FamilyName)" }
  if ($Record.Marked -ne $true) { return 'the install record is not marked' }
  if (-not $Marker) { return 'its data folder has no pilot marker' }
  if ("$($Marker.RunId)" -ne "$($Record.RunId)") { return "it is marked by another run ($($Marker.Run), RunId $($Marker.RunId))" }
  $kind = "$($Package.SignatureKind)"
  if (-not $kind) { return 'Windows reports no signature kind for it' }
  if ($kind -eq 'Store') { return 'it is a Store install, not a local test install' }
  if (-not "$($Record.SignatureKind)") { return 'the install record has no signature kind (recorded by step 6 since #157)' }
  if ($kind -ne "$($Record.SignatureKind)") { return "it is signed as '$kind'; this run's install was '$($Record.SignatureKind)'" }
  if (-not $Signing) { return 'this run has no complete signing record (signed.json)' }
  if (-not $BlockMapHash) { return 'its AppxBlockMap.xml could not be read' }
  if ($BlockMapHash -ne "$($Signing.A.blockMapSha256)" -and $BlockMapHash -ne "$($Signing.B.blockMapSha256)") { return "its contents match neither this run's A nor B" }
  $null
}

function Get-PilotInstallProblem {
  param([Parameter(Mandatory)][string]$RunPath, [Parameter(Mandatory)][object]$Package)
  $marker = Read-PilotJson (Get-PilotMarkerPath $Package.PackageFamilyName)
  Get-InstallOwnershipProblem -Record (Get-PilotInstallRecord $RunPath) -FamilyName $Package.PackageFamilyName -Marker $marker `
    -Package $Package -BlockMapHash (Get-InstalledBlockMapHash $Package) -Signing (Get-PilotSigningRecord $RunPath)
}

# The one installed pilot package, checked to be this run's.
function Assert-PilotOwnsInstall {
  param([Parameter(Mandatory)][string]$RunPath)
  $installed = @(Get-AppxPackage $script:PackageName)
  if ($installed.Count -ne 1) { throw "Expected one installed pilot package; found $($installed.Count)." }
  $problem = Get-PilotInstallProblem $RunPath $installed[0]
  if ($problem) { throw "The installed pilot package is not shown to be this run's: $problem" }
  $installed[0]
}

# Step 6, straight after a clean install of A, in the same run of the
# script: wait for the package's data folder (Windows may create it only at
# first launch), write a marker with a new RunId into it, and only then write
# the run's record. No unmarked record is ever left on disk, so no later
# script can bind a run to an install it didn't make. If the data folder
# doesn't appear in time, nothing is recorded and the install stays unowned:
# step 8 and cleanup refuse it.
function Complete-PilotInstall {
  param(
    [Parameter(Mandatory)][string]$RunPath, [Parameter(Mandatory)][string]$Version,
    [int]$WaitSeconds = 600, [scriptblock]$OnWaiting = {}
  )
  $installed = @(Get-AppxPackage $script:PackageName)
  if ($installed.Count -ne 1 -or "$($installed[0].Version)" -ne $Version) {
    throw "Expected exactly $Version installed; found [$(($installed | ForEach-Object { "$($_.Version)" }) -join ', ')]."
  }
  $family = $installed[0].PackageFamilyName
  # What Windows reports for this run's own install: step 8 and cleanup
  # require the installed package to match it.
  $kind = "$($installed[0].SignatureKind)"
  if (-not $kind -or $kind -eq 'Store') { throw "The installed package reports signature kind '$kind', not a local test install." }
  $markerPath = Get-PilotMarkerPath $family
  if (-not $markerPath) {
    & $OnWaiting
    $deadline = (Get-Date).AddSeconds($WaitSeconds)
    while (-not $markerPath -and (Get-Date) -lt $deadline) {
      Start-Sleep -Seconds 2
      $markerPath = Get-PilotMarkerPath $family
    }
  }
  if (-not $markerPath) {
    throw "The package's data folder didn't appear within $WaitSeconds s, so this install is not marked as this run's. Step 8 and cleanup will refuse it: remove it with the block guide's cleanup and start a new run."
  }
  $existing = Read-PilotJson $markerPath
  if ($existing) { throw "The install is already marked by another run ($($existing.Run)); it is not this run's fresh install." }
  $runId = [guid]::NewGuid().ToString()
  [pscustomobject]@{ RunId = $runId; Run = $RunPath } | ConvertTo-Json | Set-Content -LiteralPath $markerPath
  [pscustomobject]@{
    RunId = $runId; Run = $RunPath; FamilyName = $family; Version = $Version; Marked = $true; SignatureKind = $kind
  } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $RunPath 'install-record.json')
}

# Cleanup: remove the pilot package only if it is this run's install. Returns
# $null when nothing is installed or it was removed, or why it was left alone.
function Remove-PilotRunPackage {
  param([Parameter(Mandatory)][string]$RunPath)
  $installed = @(Get-AppxPackage $script:PackageName)
  if ($installed.Count -eq 0) { return $null }
  if ($installed.Count -gt 1) { return "found $($installed.Count) installed pilot packages" }
  $problem = Get-PilotInstallProblem $RunPath $installed[0]
  if ($problem) { return "left $($installed[0].PackageFullName) installed: $problem" }
  Remove-AppxPackage -Package $installed[0].PackageFullName
  $null
}

# Pure: what in the given network state counts as "not offline". Each input is
# the output of the matching query in Get-OfflineState.
function Get-OfflineProblem {
  param(
    [object[]]$Interfaces = @(), [object[]]$Routes = @(), [object[]]$Profiles = @(),
    [object[]]$Physical = @(), [object[]]$Vpns = @(), [object[]]$Tunnels = @()
  )
  if (-not $Interfaces.Count) { throw 'No IP interfaces were reported; offline status cannot be established.' }
  $problems = @()
  foreach ($r in @($Routes | Where-Object { $_.DestinationPrefix -in '0.0.0.0/0', '::/0' })) {
    $state = @($Interfaces | Where-Object { $_.ifIndex -eq $r.ifIndex } | Select-Object -ExpandProperty ConnectionState -Unique)
    if ($state.Count -ne 1 -or "$($state[0])" -ne 'Disconnected') {
      $problems += "default route $($r.DestinationPrefix) via $($r.InterfaceAlias) (state: $($state -join '/'))"
    }
  }
  foreach ($p in $Profiles) {
    if ("$($p.IPv4Connectivity)" -in '4', 'Internet' -or "$($p.IPv6Connectivity)" -in '4', 'Internet') {   # 4 = Internet
      $problems += "connection profile on $($p.InterfaceAlias) (IPv4 $($p.IPv4Connectivity), IPv6 $($p.IPv6Connectivity))"
    }
  }
  foreach ($a in @($Physical | Where-Object { "$($_.Status)" -eq 'Up' })) { $problems += "physical adapter up: $($a.Name)" }
  foreach ($v in @($Vpns | Where-Object { "$($_.ConnectionStatus)" -ne 'Disconnected' })) { $problems += "Windows VPN not disconnected: $($v.Name) ($($v.ConnectionStatus))" }
  foreach ($t in @($Tunnels | Where-Object { "$($_.Status)" -eq 'Up' -and $_.InterfaceDescription -match 'VPN|TAP|TUN|WireGuard|Wintun|OpenVPN|Tunnel|PPP' })) {
    $problems += "VPN or tunnel adapter up: $($t.Name) ($($t.InterfaceDescription))"
  }
  , $problems
}

# Any query error stops the caller: offline status must be shown, not assumed.
function Get-OfflineState {
  @{
    Interfaces = @(Get-NetIPInterface -ErrorAction Stop)
    Routes     = @(Get-NetRoute -ErrorAction Stop)
    Profiles   = @(Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetConnectionProfile -ErrorAction Stop)
    Physical   = @(Get-NetAdapter -Physical -ErrorAction Stop)
    Vpns       = @(@(Get-VpnConnection -ErrorAction Stop) + @(Get-VpnConnection -AllUserConnection -ErrorAction Stop))
    Tunnels    = @(Get-NetAdapter -IncludeHidden -ErrorAction Stop)
  }
}

# Pure: the overall result and any failed optional tests in a WACK report.
function Get-WackSummary {
  param([Parameter(Mandatory)][xml]$Report)
  $failedOptional = @(foreach ($t in @($Report.SelectNodes('//TEST'))) {
    $result = $t.SelectSingleNode('RESULT')
    if ($t.GetAttribute('OPTIONAL') -eq 'TRUE' -and $result -and $result.InnerText.Trim() -eq 'FAIL') { $t.GetAttribute('NAME') }
  })
  $root = $Report.SelectSingleNode('/REPORT')
  [pscustomobject]@{ Overall = if ($root) { $root.GetAttribute('OVERALL_RESULT') } else { '' }; FailedOptional = $failedOptional }
}

Export-ModuleMember -Function *
