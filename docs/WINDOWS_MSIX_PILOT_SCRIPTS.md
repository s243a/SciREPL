# Running the MSIX pilot with scripts

This is the local MSIX pilot from [WINDOWS_MSIX_PILOT.md](WINDOWS_MSIX_PILOT.md),
with each step as a script in the repository instead of a block pasted into
PowerShell. The steps, the order, and the checks that stop a run are the same.

**Status: run end to end.** Pilot runs 2 and 3 (November 21–23, 2026) used
these scripts with no fixes needed; run 2 covered steps 1–8 and cleanup,
offline DOCX on both A and B included, and run 3 repeated the install and
upgrade through step 9 and cleanup. Results are in
[WINDOWS_MSIX_PILOT.md](WINDOWS_MSIX_PILOT.md). Pilot run 1 used the pasted
blocks, which stay as the reference. If a script stops, fix the script, not
the gate.

**Changed since those runs, run on Windows in pilot run 6** (placeholder
identity, main account): step 1–2's `upload` folder and `identity.json`,
packaging only tracked web files and inventoried bundles, step 3's identity
checks, signed copy of A and `signed.json`, the signed-hash checks in steps
5, 6 and 8, and the stricter ownership check in steps 6, 8 and cleanup
(Windows reported `SignatureKind 'Developer'`, and the installed block maps
matched `signed.json`). **The real-identity path** (see **With the Partner
Center identity** below) was rehearsed on Windows with a made-up identity in
pilot runs 7 and 8, including a mismatched identity that stopped step 3
before any certificate was made, and run with the Partner Center identity
in pilot run 9. Both can run in your main account (see **Which Windows
account**). Steps 6 and 8 print `Ownership check: SignatureKind …, installed
block map … = signed.json A` (B for step 8); record those lines. If either
stops instead, record the error: the guard stays, and cleanup will leave the
package installed for removal by hand.

The packed-tree check in `build-msix.mjs` compares each file in
`resources/www` by path **and bytes**: tracked files with the checkout's copy
(tied to the commit by the clean-checkout or upgrade-test check), bundle
files with their receipt's SHA-256. It does not cover the shell in
`app.asar`.

## Which Windows account

Your main account is fine for placeholder runs and for a rehearsal with a
made-up identity: their package family exists only for the pilot. It is also
reasonable for a real-identity run, as long as **that package family is not
installed and no data is left behind** in the account. Steps 5 and 6 check
both and stop otherwise; nothing in the scripts uninstalls anything to get
past that.

A separate local account is insurance, not a requirement. It isolates the
app's install and data (both are per user), but not the test certificate,
which step 3 trusts machine-wide (`LocalMachine\TrustedPeople`) and cleanup
removes by thumbprint.

If the Store copy of SciREPL has ever been installed in your account, a
real-identity run there stops at step 5 or 6. Then either use a separate
account, or first export and check anything you want to keep and uninstall
it yourself. The portable build's profile is separate from the Store data
and is not a backup of it: export notebooks and Shared Files from the Store
copy separately, or keep a package archive that includes them.

## Before you start

- **Windows 10 or 11 x64**, with the **Windows SDK** (MakeAppx, signtool) and
  the **App Certification Kit**.
- **PowerShell 7**: `winget install Microsoft.PowerShell`. The scripts declare
  `#Requires -Version 7` and refuse to run in Windows PowerShell 5.1.
- **Node 22** and **Git for Windows** on `PATH` in PowerShell (`git --version`
  should show `.windows.`). The build runs whichever `git` PowerShell finds
  first and passes it Windows paths without converting them; every pilot run
  has used Git for Windows there. (Cygwin's Git converts paths with
  `cygpath -u 'C:\…'` / `cygpath -w /cygdrive/c/…`, but the build doesn't do
  that.) The Git commands you type yourself (below) can use either Git for
  Windows in PowerShell or Cygwin's Git.
- **A fresh clone on a Windows drive**, used only for the pilot, with no
  local changes or untracked files: the build refuses anything else, so that
  A and B really come from the recorded commit.
  Not a `\\wsl.localhost\…` path: PowerShell treats those as remote and its
  default policy refuses unsigned scripts there. A clone made by Git is local,
  so `RemoteSigned`, PowerShell 7's default, runs the scripts unchanged.
- **A new run folder for each run**, for example `C:\scirepl-store-pilot\run-2`.
  It keeps everything the run produces.

Steps 3, 5 and cleanup change the machine or need an elevated session: run
them in PowerShell 7 **opened as administrator from your own account**. Run
everything else in a normal PowerShell 7 window. All commands run from the
repository root.

```powershell
$run = 'C:\scirepl-store-pilot\run-2'
$pilot = '.\desktop\electron\packaging\pilot'
```

Set those two in each window you open.

## Preparing the clone

Bring the clone to the commit you want to test, in whichever Git shell you
prefer. `<branch>` is `main` unless you are testing a pull request's branch.

PowerShell 7 (Git for Windows):

```powershell
cd C:\Users\<you>\Projects\SciREPL
git fetch origin
git switch <branch>
git pull --ff-only
git status --short          # must print nothing
git log --oneline -1        # the commit you expect
```

Cygwin:

```bash
cd "$(cygpath -u 'C:\Users\<you>\Projects\SciREPL')"   # the same clone
git fetch origin
git switch <branch>
git pull --ff-only
git status --short          # must print nothing
git log --oneline -1        # the commit you expect
```

The build checks the clone again with Git for Windows. The two Gits can
disagree about line endings or file timestamps, so if Cygwin's
`git status` is clean but the build says the checkout has changes, run
`git status` in PowerShell to see what Git for Windows sees, and fix that
before building. Run 5 updated its clone with Cygwin's Git and built without
this problem.

## 1–2. Build packages A and B

```powershell
npm run pilot:packages -- --run $run
```

This builds and collects both packages, about 1 GB of downloads and a few
minutes:

- **A** is this checkout at `HEAD`: `npm ci`, `configure`, `fetch:bundles`, then
  `package:windows:msix-pilot`. The checkout must be clean (`git status`
  shows nothing) before the build and still clean after it.
- **B** is a second clone in `$run\upgrade-src`, checked out at A's commit
  with Unix line endings, built the same way after `npm version patch` and
  `licenses:generate`. B records the same commit as A.
- Both lockfiles must stay unchanged by the setup, and the Electron lockfile
  by the build.
- Each package must be channel `store`, built from the expected commit, with
  the bundled DOCX library, and B must be newer than A.
- A's MSIX goes into `$run\upload`, with its SHA-256 in
  `$run\upload\candidate.json` (and its `build-info.json`), and is never
  changed after that. B's goes into
  `$run\B`. The identity used is recorded in `$run\identity.json`; every later
  step checks the packages against it. Both packages' hashes are printed at
  the end.

Add `--dry-run` to print the plan without building. The packaged app opens
and closes during the build: that is the packaged tests.

## 3. Sign (administrator)

```powershell
& "$pilot\Step3-Sign.ps1" -Run $run
```

First checks, before creating or signing anything, that the file in
`$run\upload` still has the hash recorded at build time, and that both
packages' manifests carry the run's package name and publisher
(`identity.json`), x64, and their own build versions, with B newer than A.

Then creates a self-signed certificate whose subject is the run's publisher
(`CN=SciREPL Local Test` for the placeholder), trusts it in
`LocalMachine\TrustedPeople` (never Trusted Root), signs a **copy** of A in
`$run\A` and package B in place, and requires `signtool verify /pa` and the
signer's thumbprint to match. The thumbprint goes in `$run\thumbprint.txt`;
`signed-packages.csv` records, for A and B, the unsigned and the signed
SHA-256. Finally it checks the file in `upload` again: it must be unchanged.
Only then does it write `$run\signed.json`: each signed file, its SHA-256
and its block-map hash. Steps 5, 6 and 8 use a package only through that
record, re-hashing the file immediately before WACK, install or upgrade, so a
replaced file or a step 3 that stopped part-way stops them. WACK and the
installs use the signed copies; the unsigned A is what would be uploaded.

## 4. Portable baseline (normal window)

First run a portable build once: the released portable zip, or this
checkout's `desktop\electron\out\SciREPL-win32-x64\SciREPL.exe`, which is
unpackaged and so uses the portable profile. Save a notebook named
`portable-canary` and close the app completely. Don't start the portable app
again until step 9.

```powershell
& "$pilot\Step4-Baseline.ps1" -Run $run
```

## 5. WACK on package A (administrator)

```powershell
& "$pilot\Step5-Wack.ps1" -Run $run
```

Checks first that the baseline belongs to this account and that nothing has
changed, then runs WACK and requires an overall `PASS`. It lists any failed
optional tests: record them. Pilot run 1 had one, **Blocked executables**,
from strings inside Electron's own binaries. WACK may run static checks only
("Running tests without application deployment"); record that too.

## 6. Install A (normal window)

```powershell
& "$pilot\Step6-InstallA.ps1" -Run $run
```

Repeats the clean-install checks, installs A, and checks that exactly A's
version is installed. It then gives the run a random RunId and writes it to
`$run\install-record.json` and to a marker,
`LocalState\scirepl-pilot-run.json`, in the package's data folder under
`%LOCALAPPDATA%\Packages`. Step 8 and cleanup act only on an install whose
marker carries this run's RunId, so an old run's scripts can't upgrade or
remove a later run's install, even one with the same version.

If Windows creates that data folder only when the app first starts, step 6
asks you to start SciREPL from the Start menu (step 1 below) and waits up to
10 minutes, then marks the install in the same run of the script. Nothing is
recorded until the marker is written, so an install is never left with a
pending record another run could claim. If the folder doesn't appear, step 6
fails with no record: step 8 and cleanup refuse that install, so remove it
with the block guide's cleanup and start a new run folder.

Then by hand, with the network on:

1. Start SciREPL from the Start menu. `portable-canary` must **not** appear.
2. Create a notebook named `store-canary` with a Python cell that prints
   something and a Markdown cell with `$e^{i\pi}+1=0$`. Run both.
3. Change a setting you'll recognise, such as the theme, and close the app.

## 7. Offline DOCX export (normal window)

Taking the machine offline also disconnects any assistant helping you from
the same machine, so have the remaining steps to hand first.

Take the machine physically offline: unplug network cables and turn Wi-Fi off
or airplane mode on. Disconnect VPNs. Note how you did it.

```powershell
& "$pilot\Step7-CheckOffline.ps1" -Run $run
```

It must print `… passed: …`, which is appended to `$run\offline-check.txt`.
If it lists anything, disconnect that and rerun; don't skip it. It checks
common active network paths, not proof of isolation. Then start SciREPL,
export `store-canary` as DOCX (no download or network prompt), open the file,
check the output and the formula, and close the app.

## 8. Upgrade to B, still offline (normal window)

```powershell
& "$pilot\Step8-UpgradeB.ps1" -Run $run
& "$pilot\Step7-CheckOffline.ps1" -Run $run
```

Before upgrading, the installed package must be this run's (its marker) and
exactly this run's A version. The upgrade installs B from its file, so it
needs no network, and must install exactly B's version with the same marker,
so the upgrade kept the data folder. Then start SciREPL: `store-canary` must still be
there with its output, and the setting kept. Export DOCX again and check it.

## 9. Profiles (normal window, network back on)

```powershell
& "$pilot\Step9-VerifyProfiles.ps1" -Run $run
```

The portable profile must match the step 4 snapshot, and the Store profile
must be at
`%LOCALAPPDATA%\Packages\<package family>\LocalCache\Roaming\SciREPL-Free-Store`.

Do any of the optional checks in the block guide's **Other checks before
inviting testers** now: cleanup uninstalls the app.

## Cleanup (administrator)

```powershell
& "$pilot\Cleanup.ps1" -Run $run
```

Removes the package (and with it `store-canary`) and this run's certificate,
then checks that the package, its data folder and both certificate entries
are gone. It removes the package only if it is shown to be this run's
install: its data folder's marker carries this run's RunId, **and** the
package itself is this run's. The marker survives a same-family upgrade, so
it proves only the profile; the package must also report the signature kind
step 6 recorded for its own install (never `Store`), and its installed
`AppxBlockMap.xml` must match this run's signed A or B. A package from
another run, one no run marked, a Store install, or a later build that
inherited the marker is left installed and the script fails after removing
this run's certificate. Step 8 applies the same check before upgrading.
If you have checked that the installed pilot is yours to remove, remove it
by hand with the block guide's cleanup. Keep `$run` as the record; `$run\upgrade-src` can be deleted.

## With the Partner Center identity

Only once the owner has reserved the name in Partner Center (Product
identity page). In the window used for step 1–2, before the build:

```powershell
$env:SCIREPL_MSIX_IDENTITY_NAME = '<Package/Identity/Name>'
$env:SCIREPL_MSIX_PUBLISHER = '<Package/Identity/Publisher, starting CN=>'
$env:SCIREPL_MSIX_PUBLISHER_DISPLAY_NAME = '<Package/Properties/PublisherDisplayName>'
npm run pilot:packages -- --run $run
```

Don't commit these values. The later steps need no environment: they read
`$run\identity.json`. What changes:

- **A** must come from a clean checkout at a pinned commit (build-msix.mjs
  refuses uncommitted changes for a real identity). Its unsigned file in
  `$run\upload` is the **upload candidate**, identified by the SHA-256 in
  `candidate.json`, not by its name.
- **B** is built with `SCIREPL_MSIX_UPGRADE_TEST=1`, which the pilot sets for
  B only (it refuses to start if the variable is already set). build-msix.mjs
  then accepts B's checkout only if it differs from A's commit in nothing but
  the scripted version raise: `package.json` identical except a higher
  `version`, `package-lock.json` identical except its root version, and the
  two notice files and `www/js/kernel_config.js` (configure-build writes the
  app version into it) identical once the new version is written back as the
  old one. Any other change, including an unrelated edit to `package.json` or the
  lockfile, stops the build. B's file is named `-upgrade-test` and stays out
  of `upload`. The suffix warns people; the recorded hash is the guard.
  **Never upload B.**
- Step 3 signs test copies with a self-signed certificate whose subject is
  the Partner Center publisher, so Windows accepts them locally. This is only
  for the local install. The Store signs the submitted package; no paid
  certificate is needed.
- Steps 6 and 8 check the identity of the package they install, and step 6
  checks the installed package's publisher.
- The package family is the Store app's: a Store-installed SciREPL is the
  same app to Windows, with the same data folder. Steps 5 and 6 refuse to
  start while any package with that name is installed or its data folder
  remains (see **Which Windows account**); cleanup and step 8 refuse a
  package Windows reports as Store-signed, or whose contents aren't this
  run's A or B. Nothing uninstalls a Store copy for you.

Upload exactly the file in `$run\upload`, after checking its SHA-256 against
`candidate.json` and the hash recorded with the run's WACK and install
results.

## Recording the run

Add a **Pilot run N** section to [WINDOWS_MSIX_PILOT.md](WINDOWS_MSIX_PILOT.md)
in the same form as run 1: the machine and tools, each step's result, failed
optional WACK tests, how the machine went offline, both DOCX results, the
Store profile path, the identity (placeholder or real), the unsigned and signed
package hashes from `signed-packages.csv`, and anything that stopped a script
and how it was fixed.

## What differs from the pasted blocks

- One run folder is passed as `-Run`; the blocks hard-coded `$pilot`.
- Steps 1 and 2 are one Node command. It runs `npm ci`, `configure` and
  `fetch:bundles` for A too; the block guide had them run by hand first.
  npm in B's clone runs without the parent's `npm_package_*` and
  `npm_config_local_prefix` variables, so it reads the clone's own
  `package.json`.
- The build refuses a checkout with changes or untracked files.
- Step 6 marks the install with a random RunId, waiting for first launch if
  the data folder appears only then. Step 8 upgrades only this
  run's install, from exactly A's version.
- Step 6 and step 8 check the installed version after `Add-AppxPackage`, and
  cleanup checks the package, its data and both certificates are gone. Run 1
  confirmed those by hand; errors from the Appx commands pass through the
  Windows PowerShell compatibility session, so the scripts check the result.
- Step 5 lists failed optional WACK tests. The gate is still the overall
  result.
- Cleanup removes the package only when it is this run's install; the block
  guide's cleanup removes any installed pilot package.
- Cleanup skips a certificate entry that is already gone, so it can be rerun.
- The identity comes from the run's `identity.json`, not a constant; step 3
  checks both manifests against it and signs a copy of A, leaving the unsigned
  upload candidate untouched.
