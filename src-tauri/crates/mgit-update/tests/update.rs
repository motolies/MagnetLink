//! 확인 → 받기 → 풀기 → 검증 → 준비 → 적용 전체 흐름. `codesign`·`plutil` 만 가짜이고 서버·`tar`·파일은 실제다
#![cfg(unix)]
#![allow(clippy::unwrap_used)]

use std::ffi::OsStr;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use httpmock::MockServer;
use mgit_update::{
    CommandOutput, CommandRunner, Options, Signer, Staged, SystemRunner, UpdateError, Updater,
    remove_leftovers,
};
use semver::Version;
use serde_json::json;
use sha2::{Digest, Sha256};

const CERTIFICATE: &[u8] = b"test certificate";
const IDENTIFIER: &str = "com.example.sample";
const TARGET: &str = "darwin-aarch64";

/// 가짜 `codesign`·`plutil` 의 답
#[derive(Clone)]
struct Fake {
    /// `codesign --verify` 의 종료 코드
    verify: i32,
    certificate: &'static [u8],
    /// 새 번들의 버전
    version: &'static str,
    /// 설치된 번들의 버전
    installed: &'static str,
    /// 검증을 마친 순간(설치된 번들의 버전을 읽을 때) 새 번들을 없애 둘째 이름 바꾸기를 실패시킨다
    lose_new_bundle: bool,
}

impl Default for Fake {
    fn default() -> Self {
        Self {
            verify: 0,
            certificate: CERTIFICATE,
            version: "1.1.0",
            installed: "1.0.0",
            lose_new_bundle: false,
        }
    }
}

impl CommandRunner for Fake {
    fn run(&self, program: &str, args: &[&OsStr]) -> io::Result<CommandOutput> {
        let arg = |index: usize| args[index].to_str().unwrap();
        let answer = |code, stdout: &str| CommandOutput {
            code: Some(code),
            stdout: stdout.into(),
            stderr: String::new(),
        };
        Ok(match (program, arg(0)) {
            ("/usr/bin/tar" | "/usr/bin/touch", _) => return SystemRunner.run(program, args),
            ("/usr/bin/codesign", "--verify") => {
                assert_eq!(args[1..3], ["--deep", "--strict"]);
                let requirement = format!(
                    "-R=identifier \"{IDENTIFIER}\" and certificate leaf = H\"{}\"",
                    "A".repeat(40)
                );
                assert_eq!(arg(3), requirement);
                answer(self.verify, "")
            }
            ("/usr/bin/codesign", "--display") => {
                let prefix = arg(1).strip_prefix("--extract-certificates=").unwrap();
                fs::write(format!("{prefix}0"), self.certificate)?;
                answer(0, "")
            }
            ("/usr/bin/plutil", "-extract") => match arg(1) {
                "CFBundleIdentifier" => answer(0, IDENTIFIER),
                "CFBundleShortVersionString" => {
                    let app = Path::new(args[5]).ancestors().nth(2).unwrap();
                    if app.parent().unwrap().ends_with("new") {
                        return Ok(answer(0, &format!("{}\n", self.version)));
                    }
                    if self.lose_new_bundle {
                        let work = leftovers(app.parent().unwrap()).remove(0);
                        fs::remove_dir_all(work.join("new/Sample.app"))?;
                    }
                    answer(0, self.installed)
                }
                key => panic!("모르는 키 {key}"),
            },
            _ => panic!("모르는 명령 {program} {args:?}"),
        })
    }
}

/// 설치된 앱 옆의 준비 폴더
fn leftovers(dir: &Path) -> Vec<PathBuf> {
    fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap())
        .filter(|entry| {
            let name = entry.file_name();
            name.to_str()
                .unwrap()
                .starts_with(".app-update-Sample.app-")
        })
        .map(|entry| entry.path())
        .collect()
}

/// 설치된 앱과 업데이트 서버
struct Case {
    root: tempfile::TempDir,
    server: MockServer,
    archive: Vec<u8>,
}

/// 파일 하나짜리 앱을 만든다
fn write_app(app: &Path, text: &str) {
    fs::create_dir_all(app.join("Contents")).unwrap();
    fs::write(app.join("Contents/data"), text).unwrap();
}

/// `fill` 이 채운 폴더를 묶는다
fn pack(fill: impl FnOnce(&Path)) -> Vec<u8> {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("source");
    fs::create_dir(&source).unwrap();
    fill(&source);
    let archive = dir.path().join("a.tar.gz");
    let names: Vec<_> = fs::read_dir(&source)
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    let status = std::process::Command::new("/usr/bin/tar")
        .arg("-czf")
        .arg(&archive)
        .arg("-C")
        .arg(&source)
        .args(names)
        .env("COPYFILE_DISABLE", "1")
        .status()
        .unwrap();
    assert!(status.success());
    fs::read(archive).unwrap()
}

impl Case {
    /// 새 앱 하나가 든 올바른 묶음
    fn new() -> Self {
        Self::with_archive(pack(|dir| write_app(&dir.join("Sample.app"), "new")))
    }

    /// 주어진 묶음을 내놓는 서버와 설치된 앱
    fn with_archive(archive: Vec<u8>) -> Self {
        let root = tempfile::tempdir().unwrap();
        write_app(&root.path().join("Sample.app"), "old");
        Self {
            root,
            server: MockServer::start(),
            archive,
        }
    }

    /// 설치된 번들
    fn bundle(&self) -> PathBuf {
        self.root.path().join("Sample.app")
    }

    /// 묶음에 맞는 안내 파일
    fn manifest(&self) -> serde_json::Value {
        json!({
            "schemaVersion": 1,
            "version": "1.1.0",
            "notes": "- 변경",
            "platforms": { TARGET: {
                "url": self.server.url("/a.tar.gz"),
                "sha256": format!("{:x}", Sha256::digest(&self.archive)),
                "size": self.archive.len(),
            } }
        })
    }

    /// 로컬 서버를 보는 기본 설정
    fn options(&self) -> Options {
        Options {
            manifest_url: self.server.url("/latest.json"),
            target: TARGET.into(),
            current_version: Version::new(1, 0, 0),
            bundle: self.bundle(),
            signer: Signer::new(
                &"a".repeat(40),
                &format!("{:x}", Sha256::digest(CERTIFICATE)),
            )
            .unwrap(),
            user_agent: "test".into(),
            allow_http: true,
            check_timeout: Duration::from_secs(10),
            download_timeout: Duration::from_secs(10),
            max_archive_bytes: 1024 * 1024,
        }
    }

    /// 확인해서 새 버전이면 준비한다
    async fn stage(
        &self,
        manifest: serde_json::Value,
        options: Options,
        fake: Fake,
    ) -> Result<Option<Staged>, UpdateError> {
        self.server.mock(|when, then| {
            when.path("/latest.json");
            then.status(200).body(manifest.to_string());
        });
        self.server.mock(|when, then| {
            when.path("/a.tar.gz");
            then.status(200).body(&self.archive);
        });
        let updater = Updater::with_runner(options, Arc::new(fake));
        let Some(release) = updater.check().await? else {
            return Ok(None);
        };
        updater.stage(&release).await.map(Some)
    }

    /// 올바른 새 버전을 준비해 둔다
    async fn staged(&self) -> Staged {
        self.stage(self.manifest(), self.options(), Fake::default())
            .await
            .unwrap()
            .unwrap()
    }

    /// 준비해 둔 것을 `fake` 의 답으로 적용한다
    fn apply(&self, staged: Staged, fake: Fake) -> Result<(), UpdateError> {
        Updater::with_runner(self.options(), Arc::new(fake)).apply(staged)
    }

    /// 설치된 앱의 내용
    fn installed(&self) -> String {
        fs::read_to_string(self.bundle().join("Contents/data")).unwrap()
    }

    /// 설치된 앱의 내용이 `text` 이고 옆에 임시 폴더가 남지 않았는지 본다
    fn assert_installed(&self, text: &str) {
        assert_eq!(self.installed(), text);
        assert_eq!(fs::read_dir(self.root.path()).unwrap().count(), 1);
    }
}

/// 준비만으로는 설치된 번들이 그대로이고, 적용하면 바뀌며, 옛 번들은 돌고 있는 앱을 위해 남겼다가 정리 때 지운다
#[tokio::test]
async fn staged_bundle_replaces_the_installed_one_only_when_applied() {
    use std::os::unix::fs::PermissionsExt;
    let case = Case::new();
    let staged = case.staged().await;
    assert_eq!(staged.version(), &Version::new(1, 1, 0));
    assert_eq!(case.installed(), "old");
    let folders = leftovers(case.root.path());
    let [work] = folders.as_slice() else {
        panic!("준비 폴더가 하나가 아니다: {folders:?}");
    };
    assert_eq!(work.metadata().unwrap().permissions().mode() & 0o777, 0o700);
    let data = |path: &str| fs::read_to_string(work.join(path)).unwrap();
    assert_eq!(data("new/Sample.app/Contents/data"), "new");

    case.apply(staged, Fake::default()).unwrap();
    assert_eq!(case.installed(), "new");
    assert_eq!(data("old.app/Contents/data"), "old");

    remove_leftovers(&case.bundle()).unwrap();
    case.assert_installed("new");
}

/// 적용하지 않고 버리면(더 새 버전으로 바꿀 때) 준비 폴더를 지우고 설치된 번들은 그대로 둔다
#[tokio::test]
async fn dropping_a_staged_bundle_removes_its_folder() {
    let case = Case::new();
    let staged = case.staged().await;
    assert_eq!(leftovers(case.root.path()).len(), 1);
    drop(staged);
    case.assert_installed("old");
}

/// 적용 직전의 재검증에서 하나라도 어긋나면 설치된 번들을 그대로 두고 준비 폴더를 지운다
#[tokio::test]
async fn apply_verifies_again_before_replacing() {
    let base = Fake::default();
    let signature: fn(&UpdateError) -> bool = |error| matches!(error, UpdateError::Signature(_));
    let version: fn(&UpdateError) -> bool = |error| matches!(error, UpdateError::Version { .. });
    let with = |change: fn(&mut Fake)| {
        let mut fake = base.clone();
        change(&mut fake);
        fake
    };
    for (name, fake, expected) in [
        ("깨진 서명", with(|fake| fake.verify = 1), signature),
        ("다른 서명 주체", with(|fake| fake.verify = 3), signature),
        (
            "SHA-256 이 다른 인증서",
            with(|fake| fake.certificate = b"other"),
            signature,
        ),
        (
            "준비한 것과 다른 버전",
            with(|fake| fake.version = "1.2.0"),
            version,
        ),
        // 준비한 뒤 사용자가 같거나 더 새 버전을 직접 설치한 경우
        (
            "이미 같은 버전이 설치됨",
            with(|fake| fake.installed = "1.1.0"),
            version,
        ),
        (
            "더 새 버전이 설치됨",
            with(|fake| fake.installed = "1.10.0"),
            version,
        ),
    ] {
        let case = Case::new();
        let staged = case.staged().await;
        let error = case.apply(staged, fake).unwrap_err();
        assert!(expected(&error), "{name}: {error}");
        case.assert_installed("old");
    }

    let case = Case::new();
    let staged = case.staged().await;
    fs::write(leftovers(case.root.path())[0].join("new/extra"), "x").unwrap();
    let error = case.apply(staged, Fake::default()).unwrap_err();
    assert!(matches!(error, UpdateError::Unpack(_)), "{error}");
    case.assert_installed("old");
}

/// 지금 버전과 같거나 낮으면 받지 않는다
#[tokio::test]
async fn same_or_older_version_is_not_an_update() {
    for current in [Version::new(1, 1, 0), Version::new(1, 10, 0)] {
        let case = Case::new();
        let mut options = case.options();
        options.current_version = current;
        let done = case.stage(case.manifest(), options, Fake::default()).await;
        assert!(done.unwrap().is_none());
        case.assert_installed("old");
    }
}

/// 서명·인증서·버전이 하나라도 다르면 설치된 번들을 그대로 두고 임시 폴더를 지운다
#[tokio::test]
async fn rejected_bundle_leaves_the_installed_one_untouched() {
    let base = Fake::default();
    let signature: fn(&UpdateError) -> bool = |error| matches!(error, UpdateError::Signature(_));
    let version: fn(&UpdateError) -> bool = |error| matches!(error, UpdateError::Version { .. });
    for (name, fake, expected) in [
        (
            "깨진 서명",
            Fake {
                verify: 1,
                ..base.clone()
            },
            signature,
        ),
        (
            "다른 식별자·서명 주체",
            Fake {
                verify: 3,
                ..base.clone()
            },
            signature,
        ),
        (
            "SHA-256 이 다른 인증서",
            Fake {
                certificate: b"other",
                ..base.clone()
            },
            signature,
        ),
        (
            "안내와 다른 버전",
            Fake {
                version: "1.2.0",
                ..base.clone()
            },
            version,
        ),
        (
            "지금보다 낮은 버전",
            Fake {
                version: "0.9.0",
                ..base.clone()
            },
            version,
        ),
    ] {
        let case = Case::new();
        let error = case
            .stage(case.manifest(), case.options(), fake)
            .await
            .unwrap_err();
        assert!(expected(&error), "{name}: {error}");
        case.assert_installed("old");
    }
}

/// 안내와 번들이 서로 맞아도 지금 버전보다 높지 않으면 준비하지 않는다 (확인을 거치지 않고 불러도 막는다)
#[tokio::test]
async fn stage_itself_refuses_a_version_that_is_not_newer() {
    let case = Case::new();
    case.server.mock(|when, then| {
        when.path("/latest.json");
        then.status(200).body(case.manifest().to_string());
    });
    case.server.mock(|when, then| {
        when.path("/a.tar.gz");
        then.status(200).body(&case.archive);
    });
    let release = Updater::new(case.options()).check().await.unwrap().unwrap();
    let mut options = case.options();
    options.current_version = release.version.clone();
    let error = Updater::with_runner(options, Arc::new(Fake::default()))
        .stage(&release)
        .await
        .unwrap_err();
    assert!(matches!(error, UpdateError::Version { .. }), "{error}");
    case.assert_installed("old");
}

/// 최상위 항목이 여럿이거나 이름이 다르거나 링크이거나 묶음이 아니면 풀기에서 멈춘다
#[tokio::test]
async fn unexpected_archive_layout_is_rejected() {
    for archive in [
        pack(|dir| {
            write_app(&dir.join("Sample.app"), "new");
            fs::write(dir.join("extra"), "x").unwrap();
        }),
        pack(|dir| write_app(&dir.join("Other.app"), "new")),
        pack(|dir| std::os::unix::fs::symlink("/tmp", dir.join("Sample.app")).unwrap()),
        b"not an archive".to_vec(),
    ] {
        let case = Case::with_archive(archive);
        let error = case
            .stage(case.manifest(), case.options(), Fake::default())
            .await
            .unwrap_err();
        assert!(matches!(error, UpdateError::Unpack(_)), "{error}");
        case.assert_installed("old");
    }
}

/// 안내와 크기·해시가 다르거나 상한을 넘으면 풀지 않는다
#[tokio::test]
async fn size_and_hash_must_match_the_manifest() {
    let case = Case::new();
    let size = case.archive.len() as u64;
    for (key, value, limit) in [
        ("sha256", json!("0".repeat(64)), u64::MAX),
        ("size", json!(size + 1), u64::MAX),
        ("size", json!(size - 1), u64::MAX),
        ("size", json!(size), size - 1),
    ] {
        let case = Case::with_archive(case.archive.clone());
        let mut manifest = case.manifest();
        manifest["platforms"][TARGET][key] = value;
        let mut options = case.options();
        options.max_archive_bytes = limit;
        let error = case
            .stage(manifest, options, Fake::default())
            .await
            .unwrap_err();
        let expected = match (key, limit) {
            ("sha256", _) => matches!(error, UpdateError::HashMismatch),
            (_, u64::MAX) => matches!(error, UpdateError::SizeMismatch { .. }),
            _ => matches!(error, UpdateError::TooLarge { .. }),
        };
        assert!(expected, "{key}: {error}");
        case.assert_installed("old");
    }
}

/// 새 번들을 놓지 못하면 옛 번들을 되돌리고 임시 폴더를 지운다
#[tokio::test]
async fn failed_replacement_restores_the_previous_bundle() {
    let case = Case::new();
    let fake = Fake {
        lose_new_bundle: true,
        ..Fake::default()
    };
    let staged = case.staged().await;
    let error = case.apply(staged, fake).unwrap_err();
    assert!(matches!(error, UpdateError::Replace(_)), "{error}");
    case.assert_installed("old");
}

/// http 는 허용했을 때만 받는다. 안내 파일의 주소와 그 안의 묶음 주소를 모두 본다
#[tokio::test]
async fn http_is_refused_unless_allowed() {
    let case = Case::new();
    let mut options = case.options();
    options.allow_http = false;
    let error = case
        .stage(case.manifest(), options.clone(), Fake::default())
        .await
        .unwrap_err();
    assert!(matches!(error, UpdateError::InsecureUrl(_)), "{error}");

    let release = Updater::new(case.options()).check().await.unwrap().unwrap();
    let error = Updater::new(options).stage(&release).await.unwrap_err();
    assert!(matches!(error, UpdateError::InsecureUrl(_)), "{error}");

    let mut options = case.options();
    options.manifest_url = "file:///etc/hosts".into();
    let error = Updater::new(options).check().await.unwrap_err();
    assert!(matches!(error, UpdateError::InsecureUrl(_)), "{error}");
    case.assert_installed("old");
}

/// 서버가 오류로 답하거나 쓸 수 없는 폴더면 종류를 구분해 알린다
#[tokio::test]
async fn server_errors_and_unwritable_folders_are_distinct() {
    let case = Case::new();
    let mut options = case.options();
    options.manifest_url = case.server.url("/missing.json");
    let error = Updater::new(options).check().await.unwrap_err();
    assert!(matches!(error, UpdateError::Status(404)), "{error}");

    let mut options = case.options();
    options.bundle = case.root.path().join("missing/Sample.app");
    let error = case
        .stage(case.manifest(), options, Fake::default())
        .await
        .unwrap_err();
    assert!(matches!(error, UpdateError::NotWritable(_)), "{error}");
}
