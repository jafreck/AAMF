mod indexing;
mod manifests;

use super::Adapter;
use crate::config::{Commands, FormatCommand, ScopedCommand};
use anyhow::{Result, ensure};
use std::collections::BTreeMap;
use std::{env as host, fs, path::PathBuf};

fn rustup_root() -> Result<Option<PathBuf>> {
    let home = host::var_os("RUSTUP_HOME").map(PathBuf::from).or_else(|| {
        host::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
            .map(|base| PathBuf::from(base).join(".rustup"))
    });
    let Some(home) = home else { return Ok(None) };
    let installed = home.join("toolchains");
    if !installed.try_exists()? {
        return Ok(None);
    }
    let installed = installed.canonicalize()?;
    let cargo = format!("cargo{}", host::consts::EXE_SUFFIX);
    if let Some(binary) = host::var_os("CARGO").map(PathBuf::from)
        && let Some(root) = binary.parent().and_then(|bin| bin.parent())
        && root.parent() == Some(&installed)
        && root.join("bin").join(&cargo).is_file()
    {
        return Ok(Some(root.to_owned()));
    }
    let channel = if let Some(channel) = host::var_os("RUSTUP_TOOLCHAIN") {
        Some(
            channel
                .into_string()
                .map_err(|_| anyhow::anyhow!("invalid RUSTUP_TOOLCHAIN"))?,
        )
    } else {
        let settings = home.join("settings.toml");
        if !settings.try_exists()? {
            return Ok(None);
        }
        let settings: toml::Value = toml::from_str(&fs::read_to_string(settings)?)?;
        settings
            .get("default_toolchain")
            .and_then(toml::Value::as_str)
            .map(str::to_owned)
    };
    let Some(channel) = channel else {
        return Ok(None);
    };
    let mut selected = None;
    for dir in fs::read_dir(&installed)? {
        let dir = dir?;
        let name = dir.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if (name == channel || name.starts_with(&format!("{channel}-{}", host::consts::ARCH)))
            && dir.file_type()?.is_dir()
            && dir.path().join("bin").join(&cargo).is_file()
        {
            ensure!(
                selected.is_none(),
                "Multiple Rust toolchains match {channel}; set RAA_TOOLCHAINS"
            );
            selected = Some(dir.path());
        }
    }
    Ok(selected)
}

impl Adapter {
    pub fn default_toolchain(&self) -> Result<Option<PathBuf>> {
        if self.rustup { rustup_root() } else { Ok(None) }
    }
    pub fn host_toolchain(&self) -> Result<Option<std::path::PathBuf>> {
        if !self.java_home {
            return Ok(None);
        }
        if let Some(home) = std::env::var_os("JAVA_HOME") {
            return Ok(Some(std::path::PathBuf::from(home).canonicalize()?));
        }
        if cfg!(target_os = "macos") {
            anyhow::bail!("Set JAVA_HOME to a dedicated JDK root for Cadre verification on macOS");
        }
        Ok(None)
    }
}

pub use indexing::prepare_index;
pub use manifests::Parser;

pub fn ignored_source_dir(name: &str) -> bool {
    matches!(
        name,
        "node_modules"
            | "__pycache__"
            | ".venv"
            | "venv"
            | ".mypy_cache"
            | ".pytest_cache"
            | ".next"
            | ".nuxt"
            | ".turbo"
            | "coverage"
    )
}

fn words(text: &str) -> Vec<String> {
    text.split_whitespace().map(str::to_owned).collect()
}

fn env(items: &[(&str, &str)]) -> BTreeMap<String, String> {
    items
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

fn cmd(workspace: &str, unit: &str) -> Option<ScopedCommand> {
    (!workspace.is_empty()).then(|| ScopedCommand::Command {
        workspace: workspace.into(),
        unit: (!unit.is_empty()).then(|| unit.into()),
    })
}

fn format(fix: &str, check: &str) -> Option<FormatCommand> {
    Some(FormatCommand::Command {
        fix: Some(fix.into()),
        check: (!check.is_empty()).then(|| check.into()),
    })
}

pub(super) fn empty(id: &str) -> Adapter {
    Adapter {
        id: id.into(),
        extensions: Vec::new(),
        aliases: Vec::new(),
        patterns: Vec::new(),
        ignores: Vec::new(),
        commands: Commands {
            build: None,
            test: None,
            lint: None,
            format: None,
        },
        scip: None,
        compdb: None,
        metadata: Vec::new(),
        metadata_match: None,
        cache: env(&[("XDG_CACHE_HOME", "cache")]),
        shared_cache: BTreeMap::new(),
        offline: BTreeMap::new(),
        local_bins: Vec::new(),
        lockfiles: Vec::new(),
        manifests: None,
        reconcile: None,
        java_home: false,
        rustup: false,
    }
}

fn pack(
    id: &str,
    extensions: &str,
    aliases: &str,
    ignores: &str,
    build: &str,
    test: &str,
    locks: &str,
) -> Adapter {
    let mut pack = empty(id);
    pack.extensions = extensions
        .split_whitespace()
        .map(|word| format!(".{word}"))
        .collect();
    pack.aliases = words(aliases);
    pack.patterns = words(ignores);
    pack.commands.build = cmd(build, "");
    pack.commands.test = cmd(test, "");
    pack.lockfiles = words(locks);
    pack
}

fn native(id: &str, extensions: &str, aliases: &str, scip: bool) -> Adapter {
    let mut p = pack(
        id,
        extensions,
        aliases,
        "build/",
        "cmake -S . -B build && cmake --build build",
        "ctest --test-dir build --output-on-failure",
        "",
    );
    p.cache.extend(env(&[("CCACHE_DIR", "ccache")]));
    if scip {
        p.scip = Some("scip-clang");
        p.compdb = Some("compile_commands.json");
    }
    p
}

fn jvm(id: &str, extensions: &str, aliases: &str) -> Adapter {
    let mut p = pack(
        id,
        extensions,
        aliases,
        "target/ build/ .gradle/",
        "mvn -B -DskipTests compile",
        "mvn -B test",
        "",
    );
    p.scip = Some("scip-java");
    p.metadata = words("pom.xml build.gradle build.gradle.kts settings.gradle settings.gradle.kts");
    p.manifests = Some(Parser::Maven);
    p.java_home = true;
    p.shared_cache = env(&[("MAVEN_USER_HOME", "maven")]);
    p.cache.extend(p.shared_cache.clone());
    p
}

fn node(id: &str, extensions: &str, aliases: &str, build: &str, test: &str) -> Adapter {
    let mut p = pack(
        id,
        extensions,
        aliases,
        "node_modules/ coverage/ dist/",
        build,
        test,
        "package-lock.json npm-shrinkwrap.json pnpm-lock.yaml yarn.lock",
    );
    p.scip = Some("scip-typescript");
    p.metadata =
        words("package.json package-lock.json yarn.lock pnpm-lock.yaml pnpm-workspace.yaml");
    p.metadata_match = Some(|name| {
        ["tsconfig", "jsconfig"].iter().any(|prefix| {
            name.strip_prefix(prefix).is_some_and(|suffix| {
                suffix == ".json"
                    || (suffix.starts_with('.') && suffix.ends_with(".json") && suffix.len() > 6)
            })
        })
    });
    p.manifests = Some(Parser::Node);
    p.shared_cache = env(&[("npm_config_cache", "npm")]);
    p.cache.extend(p.shared_cache.clone());
    p.offline = env(&[("npm_config_offline", "true")]);
    p.local_bins = words("node_modules/.bin");
    p
}

fn cargo_update(file: &str) -> Result<Option<String>> {
    let (dir, name) = file.rsplit_once('/').unwrap_or(("", file));
    if name != "Cargo.lock" {
        return Ok(None);
    }
    let manifest = if dir.is_empty() {
        "Cargo.toml".to_owned()
    } else {
        format!("{dir}/Cargo.toml")
    };
    ensure!(
        crate::domain::valid_path(&manifest)
            && manifest
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_./-".contains(&c)),
        "Unsafe Cargo manifest path: {manifest}"
    );
    let flag = if dir.is_empty() {
        String::new()
    } else {
        format!(" --manifest-path \"{manifest}\"")
    };
    if cfg!(windows) {
        let file = file.replace('/', "\\");
        return Ok(Some(format!(
            r#"if exist "{manifest}" (findstr /b /l /c:"<<<<<<<" /c:"=======" /c:">>>>>>>" "{file}" >nul && del "{file}" & cargo update --workspace{flag} --offline || exit /b 1)"#
        )));
    }
    Ok(Some(format!(
        r#"if [ -f "./{manifest}" ]; then
if grep -Eq '^(<<<<<<<|=======|>>>>>>>)([[:space:]]|$)' "./{file}"; then rm "./{file}" || exit 1; fi
cargo update --workspace{flag} --offline || exit 1
fi"#
    )))
}

fn rust() -> Adapter {
    let mut p = pack("rust", "rs", "rs", "target/", "", "", "Cargo.lock");
    p.rustup = true;
    p.commands.build = cmd("cargo build --workspace", "cargo build -p {unit}");
    p.commands.test = cmd("cargo test --workspace", "cargo test -p {unit}");
    p.commands.lint = cmd(
        "cargo clippy --workspace --all-targets -- -D warnings",
        "cargo clippy -p {unit} --all-targets -- -D warnings",
    );
    p.commands.format = format("cargo fmt --all", "cargo fmt --all --check");
    p.scip = Some("rust-analyzer");
    p.metadata = words("Cargo.toml Cargo.lock");
    p.manifests = Some(Parser::Cargo);
    p.reconcile = Some(cargo_update);
    p.cache.extend(env(&[("CARGO_TARGET_DIR", "target")]));
    p.shared_cache = env(&[("CARGO_HOME", "cargo")]);
    p.offline = env(&[("CARGO_NET_OFFLINE", "true")]);
    p
}

fn python() -> Adapter {
    let mut p = pack(
        "python",
        "py pyi pyw",
        "py python3",
        "__pycache__/ .pytest_cache/ *.pyc .mypy_cache/ .ruff_cache/",
        "",
        "",
        "poetry.lock uv.lock Pipfile.lock",
    );
    let bin = if cfg!(windows) { "python" } else { "python3" };
    p.commands.build = cmd(
        &format!("{bin} -m compileall -q ."),
        &format!("{bin} -m compileall -q \"{{unitPath}}\""),
    );
    p.commands.test = cmd(
        &format!("{bin} -m pytest"),
        &format!("{bin} -m pytest \"{{unitPath}}\""),
    );
    p.scip = Some("scip-python");
    p.metadata = words("pyproject.toml setup.cfg setup.py pyrightconfig.json");
    p.manifests = Some(Parser::Python);
    p.shared_cache = env(&[("PIP_CACHE_DIR", "pip")]);
    p.cache.extend(p.shared_cache.clone());
    p.offline = env(&[("PIP_NO_INDEX", "1")]);
    p
}

fn go() -> Adapter {
    let mut p = pack("go", "go", "golang", "", "", "", "go.sum go.work.sum");
    p.commands.build = cmd("go build ./...", "go build \"./{unitPath}/...\"");
    p.commands.test = cmd("go test ./...", "go test \"./{unitPath}/...\"");
    p.commands.lint = cmd("go vet ./...", "go vet \"./{unitPath}/...\"");
    p.commands.format = format("gofmt -w .", "");
    p.scip = Some("scip-go");
    p.metadata = words("go.mod go.work go.sum");
    p.manifests = Some(Parser::Go);
    p.shared_cache = env(&[("GOMODCACHE", "go-mod")]);
    p.cache
        .extend(env(&[("GOCACHE", "go-build"), ("GOMODCACHE", "go-mod")]));
    p.offline = env(&[("GOPROXY", "off")]);
    p
}

pub(super) fn builtins() -> Vec<Adapter> {
    let mut zig = pack(
        "zig",
        "zig",
        "",
        "zig-out/ .zig-cache/",
        "zig build",
        "zig build test",
        "",
    );
    zig.commands.format = format("zig fmt .", "zig fmt --check .");
    zig.cache.extend(env(&[("ZIG_GLOBAL_CACHE_DIR", "zig")]));
    let mut csharp = pack(
        "csharp",
        "cs csx",
        "c# cs dotnet .net",
        "obj/ bin/ TestResults/",
        "dotnet build",
        "dotnet test",
        "packages.lock.json",
    );
    csharp.scip = Some("scip-dotnet");
    csharp.metadata = words("global.json");
    csharp.metadata_match = Some(|name| {
        [".sln", ".csproj", ".props", ".targets"]
            .iter()
            .any(|suffix| name.ends_with(suffix))
    });
    csharp.manifests = Some(Parser::Dotnet);
    csharp.shared_cache = env(&[("NUGET_PACKAGES", "nuget")]);
    csharp.cache.extend(env(&[
        ("NUGET_PACKAGES", "nuget"),
        ("DOTNET_CLI_HOME", "dotnet"),
    ]));
    let mut elixir = pack(
        "elixir",
        "ex exs",
        "ex",
        "_build/ deps/",
        "mix compile",
        "mix test",
        "mix.lock",
    );
    elixir.commands.format = format("mix format", "mix format --check-formatted");
    elixir
        .cache
        .extend(env(&[("MIX_HOME", "mix"), ("HEX_HOME", "hex")]));
    elixir.shared_cache = env(&[("HEX_HOME", "hex")]);
    let mut dart = pack(
        "dart",
        "dart",
        "",
        ".dart_tool/",
        "dart analyze",
        "dart test",
        "pubspec.lock",
    );
    dart.commands.format = format(
        "dart format .",
        "dart format --output=none --set-exit-if-changed .",
    );
    dart.scip = Some("scip-dart");
    dart.metadata = words("pubspec.yaml");
    dart.shared_cache = env(&[("PUB_CACHE", "pub")]);
    dart.cache.extend(dart.shared_cache.clone());
    let mut ruby = pack("ruby", "rb rake", "rb", "", "", "rspec", "Gemfile.lock");
    ruby.scip = Some("scip-ruby");
    ruby.metadata = words("Gemfile Gemfile.lock");
    let mut php = pack(
        "php",
        "php phtml",
        "",
        "vendor/",
        "",
        "phpunit",
        "composer.lock",
    );
    php.scip = Some("scip-php");
    php.metadata = words("composer.json");
    php.manifests = Some(Parser::Composer);
    php.shared_cache = env(&[("COMPOSER_CACHE_DIR", "composer")]);
    php.cache.extend(php.shared_cache.clone());
    vec![
        native("c", "c h", "", true),
        native(
            "cpp",
            "cpp cc cxx c++ h hpp hh hxx ipp inl",
            "c++ cxx",
            true,
        ),
        native("objective-c", "m mm h", "objc objectivec", false),
        rust(),
        zig,
        csharp,
        jvm("java", "java", "jvm"),
        jvm("kotlin", "kt kts", "kt"),
        jvm("scala", "scala sc", ""),
        elixir,
        pack(
            "haskell",
            "hs lhs",
            "hs",
            "dist-newstyle/",
            "cabal build all",
            "cabal test all",
            "cabal.project.freeze",
        ),
        dart,
        go(),
        node(
            "typescript",
            "ts tsx mts cts",
            "ts tsx",
            "npm run build",
            "npm test",
        ),
        node(
            "javascript",
            "js jsx mjs cjs",
            "js jsx node nodejs",
            "",
            "node --test",
        ),
        python(),
        pack(
            "swift",
            "swift",
            "",
            ".build/ .swiftpm/",
            "swift build",
            "swift test",
            "Package.resolved",
        ),
        ruby,
        php,
        pack("lua", "lua", "", "", "", "busted", ""),
        pack(
            "r",
            "R r",
            "rscript",
            ".Rproj.user/",
            r#"Rscript -e "invisible(lapply(list.files('R', full.names=TRUE), parse))""#,
            r#"Rscript -e "testthat::test_dir('tests/testthat')""#,
            "renv.lock",
        ),
    ]
}
