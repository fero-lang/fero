# Application Packaging (`fero package`)

`fero package` builds a binary or example target and packages it into native platform installers with **zero external packaging tools** (no `hdiutil`, `codesign`, `dpkg-deb`, `rpmbuild`, `mksquashfs`, or WiX required). All installer formats are generated in pure Fero via the official [`packager`](https://github.com/fero-crates/packager) crate ecosystem.

## Supported Formats & Targets

| Format | Extension | Target OS | Supported `--target` Values | Default for OS |
|---|---|---|---|---|
| `msi` | `.msi` | Windows | `windows-x64` | Yes (Windows) |
| `dmg` | `.dmg` | macOS | `macos-arm64`, `macos-x64` | Yes (macOS) |
| `deb` | `.deb` | Linux | `linux-x64`, `linux-arm64` | Yes (Linux) |
| `rpm` | `.rpm` | Linux | `linux-x64`, `linux-arm64` | No |
| `appimage` | `.AppImage` | Linux | `linux-x64`, `linux-arm64` | No |

Because Fero cross-compiles natively and every installer backend is implemented in pure Fero, you can package `.msi`, `.dmg`, `.deb`, `.rpm`, and `.AppImage` from **any** host OS using `--target` and `--format`.

> **Note on AppImage**: AppImage Type 2 prepends a small Linux ELF runtime stub before the SquashFS image. Supply the path to a prebuilt AppImage Type 2 runtime binary via `[...package.appimage] runtime = "..."`.

---

## Command-Line Usage

```sh
fero package [OPTIONS] [PATH]
```

### Options

| Flag | Description |
|---|---|
| `[PATH]` | Crate or workspace directory (default: `.`) |
| `-p <NAME>` | Workspace package to select (by package name) |
| `--bin <NAME>` | Package a specific binary target (`src/main.fr` or `src/bin/<NAME>.fr`) |
| `--all-bins` | Package every binary target in the selected package |
| `--example <NAME>` | Package a specific example target (`examples/<NAME>.fr` or `examples/<NAME>/main.fr`) |
| `--target <OS-ARCH>` | Compilation and packaging target (`macos-arm64`, `macos-x64`, `linux-x64`, `linux-arm64`, `windows-x64`; default: host) |
| `--format <FORMATS>` | Comma-separated output formats overriding `fero.toml` (e.g. `--format deb,rpm`) |
| `--gui` | Force GUI packaging mode (overrides `gui = false` in `fero.toml`) |
| `-o, --out-dir <DIR>` | Override output directory (default: `target/package/<os>-<arch>` or `.../examples` for examples) |
| `--skip-script` | Skip compiling and executing `package.fr` hook scripts |
| `--clean` | Clear the target's `FERO_PKG_CACHE_DIR` (in addition to `FERO_PKG_TEMP_DIR`) before packaging |
| `-s` | Strip debug information (DWARF) and symbol tables from the compiled binary |
| `-j, --jobs <N>` | Number of parallel build jobs |
| `-F, --features <FEATURES>` | Activate features (comma- or space-separated, repeatable) |
| `--all-features` | Activate all available features |
| `--no-default-features` | Disable the `default` feature |
| `--var <NAME=VALUE>` | Set a build variable read by `std::build::var` (repeatable) |
| `--timings` | Print compiler phase timing breakdown |
| `-q, --quiet` | Suppress progress output |

### Target Selection Rules

- `--bin`, `--example`, and `--all-bins` are mutually exclusive.
- Without any target flag:
  1. If the package has a single binary, that binary is packaged.
  2. If the package has multiple binaries and a main binary (`src/main.fr`), the main binary is packaged.
  3. Otherwise, if exactly one binary has a `[bin.<name>.package]` section, that binary is packaged.
  4. Otherwise, `fero package` reports the available binaries and asks for `--bin <NAME>` or `--all-bins`.
- Examples are **never** packaged automatically; pass `--example <NAME>` explicitly.

---

## Manifest Configuration (`fero.toml`)

Packaging metadata is configured per target under `[bin.<name>.package]` or `[example.<name>.package]`. Targets are **strictly independent**—there is no top-level `[package.bundle]` inheritance between binaries or examples.

```toml
[package]
name = "starlight"
version = "1.0.0"
description = "Cross-platform desktop application"
authors = ["Example Studio <hello@example.com>"]
license = "MIT"
homepage = "https://example.com/starlight"

[package-dependencies]
# Loaded ONLY during `fero package` when compiling `package.fr`
compress = "0.2.2"

[bin.starlight.package]
gui = true
name = "Starlight"
identifier = "com.example.starlight"
icon = "assets/icon.png"
resources = ["assets/audio", "assets/data", "LICENSE"]
# Optional custom script path (default: package.fr at package root)
# script = "scripts/package.fr"
# Optional hook stages (default: ["before"])
stages = ["before", "after"]

[bin.starlight.package.formats]
windows = ["msi"]
macos = ["dmg"]
linux = ["deb", "rpm"]

[bin.starlight.package.dmg]
volume-name = "Starlight Installer"
min-system-version = "13.0"
adhoc-sign = true
applications-symlink = true
category = "public.app-category.games"
copyright = "Copyright 2026 Example Studio"

[bin.starlight.package.dmg.extra-plist]
NSHighResolutionCapable = "true"

[bin.starlight.package.msi]
upgrade-code = "{11111111-2222-3333-4444-555555555555}"
manufacturer = "Example Studio"
install-dir-name = "Starlight"
language-id = 1033
start-menu-shortcut = true
desktop-shortcut = true
per-machine = true
compress = true

[bin.starlight.package.deb]
section = "games"
priority = "optional"
depends = ["libc6 (>= 2.31)"]
categories = ["Game"]

[bin.starlight.package.rpm]
release = "1"
group = "Amusements/Games"
requires = ["glibc"]
categories = ["Game"]

[bin.starlight.package.appimage]
runtime = "packaging/runtime-x86_64"
categories = ["Game"]

[example.demo.package]
gui = false
name = "Starlight Demo"
resources = ["examples/demo/data"]
```

If a binary or example name contains `-`, quote the table key (for example `[bin."my-app".package]`). Declaring `[bin.<name>.package]` or `[example.<name>.package]` for a target that does not exist is a manifest error.

### `gui = true` vs. Windows `#![windows_subsystem]`

`gui` controls **packaging layout and desktop integration**:

- **macOS (`.dmg`)**: Packages the binary into a `<Name>.app` bundle (`Info.plist`, `.icns`, `Contents/Resources/`, Mach-O + bundle `CodeResources` ad-hoc signature).
- **Linux (`.deb`, `.rpm`, `.AppImage`)**: Generates a `.desktop` entry with `Terminal=false` (instead of `Terminal=true`) and installs the application icon.
- **Windows (`.msi`)**: Creates Start Menu and/or Desktop shortcuts according to `[...package.msi]`.

`fero package` **does not** modify the Windows PE executable subsystem. On Windows, whether an executable opens a console window remains solely controlled by `#![windows_subsystem = "windows"]` in your Fero source file.

---

## Configuration Reference

### Target Table (`[bin.<name>.package]` / `[example.<name>.package]`)

| Key | Type | Default | Description |
|---|---|---|---|
| `gui` | `bool` | `false` | Enables GUI desktop bundle/shortcut integration |
| `name` | `string` | target name | Human-readable application display name |
| `identifier` | `string` | `com.fero.<target>` | Reverse-DNS identifier (macOS `CFBundleIdentifier`, MSI deterministic GUID seed, Linux desktop ID) |
| `icon` | `string` | *(none)* | Path to a PNG icon (resolved relative to package root, then `FERO_PKG_RESOURCES_DIR`); converted automatically to `.icns` / `.ico` / hicolor PNG |
| `resources` | `string[]` | `[]` | Files or directories (relative to package root) copied into `FERO_PKG_RESOURCES_DIR` before packaging |
| `script` | `string` | `package.fr` | Path to custom Fero packaging hook script (relative to package root or absolute) |
| `stages` | `string[]` | `["before"]` | Hook stages to run: `"before"`, `"after"`, or both |

### `[...package.formats]`

| Key | Type | Default | Allowed Values |
|---|---|---|---|
| `windows` | `string[]` | `["msi"]` | `"msi"` |
| `macos` | `string[]` | `["dmg"]` | `"dmg"` |
| `linux` | `string[]` | `["deb"]` | `"deb"`, `"rpm"`, `"appimage"` |

### `[...package.dmg]` (macOS `.dmg`)

| Key | Type | Default | Description |
|---|---|---|---|
| `volume-name` | `string` | `name` | Mounted HFS+ volume name |
| `min-system-version` | `string` | `"11.0"` | `LSMinimumSystemVersion` in `Info.plist` |
| `adhoc-sign` | `bool` | `true` | Apply pure-Fero Mach-O & bundle `CodeResources` ad-hoc signature |
| `applications-symlink` | `bool` | `true` | Include `/Applications` drag-install symlink at DMG root |
| `category` | `string` | *(none)* | `LSApplicationCategoryType` (e.g. `"public.app-category.utilities"`) |
| `copyright` | `string` | *(none)* | `NSHumanReadableCopyright` string |
| `extra-plist` | `table<string, string>` | `{}` | Extra string key-value entries added to `Contents/Info.plist` |

### `[...package.msi]` (Windows `.msi`)

| Key | Type | Default | Description |
|---|---|---|---|
| `upgrade-code` | `string` | UUIDv5 from `identifier` | Explicit MSI `UpgradeCode` GUID |
| `product-code` | `string` | UUIDv5 from `identifier` + `version` | Explicit MSI `ProductCode` GUID |
| `manufacturer` | `string` | `[package] authors` | MSI `Manufacturer` property |
| `install-dir-name` | `string` | `name` | Installation folder name under `Program Files` or `LocalAppData` |
| `language-id` | `u16` | `1033` | Windows Installer LCID (e.g. `1033` en-US, `2052` zh-CN) |
| `start-menu-shortcut` | `bool` | `true` | Create Start Menu shortcut when `gui = true` |
| `desktop-shortcut` | `bool` | `false` | Create Desktop shortcut when `gui = true` |
| `per-machine` | `bool` | `true` | `true`: per-machine (`ProgramFiles64Folder`); `false`: per-user |
| `compress` | `bool` | `true` | `true`: MSZIP CAB compression; `false`: uncompressed Store |
| `extra-properties` | `table<string, string>` | `{}` | Extra key-value entries added to the MSI `Property` table |

### `[...package.deb]` (Debian/Ubuntu `.deb`)

| Key | Type | Default | Description |
|---|---|---|---|
| `section` | `string` | `"utils"` | Debian `Section:` control field |
| `priority` | `string` | `"optional"` | Debian `Priority:` control field |
| `maintainer` | `string` | `[package] authors` | Debian `Maintainer:` control field |
| `depends` | `string[]` | `[]` | `Depends:` package list |
| `recommends` | `string[]` | `[]` | `Recommends:` package list |
| `conflicts` | `string[]` | `[]` | `Conflicts:` package list |
| `replaces` | `string[]` | `[]` | `Replaces:` package list |
| `provides` | `string[]` | `[]` | `Provides:` package list |
| `categories` | `string[]` | `["Utility"]` | `.desktop` `Categories=` entries |
| `pre-install` | `string` | *(none)* | File path or inline shell script for `preinst` |
| `post-install` | `string` | *(none)* | File path or inline shell script for `postinst` |
| `pre-remove` | `string` | *(none)* | File path or inline shell script for `prerm` |
| `post-remove` | `string` | *(none)* | File path or inline shell script for `postrm` |

### `[...package.rpm]` (Red Hat/Fedora `.rpm`)

| Key | Type | Default | Description |
|---|---|---|---|
| `release` | `string` | `"1"` | RPM release tag (e.g. `"1.fc40"`) |
| `epoch` | `u32` | *(none)* | Optional numeric RPM epoch |
| `group` | `string` | `"Applications/System"` | RPM package group |
| `packager` | `string` | *(none)* | Optional `Packager` header |
| `requires` | `string[]` | `[]` | Runtime `Requires` dependencies |
| `provides` | `string[]` | `[]` | Provided capabilities |
| `conflicts` | `string[]` | `[]` | Conflicting packages |
| `obsoletes` | `string[]` | `[]` | Obsoleted packages |
| `categories` | `string[]` | `["Utility"]` | `.desktop` `Categories=` entries |
| `pre-install` | `string` | *(none)* | File path or inline scriptlet for `%pre` |
| `post-install` | `string` | *(none)* | File path or inline scriptlet for `%post` |
| `pre-uninstall` | `string` | *(none)* | File path or inline scriptlet for `%preun` |
| `post-uninstall` | `string` | *(none)* | File path or inline scriptlet for `%postun` |

### `[...package.appimage]` (Linux `.AppImage`)

| Key | Type | Default | Description |
|---|---|---|---|
| `runtime` | `string` | *(required for `appimage`)* | Path to prebuilt AppImage Type 2 ELF runtime binary |
| `categories` | `string[]` | `["Utility"]` | `.desktop` `Categories=` entries |
| `custom-apprun` | `string` | *(auto-generated)* | File path or inline script replacing the generated `AppRun` |
| `extra-desktop-entries` | `table<string, string>` | `{}` | Extra key-value lines written into the root `.desktop` file |

---

## Packaging Hook Scripts (`package.fr`)

Similar to `build.fr` for compilation, a package can include a `package.fr` script (written in Fero) to compress assets, generate icons/manifests, or post-process installers.

### Discovery & Dependencies

- **Script discovery**:
  1. Explicit `script = "..."` in `[bin.<name>.package]` / `[example.<name>.package]`.
  2. For directory examples (`examples/<name>/`), `examples/<name>/package.fr` if present.
  3. `<package-root>/package.fr` if present.
- **`[package-dependencies]`**: Dependencies declared under `[package-dependencies]` are resolved and compiled **only** when `fero package` compiles the hook script—never during `fero build`, `fero run`, `fero test`, `fero doc`, or by downstream library consumers.
- **Formatting**: `fero fmt` automatically discovers and formats `package.fr`, `examples/<name>/package.fr`, and configured `script` files.
- The script is compiled **once** per target run and invoked for each active stage in `stages` (default `["before"]`). Pass `--skip-script` to bypass script execution.

### Four Isolated Directories

Every `(target-triple, kind-name)` combination receives four isolated directories:

| Environment Variable | Path | Lifecycle |
|---|---|---|
| `FERO_PKG_TEMP_DIR` | `target/package/tmp/<os>-<arch>/<kind>-<name>` | **Cleared before every run**; scratch space for intermediate files |
| `FERO_PKG_CACHE_DIR` | `target/package/cache/<os>-<arch>/<kind>-<name>` | **Preserved across runs** (cleared with `--clean`); for expensive asset caches (compressed audio, packed textures) |
| `FERO_PKG_RESOURCES_DIR` | `<FERO_PKG_TEMP_DIR>/resources` | Staging root pre-populated with static `resources`; everything present here after `before` is bundled into the installer |
| `FERO_PKG_OUT_DIR` | `target/package/<os>-<arch>` (or `.../examples` for examples, or `-o <DIR>`) | Final output directory where installer artifacts are written |

### Environment Variables Passed to `package.fr`

| Variable | Value |
|---|---|
| `FERO_PKG_STAGE` | `"before"` or `"after"` |
| `FERO_PKG_NAME` | `[package] name` |
| `FERO_PKG_VERSION` | Package version (defaults to `"0.1.0"` if omitted) |
| `FERO_PKG_DISPLAY_NAME` | Resolved application display name |
| `FERO_PKG_IDENTIFIER` | Resolved reverse-DNS identifier |
| `FERO_PKG_OS` | `"macos"`, `"linux"`, or `"windows"` |
| `FERO_PKG_ARCH` | `"arm64"` or `"x64"` |
| `FERO_PKG_TARGET` | Full target triple (e.g. `"macos-arm64"`, `"windows-x64"`) |
| `FERO_PKG_TARGET_KIND` | `"bin"` or `"example"` |
| `FERO_PKG_TARGET_NAME` | Binary or example target name |
| `FERO_PKG_GUI` | `"1"` if GUI mode is enabled, `"0"` otherwise |
| `FERO_PKG_MANIFEST_DIR` | Absolute path to the package root (also the script's working directory) |
| `FERO_PKG_BIN_PATH` | Absolute path to the compiled target executable (may be inspected or post-processed in `before`) |
| `FERO_PKG_TEMP_DIR` | Isolated per-run temporary directory |
| `FERO_PKG_CACHE_DIR` | Isolated persistent cache directory |
| `FERO_PKG_RESOURCES_DIR` | Staged resources root |
| `FERO_PKG_OUT_DIR` | Final installer output directory |
| `FERO_PKG_ARTIFACTS` | *(only in `after` stage)* Newline-separated absolute paths of all generated installer files |

### Example `package.fr`

```fero
fn main() {
    let stage = std::env::var("FERO_PKG_STAGE").unwrap();
    let res_dir = std::env::var("FERO_PKG_RESOURCES_DIR").unwrap();
    let cache_dir = std::env::var("FERO_PKG_CACHE_DIR").unwrap();
    let target = std::env::var("FERO_PKG_TARGET").unwrap();

    if stage == "before" {
        // Build or reuse expensive processed assets in FERO_PKG_CACHE_DIR,
        // then copy the final files into FERO_PKG_RESOURCES_DIR.
        let cached = format!("{}/assets.pak", cache_dir);
        if !std::path::Path::new(cached.as_str()).exists() {
            std::fs::write(cached.as_str(), b"packed-assets").unwrap();
        }
        std::fs::copy(cached.as_str(), format!("{}/assets.pak", res_dir)).unwrap();
        println!("prepared resources for {}", target);
    } else if stage == "after" {
        let artifacts = std::env::var("FERO_PKG_ARTIFACTS").unwrap();
        for path in artifacts.lines() {
            println!("artifact ready: {}", path);
        }
    }
}
```

---

## Cross-Platform Packaging Examples

```sh
# Package the default binary for the host platform
fero package -s

# Package a macOS Apple Silicon .dmg from any host OS
fero package -s --target macos-arm64 --format dmg

# Package Linux .deb and .rpm from macOS or Windows
fero package -s --target linux-x64 --format deb,rpm

# Package a Windows .msi installer from macOS or Linux
fero package -s --target windows-x64 --format msi

# Package a specific binary or example in a workspace
fero package -p my-app --bin server --target linux-arm64 --format deb
fero package --example demo
```

---

## Underlying Pure-Fero Crate Ecosystem

If you want to invoke installer generation programmatically from your own Fero tools or build pipelines, use the [`packager`](https://github.com/fero-crates/packager) crate directly (and its underlying format crates on the [Fero Registry](https://fero-lang.github.io/registry/)):

- `packager` — high-level cross-platform packager (`PackageSpec`, `Packager::build`, format options with chainable builders)
- `ar`, `tar`, `cpio`, `cfb`, `cab`, `squashfs`, `hfsplus`, `udif` — archive, container, and filesystem codecs
- `ico`, `icns` — Windows & macOS icon codecs
- `macho-sign` — pure-Fero Mach-O 64-bit ad-hoc & `.app` bundle signer
- `pe-res` — Windows PE/COFF `.rsrc` icon resource embedder
