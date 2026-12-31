# Application Packaging (`fero package`)

`fero package` builds a binary or example target and packages it into native platform installers with **zero external packaging tools** (no `hdiutil`, `codesign`, `dpkg-deb`, `rpmbuild`, `mksquashfs`, or WiX required). All installer formats are generated in pure Fero via the official [`packager`](https://github.com/fero-crates/packager) crate ecosystem.

## Supported Formats & Platforms

| Format | Extension | Target OS | Supported `--platform` Values |
|---|---|---|---|
| `msi` | `.msi` | Windows | `windows-x64` |
| `dmg` | `.dmg` | macOS | `macos-arm64`, `macos-x64`, `macos-universal` |
| `deb` | `.deb` | Linux | `linux-x64`, `linux-arm64` |
| `rpm` | `.rpm` | Linux | `linux-x64`, `linux-arm64` |
| `appimage` | `.AppImage` | Linux | `linux-x64`, `linux-arm64` |
| `zip` | `.zip` | Windows, macOS, Linux | All platforms (`macos-arm64`, `macos-x64`, `macos-universal`, `linux-x64`, `linux-arm64`, `windows-x64`) |

Because Fero cross-compiles natively and every installer backend is implemented in pure Fero, you can package `.msi`, `.dmg` (including Universal2 `macos-universal` combining `macos-x64` and `macos-arm64`), `.deb`, `.rpm`, `.AppImage`, and ready-to-run portable `.zip` archives from **any** host OS using `--platform` and `[...package.formats]` in `fero.toml`.

> **Note on AppImage**: On first use for a given architecture, `fero package` automatically downloads and caches the official AppImage Type 2 ELF runtime (`runtime-x86_64` or `runtime-aarch64`) from `AppImage/type2-runtime`—no manual runtime configuration is required.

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
| `--platform <PLATFORM>` | Packaging platform (`macos-arm64`, `macos-x64`, `macos-universal`, `linux-x64`, `linux-arm64`, `windows-x64`; default: host) |
| `-o, --out-dir <DIR>` | Override output directory (default: `target/package/<platform>` or `.../examples` for examples) |
| `-s` | Strip debug information (DWARF) and symbol tables from the compiled binary |
| `-j, --jobs <N>` | Number of parallel build jobs |
| `-F, --features <FEATURES>` | Activate features (comma- or space-separated, repeatable) |
| `--all-features` | Activate all available features |
| `--no-default-features` | Disable the `default` feature |
| `--var <NAME=VALUE>` | Set a build variable read by `std::build::var` (repeatable) |
| `-q, --quiet` | Suppress progress output |
| `-v, --verbose` | Show `build.fr` and `package.fr` script output even when they succeed |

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
default-locale = "en"
resources = ["assets/audio", "assets/data", "LICENSE"]
# Optional custom script path (default: package.fr at package root)
# script = "scripts/package.fr"
# Optional hook stages (default: ["before"])
stages = ["before", "after"]

[bin.starlight.package.l10n.zh-CN]
name = "星光"
description = "跨平台桌面应用"
copyright = "版权所有 2026 Example Studio"

[bin.starlight.package.l10n.ja]
name = "スターライト"
description = "クロスプラットフォームデスクトップアプリ"

[bin.starlight.package.formats]
windows = ["msi", "zip"]
macos = ["dmg", "zip"]
linux = ["deb", "rpm", "zip"]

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
categories = ["Game"]

[bin.starlight.package.zip]
# Optional top-level wrapper folder inside the .zip (default: none for macOS GUI .app,
# display name for Windows/Linux GUI, `<name>-<ver>-<os>-<arch>` for CLI)
# root-dir = "Starlight"

[example.demo.package]
gui = false
name = "Starlight Demo"
resources = ["examples/demo/data"]
```

If a binary or example name contains `-`, quote the table key (for example `[bin."my-app".package]`). Declaring `[bin.<name>.package]` or `[example.<name>.package]` for a target that does not exist is a manifest error.

### `gui = true` vs. Windows `#![windows_subsystem]`

`gui` controls **packaging layout and desktop integration**:

- **macOS (`.dmg`, `.zip`)**: Packages the binary into a `<Name>.app` bundle (`Info.plist`, `.icns`, `Contents/Resources/`, Mach-O + bundle `CodeResources` ad-hoc signature). In `.zip`, `<Name>.app/` sits directly at the archive root so users can unzip and double-click to launch.
- **Linux (`.deb`, `.rpm`, `.AppImage`)**: Generates a `.desktop` entry with `Terminal=false` (instead of `Terminal=true`) and installs the application icon. In `.zip`, places the executable (`0o755`) and sibling resources in a portable directory.
- **Windows (`.msi`, `.zip`)**: Creates Start Menu and/or Desktop shortcuts in `.msi` according to `[...package.msi]`, and embeds the `.ico` icon directly into the `.exe` PE resources in both `.msi` and `.zip`.

`fero package` **does not** modify the Windows PE executable subsystem. On Windows, whether an executable opens a console window remains solely controlled by `#![windows_subsystem = "windows"]` in your Fero source file.

---

## Configuration Reference

### Target Table (`[bin.<name>.package]` / `[example.<name>.package]`)

| Key | Type | Default | Description |
|---|---|---|---|
| `gui` | `bool` | `false` | Enables GUI desktop bundle/shortcut integration |
| `name` | `string` | target name | Human-readable application display name |
| `identifier` | `string` | `com.fero.<target>` | Reverse-DNS identifier (macOS `CFBundleIdentifier`, MSI deterministic GUID seed, Linux desktop ID) |
| `icon` | `string \| string[]` | *(none)* | Path (or array of paths for multi-resolution hand-tuned PNGs such as `16×16`, `32×32`, `1024×1024`) resolved relative to package root, then `FERO_PKG_RESOURCES_DIR`; exact pixel sizes are embedded verbatim and missing sizes are downscaled from the nearest larger input for `.icns` / `.ico` / hicolor PNG |
| `default-locale` | `string` | `"en"` | Default / development locale tag (used as macOS `CFBundleDevelopmentRegion`) |
| `l10n` | `table<locale, table>` | `{}` | Localized metadata tables under `[...package.l10n.<locale>]` (`name`, `description`, `copyright`) |
| `resources` | `string[]` | `[]` | Files or directories (relative to package root, and inside it) copied into `FERO_PKG_RESOURCES_DIR` before packaging |
| `script` | `string` | `package.fr` | Path to custom Fero packaging hook script (relative to package root or absolute) |
| `stages` | `string[]` | `["before"]` | Hook stages to run: `"before"`, `"after"`, or both |

### `[...package.formats]`

Output formats must be declared explicitly for the target OS being packaged:

| Key | Type | Required | Allowed Values |
|---|---|---|---|
| `windows` | `string[]` | Required for Windows targets | `"msi"`, `"zip"` |
| `macos` | `string[]` | Required for macOS targets | `"dmg"`, `"zip"` |
| `linux` | `string[]` | Required for Linux targets | `"deb"`, `"rpm"`, `"appimage"`, `"zip"` |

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
| `categories` | `string[]` | `["Utility"]` | `.desktop` `Categories=` entries |
| `custom-apprun` | `string` | *(auto-generated)* | File path or inline script replacing the generated `AppRun` |
| `extra-desktop-entries` | `table<string, string>` | `{}` | Extra key-value lines written into the root `.desktop` file |

The official AppImage Type 2 ELF runtime (`runtime-x86_64` / `runtime-aarch64`) is downloaded automatically on demand and cached under the Fero package cache (`$FERO_PKG/appimage/`). Set `FERO_APPIMAGE_RUNTIME_URL` to override the download base URL (or point to a local mirror/file path).

### `[...package.zip]` (Cross-Platform Portable `.zip`)

| Key | Type | Default | Description |
|---|---|---|---|
| `root-dir` | `string` | *(auto)* | Optional top-level wrapper folder inside the `.zip` archive. Defaults to no extra wrapper for macOS GUI (`<DisplayName>.app/` at archive root), `<DisplayName>` for Windows/Linux GUI, and `<name>-<version>-<os>-<arch>` for CLI targets. Set `""` to emit entries directly at archive root. |

Portable `.zip` archives are named `<name>-<version>-<os>-<arch>.zip` (for example `starlight-1.0.0-windows-x86_64.zip`, `starlight-1.0.0-macos-aarch64.zip`, `starlight-1.0.0-macos-universal.zip`, `starlight-1.0.0-linux-x86_64.zip`) so multi-platform release assets never collide. On macOS, `.app` bundle metadata (`min-system-version`, `adhoc-sign`, `category`, `copyright`, `extra-plist`) is shared with `[...package.dmg]`.

### `[...package.l10n.<locale>]` (Desktop & Bundle Localization)

Declare one sub-table per locale (using standard BCP-47 tags such as `zh-CN`, `zh-TW`, `ja`, `fr`, `de`, `pt-BR`):

| Key | Type | Description |
|---|---|---|
| `name` | `string` | Localized application display name |
| `description` | `string` | Localized short description / Linux `.desktop` `Comment[...]` |
| `copyright` | `string` | Optional localized copyright notice (macOS `NSHumanReadableCopyright`) |

How each installer format applies `[...package.l10n.<locale>]`:

- **macOS (`.dmg` / `.app`)**: Writes `CFBundleDevelopmentRegion` (from `default-locale`), `CFBundleLocalizations`, and `LSHasLocalizedDisplayName = true` in `Contents/Info.plist`, generates `Contents/Resources/<lproj>.lproj/InfoPlist.strings` (mapping `zh-CN` → `zh-Hans`, `zh-TW` → `zh-Hant`, etc.), and seals every `.lproj` file into `Contents/_CodeSignature/CodeResources` so Finder displays the localized app name automatically.
- **Linux (`.deb`, `.rpm`, `.AppImage`)**: Emits FreeDesktop `Name[<posix_locale>]=...` and `Comment[<posix_locale>]=...` entries (e.g. `Name[zh_CN]=星光`, `Comment[zh_CN]=...`) in the `.desktop` file.
- **Windows (`.msi`)**: Uses UTF-8 string tables and automatically applies the localized `name` and `description` when `[...package.msi] language-id` matches a configured locale (for example `language-id = 2052` picks up `zh-CN`).

### Combining with `i18n` in `package.fr` for In-App Translations

`[...package.l10n.<locale>]` handles OS-level installer and launcher metadata. For **in-app runtime translations** (menus, dialogs, game text), pair the official [`i18n`](https://github.com/fero-crates/i18n) crate with `package.fr` to audit translation completeness and pre-compile `.ftl` files into fast binary `.ftlb` resources at packaging time:

```toml
[dependencies]
i18n = "0.3"

[package-dependencies]
i18n = "0.3"
```

```fero
// package.fr
use i18n::prelude::*;

fn main() {
    if std::env::var("FERO_PKG_STAGE").unwrap_or_default() != "before" {
        return;
    }
    let res_dir = std::env::var("FERO_PKG_RESOURCES_DIR").unwrap();
    let out_dir = format!("{}/locales", res_dir);
    std::fs::create_dir_all(out_dir.as_str()).unwrap();

    let mut catalog = Catalog::new(Locale::en_us());
    catalog.load_dir("locales").unwrap();

    let report = catalog.audit(&Locale::en_us());
    if !report.is_clean() {
        eprintln!("incomplete translations: {:?}", report);
        std::process::exit(1);
    }

    for loc in catalog.available_locales() {
        let bytes = catalog.export_binary(&loc).unwrap();
        std::fs::write(format!("{}/{}.ftlb", out_dir, loc), bytes).unwrap();
    }
}
```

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
- The script is compiled **once** per target run and invoked for each active stage in `stages` (default `["before"]`).
- **Output behavior**: Like `build.fr`, `package.fr`'s `stdout` and `stderr` are captured and hidden on success so `fero package` output stays clean. Pass `-v` / `--verbose` to display script output on success; if the script fails, its full `stdout` and `stderr` are always shown.

### Four Isolated Directories

Every `(target-triple, kind-name)` combination receives four isolated directories. Temporary and cache directories live under the global `$FERO_CACHE/package/<hash>/` (managed by `fero cache show` / `fero cache clean` and automatic 5-day trimming, falling back to the OS temp directory when `FERO_CACHE=off`), keeping `target/package/` clean with final artifacts only:

| Environment Variable | Path | Lifecycle |
|---|---|---|
| `FERO_PKG_TEMP_DIR` | `$FERO_CACHE/package/<hash>/tmp` | **Cleared before every run and removed on success**; scratch space for intermediate files |
| `FERO_PKG_CACHE_DIR` | `$FERO_CACHE/package/<hash>/cache` | **Preserved across runs** (managed by `fero cache`); for expensive asset caches (compressed audio, packed textures) |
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
| `FERO_PKG_ARCH` | `"arm64"`, `"x64"`, or `"universal"` |
| `FERO_PKG_PLATFORM` | Full packaging platform (e.g. `"macos-arm64"`, `"macos-universal"`, `"windows-x64"`) |
| `FERO_PKG_TARGET` | Alias for `FERO_PKG_PLATFORM` |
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

Configure output formats explicitly per OS under `[bin.<name>.package.formats]` in `fero.toml` (`windows`, `macos`, `linux`), then invoke `fero package`:

```sh
# Package the default binary for the host platform
fero package -s

# Package for macOS Apple Silicon or Universal2 (arm64 + x64) from any host OS
fero package -s --platform macos-arm64
fero package -s --platform macos-universal

# Package for Linux x64 from macOS or Windows (builds all formats listed under formats.linux)
fero package -s --platform linux-x64

# Package for Windows x64 from macOS or Linux
fero package -s --platform windows-x64

# Package a specific binary or example in a workspace
fero package -p my-app --bin server --platform linux-arm64
fero package --example demo
```

---

## Underlying Pure-Fero Crate Ecosystem

If you want to invoke installer generation programmatically from your own Fero tools or build pipelines, use the [`packager`](https://github.com/fero-crates/packager) crate directly (and its underlying format crates on the [Fero Registry](https://fero-lang.github.io/registry/)):

- `packager` — high-level cross-platform packager (`PackageSpec`, `Packager::build`, format options with chainable builders)
- `ar`, `tar`, `cpio`, `cfb`, `cab`, `squashfs`, `hfsplus`, `udif`, `zip` — archive, container, and filesystem codecs
- `ico`, `icns` — Windows & macOS icon codecs
- `macho-sign` — pure-Fero Mach-O 64-bit ad-hoc & `.app` bundle signer
- `pe-res` — Windows PE/COFF `.rsrc` icon resource embedder
