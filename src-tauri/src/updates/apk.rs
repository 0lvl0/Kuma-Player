//! Android retains only the current verified file in its private cache.
//! The renderer never chooses a URL, digest or filesystem path.
use super::*;
use sha2::{Digest, Sha256};
use std::path::Path;
use tokio::io::AsyncReadExt;

fn package(release: &Release) -> Result<(String, &str), &'static str> {
    let data = &release.manifest;
    let version = data["version"].as_str().ok_or(INVALID)?;
    let build = data["build"].as_u64().ok_or(INVALID)?;
    let name = format!("KumaPlayer-{version}-{build}-android.apk");
    let hash = data["files"][&name]
        .as_str()
        .filter(|hash| hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or(INVALID)?;
    Ok((format!("{}{name}", release.page), hash))
}

async fn verify_file(path: &Path, expected: &str) -> Result<(), &'static str> {
    let mut file = tokio::fs::File::open(path).await.map_err(|_| BAD_PACKAGE)?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 64 * 1024];
    let mut size = 0;
    loop {
        let n = file.read(&mut buffer).await.map_err(|_| BAD_PACKAGE)?;
        if n == 0 {
            break;
        }
        size += n;
        if size > 256 * 1024 * 1024 {
            return Err(BAD_PACKAGE);
        }
        hash.update(&buffer[..n]);
    }
    if size == 0 || !format!("{:x}", hash.finalize()).eq_ignore_ascii_case(expected) {
        return Err(BAD_PACKAGE);
    }
    Ok(())
}

#[cfg(target_os = "android")]
pub(super) async fn download<R: Runtime>(
    app: &AppHandle<R>,
    core: &Arc<Core>,
    channel: &str,
    release: &Release,
) -> Result<tempfile::TempPath, String> {
    let (url, hash) = package(release)?;
    let root = app
        .path()
        .app_cache_dir()
        .map_err(|_| INVALID)?
        .join("apk-updates");
    const STORAGE: &str = "无法保存 APK，请检查存储空间后重试。";
    tokio::fs::create_dir_all(&root)
        .await
        .map_err(|_| STORAGE)?;
    let (file, path) = tempfile::Builder::new()
        .prefix("kuma-")
        .suffix(".apk")
        .tempfile_in(root)
        .map_err(|_| STORAGE)?
        .into_parts();
    // Dropping the future on cancellation removes the partial file as well.
    drop(fetch_package(app, core, channel, &url, tokio::fs::File::from_std(file)).await?);
    verify_file(&path, hash).await?;
    Ok(path)
}

#[cfg(target_os = "android")]
pub(super) async fn install(release: &Release) -> Result<Value, String> {
    let path = release.package.as_ref().ok_or(RECHECK)?;
    let (_, hash) = package(release)?;
    // The user may have left the app to grant permission or cancelled an install.
    verify_file(path, hash).await?;
    let path = path.to_str().ok_or(BAD_PACKAGE)?.to_owned();
    let version = release.manifest["version"]
        .as_str()
        .ok_or(INVALID)?
        .to_owned();
    let opened =
        tokio::task::spawn_blocking(move || crate::android::install_update(&path, &version))
            .await
            .map_err(|_| BAD_PACKAGE)??;
    Ok(json!(if opened { "opened" } else { "permission" }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn selected() -> Release {
        let mut data = json!({
            "channel":"beta", "platform":"android", "version":"0.3.2", "build":7,
            "notes":"修复播放", "pub_date":"2027-01-02", "url":"https://example.invalid/",
        });
        data["files"] = json!({
            "KumaPlayer-0.3.2-7-android.apk":format!("{:x}", Sha256::digest(b"test-apk")),
            "other.apk":"invalid",
        });
        select(data, "beta", "android", &Version::new(0, 3, 2), 6)
            .unwrap()
            .unwrap()
    }

    #[test]
    fn android_uses_only_the_canonical_signed_file_entry() {
        let mut release = selected();
        assert_eq!(
            package(&release).unwrap().0,
            format!("{BASE}/beta/android/0.3.2-7/KumaPlayer-0.3.2-7-android.apk")
        );
        release.manifest["build"] = json!(8);
        assert_eq!(package(&release), Err(INVALID));
        release.manifest["files"]["KumaPlayer-0.3.2-8-android.apk"] = json!("z".repeat(64));
        assert_eq!(package(&release), Err(INVALID));
    }

    #[tokio::test]
    async fn apk_must_still_match_the_digest_at_install_time() {
        let release = selected();
        let (_, hash) = package(&release).unwrap();
        let path = tempfile::NamedTempFile::new().unwrap().into_temp_path();
        assert_eq!(verify_file(&path, hash).await, Err(BAD_PACKAGE));
        std::fs::write(&path, b"test-apk").unwrap();
        assert_eq!(verify_file(&path, hash).await, Ok(()));
        std::fs::write(&path, b"modified").unwrap();
        assert_eq!(verify_file(&path, hash).await, Err(BAD_PACKAGE));
        std::fs::remove_file(&path).unwrap();
        assert_eq!(verify_file(&path, hash).await, Err(BAD_PACKAGE));
    }
}
