//! 안내 파일과 묶음 받기. 시간과 크기를 모두 제한한다

use std::path::Path;
use std::time::Duration;

use reqwest::{Client, Response, Url};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

use crate::{Options, Release, UpdateError};

/// 안내 파일의 크기 상한
const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;

/// 요청을 보내고 성공 응답만 돌려준다. http 를 허용하지 않으면 리다이렉트로 http 에 가는 것도 막는다
async fn get(options: &Options, url: &str, timeout: Duration) -> Result<Response, UpdateError> {
    let insecure = || UpdateError::InsecureUrl(url.to_string());
    let parsed = Url::parse(url).map_err(|_| insecure())?;
    if parsed.scheme() != "https" && !(options.allow_http && parsed.scheme() == "http") {
        return Err(insecure());
    }
    let response = Client::builder()
        .user_agent(&options.user_agent)
        .https_only(!options.allow_http)
        .timeout(timeout)
        .build()?
        .get(parsed)
        .send()
        .await
        .map_err(network)?;
    if !response.status().is_success() {
        return Err(UpdateError::Status(response.status().as_u16()));
    }
    Ok(response)
}

/// 통신 오류. 리다이렉트된 주소에는 임시 접근 서명이 들어 있을 수 있어 주소를 뺀다
fn network(error: reqwest::Error) -> UpdateError {
    UpdateError::Network(error.without_url())
}

/// 안내 파일을 메모리로 받는다
pub(crate) async fn fetch_manifest(options: &Options) -> Result<Vec<u8>, UpdateError> {
    let mut response = get(options, &options.manifest_url, options.check_timeout).await?;
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network)? {
        body.extend_from_slice(&chunk);
        if body.len() as u64 > MAX_MANIFEST_BYTES {
            return Err(UpdateError::TooLarge {
                limit: MAX_MANIFEST_BYTES,
            });
        }
    }
    Ok(body)
}

/// 묶음을 `dest` 에 새로 받고 크기와 해시가 안내와 같은지 본다. 안내보다 커지는 순간 그만 받는다
pub(crate) async fn fetch_archive(
    options: &Options,
    release: &Release,
    dest: &Path,
) -> Result<(), UpdateError> {
    let limit = options.max_archive_bytes;
    if release.size > limit {
        return Err(UpdateError::TooLarge { limit });
    }
    let mut response = get(options, &release.url, options.download_timeout).await?;
    let mut file = tokio::fs::File::create_new(dest).await?;
    let mut hasher = Sha256::new();
    let mut actual = 0u64;
    while let Some(chunk) = response.chunk().await.map_err(network)? {
        actual += chunk.len() as u64;
        if actual > release.size {
            break;
        }
        hasher.update(&chunk);
        file.write_all(&chunk).await?;
    }
    file.flush().await?;
    if actual != release.size {
        return Err(UpdateError::SizeMismatch {
            expected: release.size,
            actual,
        });
    }
    if !format!("{:x}", hasher.finalize()).eq_ignore_ascii_case(&release.sha256) {
        return Err(UpdateError::HashMismatch);
    }
    Ok(())
}
