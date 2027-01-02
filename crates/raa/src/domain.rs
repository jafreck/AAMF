use schemars::JsonSchema;
use serde::{Deserialize, Deserializer, Serialize, de::Error};
use std::{fmt, str::FromStr};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub enum Stop {
    Init,
    Plan,
    Skeleton,
    Unit(String),
    #[default]
    Final,
}

impl FromStr for Stop {
    type Err = &'static str;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "init" => Ok(Self::Init),
            "plan" => Ok(Self::Plan),
            "skeleton" => Ok(Self::Skeleton),
            "final" => Ok(Self::Final),
            _ => s
                .strip_prefix("unit:")
                .filter(|id| valid_id(id))
                .map(|id| Self::Unit(id.into()))
                .ok_or("invalid stop boundary"),
        }
    }
}

impl TryFrom<String> for Stop {
    type Error = &'static str;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        value.parse()
    }
}

impl fmt::Display for Stop {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Init => f.write_str("init"),
            Self::Plan => f.write_str("plan"),
            Self::Skeleton => f.write_str("skeleton"),
            Self::Final => f.write_str("final"),
            Self::Unit(id) => write!(f, "unit:{id}"),
        }
    }
}

impl From<Stop> for String {
    fn from(value: Stop) -> Self {
        value.to_string()
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Plan {
    #[serde(deserialize_with = "nonempty")]
    #[schemars(length(min = 1))]
    pub architecture: String,
    #[serde(deserialize_with = "nonempty_list")]
    #[schemars(length(min = 1))]
    pub units: Vec<Unit>,
    #[serde(default)]
    pub skipped_sources: Vec<SkippedSource>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanPatch {
    #[serde(
        default,
        deserialize_with = "architecture",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "String", length(min = 1))]
    pub architecture: Option<String>,
    #[serde(default)]
    pub units: Vec<Unit>,
    #[serde(default, deserialize_with = "ids")]
    pub remove_units: Vec<String>,
    #[serde(default)]
    pub skipped_sources: Vec<SkippedSource>,
    #[serde(default, deserialize_with = "globs")]
    pub remove_skipped_sources: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Unit {
    #[serde(deserialize_with = "id")]
    #[schemars(regex(pattern = "^[a-zA-Z0-9][a-zA-Z0-9_.-]*$"))]
    pub id: String,
    #[serde(deserialize_with = "scope")]
    pub root: String,
    #[serde(deserialize_with = "nonempty")]
    #[schemars(length(min = 1))]
    pub contract: String,
    #[serde(default, deserialize_with = "ids")]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub tasks: Vec<Task>,
    #[serde(
        default,
        deserialize_with = "ids",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub clusters: Vec<String>,
    #[serde(
        default,
        deserialize_with = "globs",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub sources: Vec<String>,
    #[serde(
        default,
        deserialize_with = "globs",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub exclude_sources: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ranges: Vec<SourceRange>,
    #[serde(default)]
    pub source_lines: u32,
    #[serde(
        default,
        deserialize_with = "package_name",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "String")]
    pub package_name: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Task {
    #[serde(deserialize_with = "id")]
    #[schemars(regex(pattern = "^[a-zA-Z0-9][a-zA-Z0-9_.-]*$"))]
    pub id: String,
    #[serde(deserialize_with = "nonempty")]
    #[schemars(length(min = 1))]
    pub description: String,
    #[serde(deserialize_with = "paths")]
    #[schemars(length(min = 1))]
    pub sources: Vec<String>,
    #[serde(deserialize_with = "paths")]
    #[schemars(length(min = 1))]
    pub paths: Vec<String>,
    #[serde(default, deserialize_with = "ids")]
    pub depends_on: Vec<String>,
    #[serde(
        default,
        deserialize_with = "nonempty_list",
        skip_serializing_if = "Vec::is_empty"
    )]
    #[schemars(length(min = 1))]
    pub ranges: Vec<SourceRange>,
    #[serde(
        default,
        deserialize_with = "estimated_lines",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "u32", range(min = 1))]
    pub estimated_lines: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, PartialEq, Eq, PartialOrd, Ord)]
#[serde(try_from = "RangeInput")]
pub struct SourceRange {
    pub path: String,
    pub start: u32,
    pub end: u32,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct RangeInput {
    path: String,
    #[schemars(range(min = 1))]
    start: u32,
    #[schemars(range(min = 1))]
    end: u32,
}

impl TryFrom<RangeInput> for SourceRange {
    type Error = &'static str;

    fn try_from(range: RangeInput) -> Result<Self, Self::Error> {
        if !valid_path(&range.path) || range.start == 0 || range.start > range.end {
            return Err("expected a relative source path and ascending positive line numbers");
        }
        Ok(Self {
            path: range.path,
            start: range.start,
            end: range.end,
        })
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct SkippedSource {
    #[serde(deserialize_with = "glob")]
    pub path: String,
    #[serde(deserialize_with = "reason")]
    pub reason: String,
}

pub fn valid_id(value: &str) -> bool {
    value
        .as_bytes()
        .first()
        .is_some_and(u8::is_ascii_alphanumeric)
        && value.bytes().all(id_char)
}

fn id_char(c: u8) -> bool {
    c.is_ascii_alphanumeric() || b"_.-".contains(&c)
}

pub fn valid_path(value: &str) -> bool {
    !value.contains(['*', '?']) && valid_glob_path(value)
}

pub fn valid_glob_path(value: &str) -> bool {
    !value.contains(['\0', '\\', ':', '\r', '\n'])
        && value
            .split('/')
            .all(|s| !matches!(s, "" | "." | "..") && !s.eq_ignore_ascii_case(".git"))
}

pub fn is_glob_path(value: &str) -> bool {
    value.contains(['*', '?', '[', '{'])
}

pub fn paths_overlap(a: &str, b: &str) -> bool {
    fn under(path: &str, root: &str) -> bool {
        path.strip_prefix(root).is_some_and(|s| s.starts_with('/'))
    }
    a == "." || b == "." || a == b || under(a, b) || under(b, a)
}

fn id<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    valid_id(&s)
        .then_some(s)
        .ok_or_else(|| D::Error::custom("invalid identifier"))
}

fn ids<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    let list = Vec::<String>::deserialize(d)?;
    list.iter()
        .all(|s| valid_id(s))
        .then_some(list)
        .ok_or_else(|| D::Error::custom("invalid identifier"))
}

fn scope<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    (s == "." || valid_path(&s))
        .then_some(s)
        .ok_or_else(|| D::Error::custom("invalid unit root"))
}

fn paths<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    let list: Vec<String> = nonempty_list(d)?;
    list.iter()
        .all(|s| valid_path(s))
        .then_some(list)
        .ok_or_else(|| D::Error::custom("invalid path"))
}

fn glob<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    valid_glob_path(&s)
        .then_some(s)
        .ok_or_else(|| D::Error::custom("invalid glob"))
}

fn globs<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    let list = Vec::<String>::deserialize(d)?;
    list.iter()
        .all(|s| valid_glob_path(s))
        .then_some(list)
        .ok_or_else(|| D::Error::custom("invalid glob"))
}

fn nonempty<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    (!s.is_empty())
        .then_some(s)
        .ok_or_else(|| D::Error::custom("empty text"))
}

fn nonempty_list<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Vec<T>, D::Error> {
    let list = Vec::<T>::deserialize(d)?;
    (!list.is_empty())
        .then_some(list)
        .ok_or_else(|| D::Error::custom("empty list"))
}

fn reason<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?.trim().to_owned();
    (!s.is_empty())
        .then_some(s)
        .ok_or_else(|| D::Error::custom("missing reason"))
}

fn architecture<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    nonempty(d).map(Some)
}

fn estimated_lines<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u32>, D::Error> {
    std::num::NonZeroU32::deserialize(d).map(|n| Some(n.get()))
}

pub fn valid_package_name(name: &str) -> bool {
    if name.contains("..") {
        return false;
    }
    let body = match name.strip_prefix('@') {
        Some(scoped) => match scoped.split_once('/') {
            Some((scope, body)) if !scope.is_empty() && scope.bytes().all(id_char) => body,
            _ => return false,
        },
        None => name,
    };
    body.as_bytes()
        .first()
        .is_some_and(u8::is_ascii_alphanumeric)
        && body.bytes().all(|c| id_char(c) || b"/:".contains(&c))
}

fn package_name<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    let s = String::deserialize(d)?;
    valid_package_name(&s)
        .then_some(Some(s))
        .ok_or_else(|| D::Error::custom("invalid package name"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json, to_value};

    #[test]
    fn strict_plans_check_ranges_scopes_and_ownership_inputs() {
        let mut wire = json!({
            "architecture":"native",
            "units":[{"id":"one","root":".","contract":"port","sources":["src/**/*.c"],
                "tasks":[{"id":"task-1","description":"start","sources":["src/a.c"],"paths":["src/a.rs"],
                    "ranges":[{"path":"src/a.c","start":1,"end":1}]}]}],
            "skippedSources":[{"path":"docs/*","reason":" no code "}]
        });
        let plan: Plan = from_value(wire.clone()).unwrap();
        assert_eq!(plan.skipped_sources[0].reason, "no code");
        assert_eq!(from_value::<Plan>(to_value(&plan).unwrap()).unwrap(), plan);
        let task = &mut wire["units"][0]["tasks"][0];
        for (field, value) in [
            ("paths", json!(["src/*.rs"])),
            ("sources", json!(["src/.Git/config"])),
            ("ranges", json!([])),
            ("ranges", json!([{"path":"src/a.c","start":2,"end":1}])),
            ("ranges", json!([{"path":"src/a.c","start":0,"end":1}])),
            ("estimatedLines", json!(0)),
            ("dependsOn", json!(["../task"])),
            ("extra", json!(true)),
        ] {
            let mut bad = task.clone();
            bad[field] = value;
            assert!(from_value::<Task>(bad).is_err(), "{field}");
        }
        assert!(from_value::<PlanPatch>(json!({"removeUnits":[".bad"]})).is_err());
        assert!(from_value::<PlanPatch>(json!({"removeSkippedSources":["../file"]})).is_err());
    }

    #[test]
    fn selectors_and_path_boundaries_preserve_segment_semantics() {
        for raw in ["init", "plan", "skeleton", "unit:A.b-_1", "final"] {
            assert_eq!(raw.parse::<Stop>().unwrap().to_string(), raw);
        }
        for raw in ["unit:", "unit:-x", "unit:x/child", "task:x", "final "] {
            assert!(raw.parse::<Stop>().is_err());
        }
        assert!(paths_overlap("a/file", "a"));
        assert!(paths_overlap(".", "a"));
        assert!(!paths_overlap("src/a", "src/abc"));
        for path in [
            "/root", "a//b", "./src", "a/.Git/x", "a\\b", "a:b", "a/..", "a?",
        ] {
            assert!(!valid_path(path));
        }
    }
}
