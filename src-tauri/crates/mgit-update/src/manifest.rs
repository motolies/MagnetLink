//! 안내 파일(`latest.json`) 읽기. 모르는 필드는 무시한다

use std::cmp::Ordering;
use std::collections::BTreeMap;

use semver::Version;
use serde::Deserialize;

use crate::{UpdateError, is_hex};

/// 읽을 수 있는 안내 파일 형식의 번호
const SCHEMA_VERSION: u64 = 1;

/// 안내 파일이 가리키는 새 버전 하나
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Release {
    pub version: Version,
    /// 변경 안내. 없으면 비어 있다
    pub notes: String,
    pub(crate) url: String,
    pub(crate) sha256: String,
    pub(crate) size: u64,
}

/// 형식 번호. 번호가 다르면 나머지 모양을 믿을 수 없어 먼저 읽는다
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Schema {
    schema_version: u64,
}

/// 형식 번호 1 의 내용
#[derive(Deserialize)]
struct Manifest {
    version: Version,
    #[serde(default)]
    notes: String,
    platforms: BTreeMap<String, Asset>,
}

/// 플랫폼 하나의 묶음
#[derive(Deserialize)]
struct Asset {
    url: String,
    sha256: String,
    size: u64,
}

/// 안내 파일에서 `target` 의 항목을 읽는다
pub(crate) fn parse(body: &[u8], target: &str) -> Result<Release, UpdateError> {
    let invalid = |error: serde_json::Error| UpdateError::Manifest(error.to_string());
    let Schema { schema_version } = serde_json::from_slice(body).map_err(invalid)?;
    if schema_version != SCHEMA_VERSION {
        return Err(UpdateError::Manifest(format!(
            "모르는 형식 번호 {schema_version}"
        )));
    }
    let mut manifest: Manifest = serde_json::from_slice(body).map_err(invalid)?;
    let asset = manifest
        .platforms
        .remove(target)
        .ok_or_else(|| UpdateError::Manifest(format!("{target} 항목이 없습니다")))?;
    if !is_hex(&asset.sha256, 64) {
        return Err(UpdateError::Manifest(
            "sha256 이 16진수 64자가 아닙니다".into(),
        ));
    }
    Ok(Release {
        version: manifest.version,
        notes: manifest.notes,
        url: asset.url,
        sha256: asset.sha256,
        size: asset.size,
    })
}

/// 우선순위가 더 높은 버전인지. 빌드 메타데이터만 다른 것은 새 버전이 아니다
pub(crate) fn is_newer(found: &Version, current: &Version) -> bool {
    found.cmp_precedence(current) == Ordering::Greater
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    /// 올바른 안내 파일
    fn valid() -> Value {
        json!({
            "schemaVersion": 1,
            "version": "1.2.3",
            "notes": "- 새 기능",
            "pub_date": "2026-01-01T00:00:00Z",
            "future": { "ignored": true },
            "platforms": {
                "darwin-aarch64": {
                    "url": "https://example.com/a.tar.gz",
                    "sha256": "ab".repeat(32),
                    "size": 10,
                    "future": 1
                }
            }
        })
    }

    /// 대상 플랫폼의 항목을 읽고 모르는 필드는 무시한다
    #[test]
    fn reads_the_target_and_ignores_unknown_fields() {
        let release = parse(valid().to_string().as_bytes(), "darwin-aarch64").unwrap();
        assert_eq!(release.version, Version::new(1, 2, 3));
        assert_eq!(release.notes, "- 새 기능");
        assert_eq!(release.url, "https://example.com/a.tar.gz");
        assert_eq!(release.size, 10);
    }

    /// 형식 번호가 다르거나 필수 값이 없거나 틀리면 오류다
    #[test]
    fn rejects_other_schemas_and_missing_or_malformed_values() {
        let asset = "/platforms/darwin-aarch64";
        for (parent, key, value) in [
            ("", "schemaVersion", json!(2)),
            ("", "schemaVersion", Value::Null),
            ("", "version", Value::Null),
            ("", "version", json!("1.2")),
            ("", "platforms", json!({})),
            (asset, "url", Value::Null),
            (asset, "sha256", Value::Null),
            (asset, "sha256", json!("xyz")),
            (asset, "size", Value::Null),
            (asset, "size", json!(-1)),
        ] {
            let mut doc = valid();
            let object = doc.pointer_mut(parent).unwrap().as_object_mut().unwrap();
            if value.is_null() {
                object.remove(key);
            } else {
                object.insert(key.into(), value);
            }
            let result = parse(doc.to_string().as_bytes(), "darwin-aarch64");
            assert!(
                matches!(result, Err(UpdateError::Manifest(_))),
                "{parent}/{key}"
            );
        }
        for (body, target) in [
            ("not json".to_string(), "darwin-aarch64"),
            (valid().to_string(), "darwin-x86_64"),
        ] {
            let result = parse(body.as_bytes(), target);
            assert!(matches!(result, Err(UpdateError::Manifest(_))));
        }
    }

    /// 문자열이 아니라 버전으로 비교하고, 같거나 낮거나 빌드 메타데이터만 다르면 새것이 아니다
    #[test]
    fn newer_compares_version_precedence() {
        let current = Version::new(0, 9, 0);
        for (found, want) in [
            ("0.10.0", true),
            ("0.9.1", true),
            ("0.9.0", false),
            ("0.9.0+1", false),
            ("0.9.0-rc.1", false),
            ("0.8.9", false),
        ] {
            assert_eq!(is_newer(&found.parse().unwrap(), &current), want, "{found}");
        }
    }
}
