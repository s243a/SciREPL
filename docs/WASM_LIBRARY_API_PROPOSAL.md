# Proposal: managed, local WebAssembly library APIs

**Status:** deferred design proposal, not an implementation or release commitment.
**Scope:** SciREPL Free's existing notebook and package architecture; assess shared compatibility with Pro. No new compiler, default runtime download, native process bridge, hosted service or proof checker is required.

## 1. Why and where

A compiled library can behave like a local API: install the binary once, load an instance, call named functions with typed data, and reuse that instance from notebook cells. Unlike HTTP, the computation takes place on the device and does not require a server. A package may contain a numerical routine, a simulation or an inference model plus its weights, without requiring the user to compile Rust or Go every time a cell runs.

**Recommendation: Free owns the interoperable execution and package format.** A workbook that uses a local library should not require a subscription merely to open or calculate. Free and Pro should be able to exchange the same packages, with identical numerical and security semantics. Pro might later offer optional AI-assisted library authoring, dependency assistance or explicitly authorized remote builds, not a proprietary ABI. Those features are separate and require their own disclosure, consent and design. There is no default network access or paid compute in this proposal.

## 2. Build on what exists

This is an improvement to the existing feature, not a new WebAssembly invention.

- [Package v2](packages.md#wasm_modules) describes `wasm_modules`, informational exports, raw Wasm exports, the JSON FFI and optional JavaScript imports wrappers.
- [PackageLoader](../www/js/package_loader.js) currently compiles and instantiates modules during package loading, places each instance under `window.wasmModules[name]`, stores bytes in SharedVFS and supplies a synchronous JSON caller. Existing examples use Rust-generated libraries. `_makeJsonCaller` exchanges NUL-terminated strings via the exported memory, alloc, dealloc and call routines.
- [Python bridge](../www/js/prelude.py) supplies `wasm_call`; the existing Prolog and JavaScript paths also use this registry. [FFI tests](../tests/test_wasm_ffi.mjs) cover JS, Python, Prolog and SharedVFS result sharing.

These observations are from source inspection, not a new executed test or performance claim. In particular, the current loader evaluates optional package-supplied `js_wrapper` text with `new Function` in the application context. Missing binaries and exceptions can be logged rather than making the package load fail. Its synchronous caller does not provide an interruption boundary; the result scan has a size limit but not a complete checked length/ownership protocol and cleanup is not protected against traps. Treat these as review items for a managed path, not a claim that existing packages are malicious. Neither a digest nor a worker alone makes arbitrary JavaScript safe.

## 3. Architecture and user interface

Keep the package installer, notebook manager, output renderer and virtual file system. Add an opt-in module manager and host-maintained adapters rather than a new source-language kernel. Store managed module bytes outside notebook-writable SharedVFS, in a dedicated package-owned immutable-by-API store; verify exact digest and manifest on every load, including restored packages. The current legacy copy under `/shared/lib/wasm` is not authoritative for managed modules.

```text
Package archive: manifest + wasm + optional data/documentation
                  |
          validate and install (no guest execution)
                  |
        local immutable module store / version registry
                  |
       explicit load -> restricted worker -> Wasm instance
                  |                              |
      notebook call(method, args) <---- JSON result / diagnostic
                  |
        unload/reset/cancel -> retire worker, preserve source
```

**Install** records exact bytes, integrity, module identity, ABI, limits and available methods; it must not run guest code. **Load** checks the selected module and capabilities again, then initializes once in a dedicated worker. **Call** dispatches a method with validated arguments and returns data or a structured failure. **Reset** creates a fresh instance. **Unload** releases the live worker and removes the session handle, not the installed bytes. **Uninstall** releases relevant workers and owned files after checking references. On an app restart only installed bytes and metadata may be restored; no silent guest execution or restoration of live memory.

Proposed JavaScript cell interface (illustrative, not implemented):

```javascript
const math = await wasm.load("sci_math", { version: "1.0.0" });
const result = await math.call("multiply", { a: 6, b: 7 });
console.log(result.result); // 42
await math.close();
```

Users can also provide the exact package/module digest, which is strongly preferred for a saved reproducible workbook. A future package UI could list installed modules, versions, documented methods, download/installed size, loaded status and permission requirements, with a load/reset/unload control. Keep ordinary JSON results renderable by existing notebook tables and plotting; no mandatory custom output renderer.

The public contract should be asynchronous because worker messaging can suspend. Do **not** change the meaning of the existing synchronous `window.wasmModules.*.call` or assume that synchronously blocking Python/Prolog can call a worker. First implement the JavaScript path, then evaluate explicit async adapters for Pyodide (top-level `await` and JS Promise interop) and SWI-Wasm (its JS Promise-await facility). These are candidate mechanisms; verify their availability in SciREPL's pinned builds and actual execution path rather than assuming that a documented upstream feature works in every cell. Test await/suspension, serialization, exception and cancellation semantics. Preserve today's legacy JS/Python/Prolog package examples until a tested migration exists.

### Identity, reuse and state

The package identity, version, module name, Wasm digest and ABI together select the binary. Refuse ambiguous aliases and conflicting bytes at the same identity; do not silently overwrite a live handle. Reuse the compiled module and same live instance for repeated calls in one notebook session, serialize access to each instance with a bounded FIFO request queue, coalesce concurrent loads, and explicitly reject a request when the queue is full. Cancel queued work without executing it; cancellation of a running call retires the instance and rejects its outstanding requests. By default, different notebook sessions have different instances (and therefore independent guest state); sharing requires an explicit option with lifecycle and ownership rules. Handles identify an exact instance generation, not a mutable global alias. Drop stale responses after a cell is cancelled, a notebook closes or an instance resets. Transient compiled caches are performance optimizations, never evidence that a module has been authorized or that a call ran.

## 4. Package metadata and ABI

Keep package v2 for existing packages. Add an explicitly negotiated managed profile, and require new readers to refuse unknown versions and mixed legacy/managed execution fields. **Do not rely on old readers rejecting a new version:** the shipped loader's `_parseManifest` warns about an unknown `format_version` and continues (see `package_loader.js:130–133` on the reviewed base). A managed-only package must be inert to these older readers even if they accept the manifest. The pilot uses a valid `scirepl.json` with a managed-only allowlist of fields, a dedicated module payload directory, and no legacy `wasm_modules`, `js_wrapper`, `files`, `search_paths`, `notebooks`, or auto-executable source/notebook entries. Old readers may report an import or reject it depending on entry point, but a conforming managed package must not instantiate a guest, mount executable support, create a notebook, or evaluate a wrapper in them. New readers must reject any hybrid package, and the publisher must never emit one. This cannot protect old releases against intentionally malformed or malicious legacy archives; it specifies the compatibility guarantee for conforming artifacts. Test actual shipped Free and Pro import entry points before release. One possible future manifest (field names and format version placeholders require design review):

```json
{
  "format_version": "3.0",
  "name": "Sci Math",
  "version": "1.0.0",
  "managed_wasm": [{
    "name": "sci_math",
    "file": "wasm/sci_math.wasm",
    "sha256": "<digest of exact binary>",
    "abi": "scirepl-json-buffer-v1",
    "methods": ["multiply"],
    "capabilities": [],
    "limits": {
      "memory_bytes": 67108864,
      "request_bytes": 1048576,
      "response_bytes": 1048576,
      "call_timeout_ms": 5000
    }
  }]
}
```

Numbers above are initial candidate ceilings for a tiny demo, not measured device capacity. Host policy takes the smaller of package-requested and host-allowed limits. No unknown ABI, import, capability or default grant is accepted. Method names are declared and the manager checks them before dispatch. Metadata is not proof of correct guest behavior; pin and validate the actual binary and adapter identity too.

**First managed ABI: explicit caller-owned buffers, bounded JSON bytes.** Keep raw exports and legacy JSON FFI as distinct compatibility paths, not interchangeable with the new ABI. For a pure wasm32 module, propose a memory and exports:

- `alloc(length) -> pointer` and `dealloc(pointer,length)`: exact allocator contract; zero is reserved as failure; define behavior for zero lengths and enforce non-overlap with live buffers.
- `call_json(request_ptr, request_len, response_ptr, response_capacity) -> i32`: positive byte length on success, documented negative status on failure. Request is UTF-8 JSON such as `{"method":"multiply","args":{"a":6,"b":7}}`. Response is UTF-8 JSON, e.g. `{"result":42}`. No NUL-terminated scan or returned guest-owned allocation.
- Host allocates bounded request and response buffers, validates unsigned pointer/length arithmetic against current memory, reacquires views after any memory growth, checks the returned length before reading, decodes strictly and parses/validates result shape. Never retry an overflowed output automatically: a stateful method may already have performed work. Release exactly the owned buffers, including normal error paths. After a trap or invalid ABI response, terminate the instance rather than trust cleanup or permit reuse.

A JSON numeric value must not silently round large exact integers. Define finite safe-range numbers for the initial profile, and represent larger integers or exact decimals as documented strings/typed records, rejecting NaN/Infinity and unsupported inputs before dispatch. Limit nesting, list size and bytes on both sides. Future arrays or tensors may merit binary buffers or typed SharedVFS objects with explicit length, shape and ownership; do not add that complexity to the first demo.

Existing libraries can remain on the legacy trusted-package path. A compatibility adapter is only appropriate after testing allocator and result ownership for the actual legacy fixture; do not assume arbitrary Rust, Go or command executables automatically implement this ABI.

## 5. Security, permissions and resource use

The managed v1 profile is deliberately narrow: no package-supplied JavaScript, dynamic evaluation, arbitrary imports, WASI filesystem/network, shared memory/threads, imported tables or start function. Reject unsupported features and exports needed for initialization before instantiating. Only fixed, reviewed host adapters are permitted; a later Go runtime shim or WASI adapter is a separate versioned capability review. A general app JavaScript cell remains powerful; this proposal restricts what a managed library can do through its host, not everything JavaScript notebook authors can do.

- Parse archive entries and manifest under total byte/count/expansion limits; reject path escape, duplicates, wrong hashes and wrong format. Integrity identifies content, not publisher trust. Show the package's provenance; enforce current [catalogue and network-consent rules](CATALOG_SOURCES.md) for acquisition and explicit permission for capabilities. Install does not silently fetch dependencies or execute any code.
- Validate the actual Wasm import/export/type and memory sections against the chosen profile using a bounded parser or an independently reviewed validator. For v1 require wasm32, exactly one bounded nonshared memory, and a declared maximum no greater than host policy; reject missing maxima, incompatible layout, unexpected imports or an executable start section. Do not infer limits from `WebAssembly.Module.imports` alone or accept the manifest's limit as enforcement.
- Dedicated worker per live instance, bounded message protocol, no arbitrary host callbacks, no DOM or ambient notebook data. Use an application-controlled worker with restrictive content/security policy and no network bridge to guest. Workers can themselves have browser network APIs; refusing package JavaScript and exposing only approved Wasm imports is essential. No live SharedVFS access in v1; data inputs are explicitly passed by the caller, with validated copies. A future file capability must use a narrow read/write namespace with quotas and explicit user selection.
- Bound binary size, compile/init timeout and call timeout before load; cancellation terminates the worker, rejects all its pending calls, and invalidates the instance. Do not promise in-process interruption of arbitrary Wasm. Bound simultaneous instances and total declared memory and cache budgets across kernels. Guest linear memory limits are not proof of a total process RSS limit: JIT, GC, decoding, other browser memory and OS policies can still cause exhaustion or tab termination. Keep allocation, timeout, cancellation, trap, invalid ABI and ordinary method errors separate. A resource failure is not a result.

**Compatibility boundary:** The existing v2 arbitrary-wrapper mechanism is legacy and must not be routed through the managed path or advertised as equivalent isolation. Before release, audit install/autoload and consent for legacy packages separately and clearly identify their different trust model. This proposal does not silently disable or rewrite existing packages; migration or hardening needs its own compatibility tests and approval.

## 6. Build outside SciREPL

Ship a tiny SDK/example package showing how to produce the supported library ABI in Rust. The SDK must explicitly configure the Wasm linker memory maximum (for Rust/LLD, for example `-C link-arg=--max-memory=67108864`) plus initial memory and stack size compatible with the chosen budget; the ordinary default `wasm32-unknown-unknown` output may not declare a maximum. Verify the actual output sections rather than trusting the flags. The library author compiles on a desktop or CI once and gives users a package; Android users may experiment with Termux for small projects if their toolchain/target supports it. Not a mandatory mobile build path. Record compiler, target, dependency lock and binary digest for future reproducibility. No native dynamic library loading.

A follow-up Go adapter may be useful: [Go's browser Wasm documentation](https://go.dev/wiki/WebAssembly) describes the paired JavaScript runtime; [Go's exported-function/WASI reactor documentation](https://go.dev/blog/wasmexport) describes another host contract. Neither is a drop-in replacement for this initial pure-library ABI. Compare standard Go and a compatible small compiler target only after a measured adapter demo. Do not require GoNB or a Jupyter backend on a phone.

[AnTT's standalone checker](https://github.com/anthropics/rattle/tree/main/antt) is a separate possible interactive kernel with proof-source checking, imports and diagnostics, rather than one numerical library method. A restricted checker worker could reuse this infrastructure where suitable; it does not imply executable Rattle verification or trusted theorem import. These related ideas remain deferred.

## 7. Smallest useful pilot and acceptance criteria

Proceed only after separate approval. Start with one local, checked-in fixture that exports multiply plus a stateful counter. No toolchain install at runtime, cloud service, AI, third-party wrapper, WASI, full Go/AnTT support or undocumented permission. Use one isolated manager module, fixture manifest and browser tests. Preserve existing package/kernel behavior on the same exact base. Then test explicit cross-language adapters one by one. Separately track legacy JSON FFI cleanup after traps and safe handling when the NUL scan reaches its limit or no terminator is present; an unknown allocation size must not be passed to `dealloc`. These are existing-path fixes, not prerequisites for changing the managed ABI, and deserve their own regressions and review.

| Area | Acceptance evidence |
|---|---|
| Load and call | Exact binary pin; install without execution, explicit load, two successive calls to one instance; correct result and state; two notebooks independent. |
| Identity and persistence | Wrong digest, unsupported/ambiguous manifest, hybrid fields, collision and missing binary refuse in new readers. Import the exact conforming pilot archive using current released Free and Pro loaders and prove it stays inert (no guest calls, wrapper evaluation, executable mounts or automatic notebook activation), even if reported as installed. Unload/reload resets state; reopening notebook requires explicit load; offline installed package works with no network requests. |
| ABI | Unicode, zero/maximum lengths, out-of-range integer, invalid UTF-8/JSON/return length, out-of-bounds or overlapping buffers, allocation failure, growth and trap covered. No retry of ambiguous calls; bad guest is discarded. |
| Isolation and cancellation | Reject custom JS/imports, missing memory maximum, oversized memory, forbidden start section and unsupported binary; infinite guest loop cancelled; pending calls and stale replies cannot update the UI; another notebook remains usable. |
| Compatibility | Existing v2 and FFI tests still pass, no default download/policy change, and no new permission prompt for existing unrelated notebooks. Pro compatibility verified separately before shared rollout. |
| Performance | Cold compile/instantiate time, warm call latency, compressed/install size, observed peak resident/process memory where possible and declared memory; repeated calls/loads/unloads; test at least browser/PWA, the Electron Windows preview's `app://` origin under its CSP, and Android Capacitor WebView, including a low-memory case and coexistence with another active kernel. On each platform prove worker initialization and actual termination on cancellation. No performance claim without measurement. |

This is a deferred proposal. Keep the first implementation small and independently reviewable; do not bundle a compiler or broaden imports to achieve a demo.
