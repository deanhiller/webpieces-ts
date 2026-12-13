# Named Node executable identity

Issue [#1556](https://github.com/deanhiller/webpieces-ts/issues/1556) replaces shared-inode executable
aliases. macOS caches executable vnode identity, so a hardlink can misattribute unrelated processes.
The new files have independent inodes, retain upstream bytes/signatures, and keep the intended basename.

The cache is `~/.webpieces/process-names-v2/<runtime>/<name>/<generation>/bin`. It is outside legacy
`bin` so older installed four-day pruners cannot remove a new live executable. Runtime identity includes
SHA-256 of bytes/mode and the canonical split-libnode location. Provisioning from an already named
runtime recovers that same identity. A Node upgrade selects another immutable path, preserving old
absolute `process.execPath` child launches. Each generation has a scoped `lib` symlink for Homebrew.
No executable symlink/hardlink fallback exists. No temporary staging alias is ever executed.

macOS uses `cp -c -p`, which requests `clonefile` and falls back to a copy across volumes or unsupported
filesystems. Other platforms request Node's FICLONE copy. Private staging is fsynced, validated against
the expected source identity, then atomically renamed. Existing executable/source inodes are never
written or chmodded; old hardlinks/symlinks at a destination are replaced atomically. A current copy
is reused; no slot checkout, release callback or fixed pool is involved. Windows keeps its POSIX-only
fallback. Build names still take precedence over session names, with unchanged shell argument quoting.

Four days since acquisition makes an entry eligible for opportunistic pruning. The build launcher
owns the launch gap. Session env files require an identified Claude process owner, rather than all shell
ancestors. Owner PIDs carry birth identity: proven death/reuse clears them; unreadable identity retains.
A process-path/environment/executable snapshot preserves orphan descendants and PATH dependencies.
Only matching cache paths cross the machine port; raw environments are never logged or returned.
Inspection failure retains entries. An unidentifiable session owner fails open without a PATH line.

Acquisition registers its owner before checking retirement; retirement marks before checking owners.
A second process inspection after reconciling owners covers a launcher exiting into descendants.
Retired generations remain available to existing processes but reject new acquisitions. Generation
numbers are never reused: zero-byte tombstones reserve them, including against suspended provisioners.
This intentionally retains small metadata per retired generation; executable payloads are reclaimed.
Each pass reclaims at most 32 aged entries, oldest first. Observed-live entries move to the back of the
age queue, preventing starvation. Crashed private staging/trash is reclaimed with its containing inactive
entry. No hard byte quota evicts live dependencies; unavailable inspection can defer disk reclamation.

## Retained macOS integration probe

The standalone probe loads public `NodeProcessName`, `MachineApi`, `MachineClient` and `ProcessBindings`
from the **exact prefix supplied**. It rebinds only the existing machine filesystem/source ports to a
disposable cache; `HOME` and live wrappers are untouched. All children/files belong to the probe and are
cleaned in `finally`. Run installed acceptance with the exact umbrella installation prefix:

```sh
node docs/operations/process-identity-probe.cjs \
  /absolute/exact/installation/prefix \
  /private/tmp/wp-identity-installed-cache
```

For a source run, the same script uses the repo's normal TypeScript path mappings via loaders:

```sh
TS_NODE_PROJECT=tsconfig.base.json TS_NODE_TRANSPILE_ONLY=1 \
  node -r ts-node/register -r tsconfig-paths/register \
  docs/operations/process-identity-probe.cjs \
  "$PWD" /private/tmp/wp-identity-source-cache
```

The script creates an independent disposable normal-Node baseline, then asserts `libproc.proc_pidpath`
for that normal Node, two names, reuse, and atomic migration. Actual upstream source bytes, mode, inode
and signature are checked before and after separately. Existing installed legacy hardlinks may already
have polluted the upstream source inode's cached kernel path; a misleading returned alias is not proof
that the correspondingly named agent caused an access. The probe neither resets that cache nor changes
live wrappers. This isolates the baseline exactly as the original issue's reproduction did. It also checks
distinct inodes; concurrent reuse; unchanged source bytes/mode/signature; an aged live runtime launching
a real child through its absolute execPath; unknown-inspection retention; and eventual inactive reclaim.
Age is simulated through timestamps and unknown inspection through the external machine port; process
execution, kernel paths, signature, migration and disk measurements are real. Source CI specs never
spawn a shell for these feature scenarios. The manual probe is the separate OS integration check.

A source run on 2026-12-13 measured a 111,670,672-byte Node: normal-copy volume delta 114,760 KiB,
clonefile delta 8 KiB. Per-file allocated blocks were 117,506,048 and 111,673,344 bytes respectively;
shared extents are counted by both file stats, so those counts do **not** measure exclusive storage.
Volume deltas are observations on an active APFS volume, not guaranteed costs on every filesystem.

## Release and existing processes

Merge is source acceptance only. Publish through the normal Webpieces release, upgrade the consumer's
installed umbrella, and rerun the identical probe against that exact prefix. Regenerate consumer
instructions through the installed tooling after upgrade; do not hand-edit generated instructions.
Existing services and sessions require their normal authorized restart to execute corrected binaries.
A source merge cannot repair a running process's cached attribution. No TCC reset, permissions change,
protected-folder access, scanner action, live-wrapper rewrite or unrelated service restart is part of
this repair. Parent coordination owns installed smoke/main synchronization and pending release acceptance.
