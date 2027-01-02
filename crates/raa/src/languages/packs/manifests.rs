use super::super::dependencies::{Dependency, Manifest};
use anyhow::{Context, Result, bail, ensure};
use quick_xml::{Reader, events::Event};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Parser {
    Node,
    Composer,
    Cargo,
    Python,
    Go,
    Maven,
    Dotnet,
}

impl Parser {
    pub fn matches(self, path: &str) -> bool {
        let file = path.rsplit('/').next().unwrap_or_default();
        match self {
            Self::Node => file == "package.json",
            Self::Composer => file == "composer.json",
            Self::Cargo => file == "Cargo.toml",
            Self::Go => file == "go.mod",
            Self::Dotnet => file.ends_with(".csproj"),
            Self::Maven => file == "pom.xml",
            Self::Python => {
                file == "pyproject.toml"
                    || (file.starts_with("requirements") && file.ends_with(".txt"))
            }
        }
    }

    pub fn normalize(self, raw: &str) -> String {
        let name = raw.to_lowercase();
        match self {
            Self::Cargo => name.replace('_', "-"),
            Self::Python => name
                .split(['-', '_', '.'])
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("-"),
            _ => name,
        }
    }

    pub fn parse(self, path: &str, text: &str) -> Result<Manifest> {
        let parsed = match self {
            Self::Node | Self::Composer => package_json(text, self == Self::Composer),
            Self::Cargo => cargo(text),
            Self::Python if path.ends_with("pyproject.toml") => python(text),
            Self::Python => requirements(text),
            Self::Go => go(text),
            Self::Maven | Self::Dotnet => {
                project_xml(text, self == Self::Dotnet).map(|p| p.manifest)
            }
        }
        .with_context(|| format!("Invalid manifest {path}"))?;
        ensure!(
            parsed.name.as_deref() != Some("")
                && parsed
                    .dependencies
                    .iter()
                    .chain(parsed.workspace.iter().flatten())
                    .all(|d| !d.name.is_empty() && d.local.as_deref() != Some("")),
            "Invalid manifest {path}: empty dependency, local path or name"
        );
        Ok(parsed)
    }
}

fn table(value: Option<&Value>) -> Result<impl Iterator<Item = (&String, &Value)>> {
    Ok(value
        .map(|v| v.as_object().context("expected table"))
        .transpose()?
        .into_iter()
        .flatten())
}

fn string(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|s| !s.is_empty())
        .context("expected non-empty string")
}

fn package_json(text: &str, composer: bool) -> Result<Manifest> {
    let data: Value = serde_json::from_str(text)?;
    ensure!(data.is_object(), "expected package object");
    let mut manifest = Manifest {
        name: data.get("name").map(string).transpose()?.map(str::to_owned),
        ..Manifest::default()
    };
    if !composer && let Some(ws) = data.get("workspaces") {
        let packages = if ws.is_object() {
            ws.get("packages")
        } else {
            Some(ws)
        };
        if let Some(packages) = packages {
            manifest.members = serde_json::from_value(packages.clone())?;
            ensure!(
                manifest.members.iter().all(|member| !member.is_empty()),
                "empty workspace pattern"
            );
        }
    }
    let sections: &[&str] = if composer {
        &["require", "require-dev"]
    } else {
        &[
            "dependencies",
            "devDependencies",
            "optionalDependencies",
            "peerDependencies",
        ]
    };
    for key in sections {
        for (name, version) in table(data.get(key))? {
            let version = string(version)?;
            if composer && !name.contains('/') {
                continue;
            }
            let mut dep = Dependency::new(name);
            if !composer && let Some((protocol, value)) = version.split_once(':') {
                match protocol {
                    "link" | "portal" | "file" => dep.local = Some(value.to_owned()),
                    "workspace"
                        if value.starts_with("./") || value.starts_with("../") || value == "." =>
                    {
                        dep.local = Some(value.to_owned())
                    }
                    "npm" | "workspace" => {
                        ensure!(!value.is_empty(), "empty dependency alias");
                        dep.workspace = protocol == "workspace";
                        let scope_len = usize::from(value.starts_with('@'));
                        let split = value[scope_len..].find('@').map(|i| i + scope_len);
                        if !dep.workspace || split.is_some() {
                            dep.name = value[..split.unwrap_or(value.len())].to_owned();
                            dep.alias = Some(name.clone());
                        }
                    }
                    _ => (),
                }
            }
            manifest.dependencies.push(dep);
        }
    }
    Ok(manifest)
}

fn cargo_section(section: &Value) -> Result<Vec<Dependency>> {
    ensure!(section.is_object(), "expected Cargo table");
    let mut deps = Vec::new();
    for key in ["dependencies", "dev-dependencies", "build-dependencies"] {
        for (alias, value) in table(section.get(key))? {
            ensure!(
                value.is_string() || value.is_object(),
                "invalid Cargo dependency: {alias}"
            );
            let name = value
                .get("package")
                .map(string)
                .transpose()?
                .unwrap_or(alias);
            deps.push(Dependency {
                name: name.into(),
                alias: (name != alias).then(|| alias.clone()),
                local: value
                    .get("path")
                    .map(string)
                    .transpose()?
                    .map(str::to_owned),
                workspace: value.get("workspace").and_then(Value::as_bool) == Some(true),
            });
        }
    }
    Ok(deps)
}

fn cargo(text: &str) -> Result<Manifest> {
    let data: Value = toml::from_str(text)?;
    let name = data
        .get("package")
        .map(|pkg| string(&pkg["name"]).map(str::to_owned))
        .transpose()?;
    let workspace = data.get("workspace").map(cargo_section).transpose()?;
    ensure!(
        name.is_some() || workspace.is_some(),
        "missing Cargo package or workspace"
    );
    let mut dependencies = cargo_section(&data)?;
    for (_, target) in table(data.get("target"))? {
        dependencies.extend(cargo_section(target)?);
    }
    Ok(Manifest {
        name,
        workspace,
        dependencies,
        ..Manifest::default()
    })
}

fn requirement(spec: &str) -> Result<Dependency> {
    let name = spec
        .split(|c: char| !c.is_ascii_alphanumeric() && !"-_.".contains(c))
        .next()
        .unwrap_or_default();
    ensure!(!name.is_empty(), "invalid Python requirement");
    Ok(Dependency::new(name))
}

fn requirements(text: &str) -> Result<Manifest> {
    let dependencies = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with(['#', '-']))
        .map(requirement)
        .collect::<Result<_>>()?;
    Ok(Manifest {
        dependencies,
        ..Manifest::default()
    })
}

fn python(text: &str) -> Result<Manifest> {
    let data: Value = toml::from_str(text)?;
    let project = &data["project"];
    let poetry = &data["tool"]["poetry"];
    let mut result = Manifest {
        name: project
            .get("name")
            .or_else(|| poetry.get("name"))
            .map(string)
            .transpose()?
            .map(str::to_owned),
        ..Manifest::default()
    };
    let mut lists = Vec::from_iter(
        [
            project.get("dependencies"),
            data["build-system"].get("requires"),
        ]
        .into_iter()
        .flatten(),
    );
    lists.extend(table(project.get("optional-dependencies"))?.map(|(_, deps)| deps));
    for list in lists {
        for dep in list.as_array().context("expected Python dependency list")? {
            result.dependencies.push(requirement(string(dep)?)?);
        }
    }
    for (_, group) in table(data.get("dependency-groups"))? {
        for dep in group
            .as_array()
            .context("expected Python dependency group")?
        {
            if let Some(dep) = dep.as_str() {
                result.dependencies.push(requirement(dep)?);
            }
        }
    }
    let groups = table(poetry.get("group"))?.map(|(_, g)| g.get("dependencies"));
    for section in [poetry.get("dependencies"), poetry.get("dev-dependencies")]
        .into_iter()
        .chain(groups)
    {
        for (name, spec) in table(section)? {
            if name.eq_ignore_ascii_case("python") {
                continue;
            }
            for value in spec
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or(std::slice::from_ref(spec))
            {
                ensure!(
                    value.is_object() || string(value).is_ok(),
                    "invalid Poetry dependency"
                );
                let mut dep = Dependency::new(name);
                dep.local = value
                    .get("path")
                    .map(string)
                    .transpose()?
                    .map(str::to_owned);
                result.dependencies.push(dep);
            }
        }
    }
    Ok(result)
}

fn go(text: &str) -> Result<Manifest> {
    let mut module = None;
    let mut deps = Vec::new();
    let mut replaces = BTreeMap::new();
    let mut block = None;
    for line in text.lines() {
        let line = line
            .split_once("//")
            .map_or(line, |(prefix, _)| prefix)
            .trim();
        if line.is_empty() {
            continue;
        }
        let (kind, mut body) = if let Some(kind) = block {
            (kind, line)
        } else {
            line.split_once(|c: char| c.is_whitespace() || c == '(')
                .map_or((line, ""), |(kind, _)| (kind, line[kind.len()..].trim()))
        };
        if let Some(rest) = body.strip_prefix('(') {
            block = Some(kind);
            body = rest;
        }
        if let Some(rest) = body.strip_suffix(')') {
            block = None;
            body = rest;
        }
        let words = body
            .split_whitespace()
            .map(|word| word.trim_matches(['`', '"']))
            .collect::<Vec<_>>();
        let Some(&name) = words.first() else { continue };
        match kind {
            "module" => module = Some(name.to_owned()),
            "require" => deps.push(Dependency::new(name)),
            "replace" => {
                let (left, right) = body.split_once("=>").context("invalid Go replacement")?;
                let source = left
                    .split_whitespace()
                    .next()
                    .context("missing module")?
                    .trim_matches(['`', '"']);
                let target = right
                    .split_whitespace()
                    .next()
                    .context("missing replacement")?
                    .trim_matches(['`', '"']);
                if target == "." || target.starts_with("./") || target.starts_with("../") {
                    replaces.insert(source, target.to_owned());
                }
            }
            _ => (),
        }
    }
    ensure!(
        module.is_some() && block.is_none(),
        "invalid or incomplete go.mod"
    );
    for dep in &mut deps {
        dep.local = replaces.get(dep.name.as_str()).cloned();
    }
    Ok(Manifest {
        name: module,
        dependencies: deps,
        ..Manifest::default()
    })
}

#[derive(Default)]
pub(super) struct Profile {
    pub id: String,
    pub modules: Vec<String>,
}

#[derive(Default)]
pub(super) struct Project {
    pub manifest: Manifest,
    pub profiles: Vec<Profile>,
}

pub(super) fn project_xml(text: &str, dotnet: bool) -> Result<Project> {
    let mut reader = Reader::from_str(text);
    reader.config_mut().expand_empty_elements = true;
    let mut result = Project::default();
    let mut stack = Vec::<String>::new();
    let mut content = String::new();
    let mut profile = None;
    let mut root = false;
    loop {
        match reader.read_event()? {
            Event::DocType(_) => bail!("unsupported manifest doctype"),
            Event::Start(tag) => {
                let name = std::str::from_utf8(tag.name().as_ref())?.to_owned();
                if stack.is_empty() {
                    ensure!(
                        !root && name == if dotnet { "Project" } else { "project" },
                        "invalid project root"
                    );
                    root = true;
                }
                if name == "PackageReference" {
                    for attr in tag.attributes() {
                        let attr = attr?;
                        if matches!(attr.key.as_ref(), b"Include" | b"Update") {
                            let dep = attr.decode_and_unescape_value(reader.decoder())?;
                            result
                                .manifest
                                .dependencies
                                .push(Dependency::new(dep.trim()));
                            break;
                        }
                    }
                }
                if name == "profile" {
                    profile = Some(Profile::default());
                }
                stack.push(name);
                content.clear();
            }
            Event::Text(value) => content.push_str(&value.decode()?),
            Event::CData(value) => content.push_str(&value.decode()?),
            Event::GeneralRef(value) => {
                if let Some(ch) = value.resolve_char_ref()? {
                    content.push(ch);
                } else {
                    content.push_str(
                        quick_xml::escape::resolve_predefined_entity(&value.decode()?)
                            .context("unresolved XML entity")?,
                    );
                }
            }
            Event::End(_) => {
                let name = stack.pop().context("unexpected XML close")?;
                let parent = stack.last().map(String::as_str);
                let value = content.trim();
                match (name.as_str(), parent) {
                    ("artifactId", Some("dependency")) if !value.is_empty() => {
                        result.manifest.dependencies.push(Dependency::new(value))
                    }
                    ("artifactId", Some("project")) if !dotnet && !value.is_empty() => {
                        result.manifest.name = Some(value.into())
                    }
                    ("AssemblyName", _) if dotnet && !value.is_empty() => {
                        result.manifest.name = Some(value.into())
                    }
                    ("id", Some("profile")) => {
                        if let Some(p) = &mut profile {
                            p.id = value.into();
                        }
                    }
                    ("module", Some("modules")) => {
                        if let Some(p) = &mut profile {
                            p.modules.push(value.into());
                        }
                    }
                    ("profile", _) => {
                        if let Some(p) = profile.take() {
                            result.profiles.push(p);
                        }
                    }
                    _ => (),
                }
                content.clear();
            }
            Event::Eof => break,
            _ => (),
        }
    }
    ensure!(root && stack.is_empty(), "incomplete project XML");
    Ok(result)
}
