//! 코드 서명으로 검증하는 앱 번들 업데이트. 안내 파일에서 새 버전을 찾아 받고, 받은 번들이 **고정한 인증서로 서명됐는지**
//! 확인해 설치된 번들 옆에 준비해 둔다([`Updater::stage`]). 설치된 번들은 앱이 끝날 때만 바꾼다([`Updater::apply`]).
//! 돌고 있는 앱의 번들을 바꾸거나 지우면 그 앱의 시스템 호출이 실패하기 때문이다. 남은 폴더는 다음 실행이 시작할 때
//! 지운다([`remove_leftovers`]).
//!
//! 안내 파일과 그 안의 해시·크기는 인증하지 않는다(일찍 실패하기 위한 값). 신뢰는 번들의 코드 서명·식별자·버전 검사에서만
//! 나온다. 앱 이름·식별자·주소·인증서는 모두 호출하는 쪽이 넘기며, 화면 문구도 호출하는 쪽이 만든다.

mod bundle;
mod command;
mod download;
mod manifest;

use std::io;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

pub use bundle::{Staged, can_replace, remove_leftovers};
pub use command::{CommandOutput, CommandRunner, SystemRunner};
pub use manifest::Release;
use semver::Version;

/// 업데이트 실패. 글은 기록용이고 화면 문구가 아니다
#[derive(Debug, thiserror::Error)]
pub enum UpdateError {
    /// 연결·시간 초과 등 통신 실패
    #[error("통신 실패: {0}")]
    Network(#[from] reqwest::Error),
    /// 서버가 성공이 아닌 상태로 답했다
    #[error("서버가 {0} 으로 답했습니다")]
    Status(u16),
    /// https 가 아닌 주소 (http 는 호출하는 쪽이 허용했을 때만 받는다)
    #[error("허용하지 않는 주소입니다: {0}")]
    InsecureUrl(String),
    /// 안내 파일의 형식이 틀렸거나 이 플랫폼의 항목이 없다
    #[error("안내 파일을 읽을 수 없습니다: {0}")]
    Manifest(String),
    /// 받을 수 있는 크기를 넘었다
    #[error("크기가 상한 {limit} 바이트를 넘습니다")]
    TooLarge { limit: u64 },
    /// 받은 크기가 안내와 다르다
    #[error("받은 크기가 다릅니다: 안내 {expected}, 실제 {actual}")]
    SizeMismatch { expected: u64, actual: u64 },
    /// 받은 파일의 SHA-256 이 안내와 다르다
    #[error("받은 파일의 SHA-256 이 안내와 다릅니다")]
    HashMismatch,
    /// 묶음을 풀지 못했거나 안의 구성이 다르다
    #[error("묶음을 풀 수 없습니다: {0}")]
    Unpack(String),
    /// 서명이 깨졌거나 서명 주체·식별자가 고정한 것과 다르다
    #[error("코드 서명이 맞지 않습니다: {0}")]
    Signature(String),
    /// 번들의 버전이 안내와 다르거나 지금 버전보다 높지 않다
    #[error("버전이 맞지 않습니다: 안내 {expected}, 번들 {found}, 지금 {current}")]
    Version {
        expected: String,
        found: String,
        current: String,
    },
    /// 설치된 번들의 정보를 읽지 못했다
    #[error("설치된 번들을 읽을 수 없습니다: {0}")]
    Installed(String),
    /// 관리자 권한 없이는 번들을 바꿀 수 없다
    #[error("설치 폴더에 쓸 수 없습니다: {}", .0.display())]
    NotWritable(PathBuf),
    /// 바꾸지 못했고 설치된 번들은 원래 자리에 그대로 있다
    #[error("번들을 바꾸지 못해 원래대로 두었습니다: {0}")]
    Replace(#[source] io::Error),
    /// 바꾸지 못했고 옛 번들을 되돌리지도 못했다. 옛 번들은 `kept` 에 있다
    #[error("번들을 바꾸지 못했고 옛 번들이 {} 에 남았습니다: {source}", kept.display())]
    NotRestored {
        kept: PathBuf,
        #[source]
        source: io::Error,
    },
    /// 임시 파일이나 외부 명령 실행 실패
    #[error("파일 또는 명령 실행 실패: {0}")]
    Io(#[from] io::Error),
}

/// 믿는 서명 인증서의 지문. 번들의 서명 인증서(leaf)가 둘 모두와 맞아야 한다
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Signer {
    sha1: String,
    sha256: String,
}

impl Signer {
    /// 16진수 지문으로 만든다. 길이나 글자가 틀리면 없다
    pub fn new(sha1: &str, sha256: &str) -> Option<Self> {
        (is_hex(sha1, 40) && is_hex(sha256, 64)).then(|| Self {
            sha1: sha1.to_ascii_uppercase(),
            sha256: sha256.to_ascii_uppercase(),
        })
    }
}

/// 길이가 맞는 16진수 문자열인지
fn is_hex(text: &str, len: usize) -> bool {
    text.len() == len && text.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// 업데이트할 앱과 받을 곳
#[derive(Debug, Clone)]
pub struct Options {
    /// 안내 파일(`latest.json`) 주소
    pub manifest_url: String,
    /// 안내 파일의 플랫폼 키 (예: `darwin-aarch64`)
    pub target: String,
    /// 지금 실행 중인 버전
    pub current_version: Version,
    /// 바꿀 `.app` 번들. 받은 번들은 이름과 식별자가 이것과 같아야 한다
    pub bundle: PathBuf,
    pub signer: Signer,
    pub user_agent: String,
    /// http 주소를 받을지. 배포에서는 끄고 로컬 리허설에서만 켠다
    pub allow_http: bool,
    pub check_timeout: Duration,
    pub download_timeout: Duration,
    /// 묶음의 크기 상한(바이트)
    pub max_archive_bytes: u64,
}

/// 앱 하나의 업데이트를 확인하고, 준비하고, 적용한다
pub struct Updater {
    options: Options,
    runner: Arc<dyn CommandRunner>,
}

impl Updater {
    /// 실제 시스템 명령을 쓰는 업데이터
    pub fn new(options: Options) -> Self {
        Self::with_runner(options, Arc::new(SystemRunner))
    }

    /// 외부 명령 실행기를 바꿔 만든다 (테스트용)
    pub fn with_runner(options: Options, runner: Arc<dyn CommandRunner>) -> Self {
        Self { options, runner }
    }

    /// 안내 파일을 읽어 지금 버전보다 높은 버전이 있으면 돌려준다
    pub async fn check(&self) -> Result<Option<Release>, UpdateError> {
        let options = &self.options;
        let body = download::fetch_manifest(options).await?;
        let release = manifest::parse(&body, &options.target)?;
        Ok(manifest::is_newer(&release.version, &options.current_version).then_some(release))
    }

    /// 받아서 검증하고 적용할 수 있게 준비해 둔다. 설치된 번들은 건드리지 않는다
    pub async fn stage(&self, release: &Release) -> Result<Staged, UpdateError> {
        if !can_replace(&self.options.bundle) {
            return Err(UpdateError::NotWritable(self.options.bundle.clone()));
        }
        // 받는 동안 앱이 끝나면 임시 폴더가 남는다. 설치 폴더를 어지럽히지 않게 시스템 임시 폴더에 받는다
        let scratch = bundle::private_dir(&std::env::temp_dir(), bundle::TEMP_PREFIX.as_ref())?;
        let archive = scratch.path().join("update.tar.gz");
        download::fetch_archive(&self.options, release, &archive).await?;

        let (options, runner, version) = (
            self.options.clone(),
            Arc::clone(&self.runner),
            release.version.clone(),
        );
        tokio::task::spawn_blocking(move || {
            // 받은 파일은 풀기가 끝날 때까지 남아 있어야 한다
            let _scratch = scratch;
            bundle::stage(&options, runner.as_ref(), &archive, &version)
        })
        .await
        .map_err(io::Error::other)?
    }

    /// 준비해 둔 번들을 다시 검증하고 설치된 번들과 바꾼다. 종료 처리에서 부를 수 있게 끝날 때까지 막는다.
    ///
    /// **앱이 끝나거나 다시 시작하기 직전에만 부른다.** 성공하면 지금 프로세스의 실행 파일은 준비 폴더의 옛 번들에
    /// 있다. 실패하면 준비한 것을 버리고 설치된 번들은 그대로 둔다([`UpdateError::NotRestored`] 만 예외)
    pub fn apply(&self, staged: Staged) -> Result<(), UpdateError> {
        bundle::apply(&self.options, self.runner.as_ref(), staged)
    }
}
