use super::*;

fn release() -> Value {
    json!({"channel":"beta","platform":"ios","version":"0.3.0","build":10,
        "notes":"更新说明","pub_date":"2026-12-31T16:00:00Z"})
}

#[test]
fn ios_allows_checks_and_opening_pages_but_no_package_operations() {
    for op in ["hasCode", "check", "cancelCheck", "open"] {
        assert!(supports_channel_op("ios", op));
        assert!(!supports_channel_op("linux", op));
    }
    for op in ["download", "cancel", "install"] {
        assert!(!supports_channel_op("ios", op));
        for platform in ["macos", "windows", "android"] {
            assert!(supports_channel_op(platform, op));
        }
    }
    // Releases always goes through the fixed, channel-independent fallback.
    assert!(!supports_channel_op("ios", "releases"));
    assert!(!supports_channel_op("ios", "unknown"));
}

#[test]
fn ios_download_page_is_bound_to_the_checked_channel_version_and_build() {
    for channel in ["stable", "beta"] {
        let mut data = release();
        data["channel"] = json!(channel);
        data["url"] = json!("https://example.invalid/other/");
        let selected = select(data, channel, "ios", &Version::new(0, 3, 0), 9)
            .unwrap()
            .unwrap();
        let mut choice = json!({"op":"open","version":"0.3.0","build":10});
        assert!(matches_choice(&selected.manifest, channel, &choice));
        assert_eq!(selected.page, format!("{BASE}/{channel}/ios/0.3.0-10/"));
        choice["build"] = json!(9);
        assert!(!matches_choice(&selected.manifest, channel, &choice));
    }
}

#[test]
fn compares_build_numerically_and_resets_it_with_the_version() {
    let choose =
        |v: &str, b| select(release(), "beta", "ios", &Version::parse(v).unwrap(), b).unwrap();
    assert!(choose("0.3.0", 9).is_some());
    assert!(choose("0.3.0", 10).is_none());
    assert!(choose("0.3.0", 11).is_none());
    assert!(choose("0.2.9", 999).is_some());
    assert!(choose("0.3.1", 1).is_none());
}

#[test]
fn channels_platforms_and_destinations_are_not_interchangeable() {
    let v = Version::new(0, 3, 0);
    assert!(select(release(), "stable", "ios", &v, 1).is_err());
    assert!(select(release(), "beta", "android", &v, 1).is_err());
    let mut info = release();
    info["url"] = json!("https://example.invalid/");
    let mobile = select(info.clone(), "beta", "ios", &v, 9).unwrap().unwrap();
    assert_eq!(mobile.page, format!("{BASE}/beta/ios/0.3.0-10/"));
    info["platform"] = json!("windows");
    info["signature"] = json!("placeholder");
    assert!(select(info.clone(), "beta", "windows", &v, 1).is_err());
    info["url"] = json!(format!(
        "{BASE}/beta/windows/0.3.0-10/KumaPlayer-0.3.0-10-windows.exe"
    ));
    assert!(select(info, "beta", "windows", &v, 1).unwrap().is_some());
}

#[test]
fn malformed_or_unsigned_releases_are_rejected() {
    for number in [
        json!(0),
        json!(1u64 << 32),
        json!("10"),
        json!(-1),
        Value::Null,
    ] {
        let mut data = release();
        data["build"] = number;
        assert!(select(data, "beta", "ios", &Version::new(0, 3, 0), 1).is_err());
    }
    let unsigned = json!({"payload":release().to_string(),"signature":"invalid"});
    let config: Value = serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
    let key = config["plugins"]["updater"]["pubkey"].as_str().unwrap();
    assert!(PublicKey::decode(&decode(key).unwrap()).is_ok());
    assert!(manifest(unsigned.to_string().as_bytes(), key).is_err());
    assert!(manifest(&[], key).is_err());
}

#[cfg(any(target_os = "macos", windows))]
fn app(version: Version) -> tauri::App<tauri::test::MockRuntime> {
    let mut ctx = tauri::test::mock_context(tauri::test::noop_assets());
    let config: Value = serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
    ctx.config_mut()
        .plugins
        .0
        .insert("updater".into(), config["plugins"]["updater"].clone());
    ctx.package_info_mut().version = version;
    tauri::test::mock_builder()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Session::default())
        .build(ctx)
        .unwrap()
}

#[cfg(all(any(target_os = "macos", windows), not(feature = "smoke")))]
#[tokio::test]
async fn beta_code_status_survives_restart_without_using_key_or_update_session() {
    let dir = tempfile::tempdir().unwrap();
    let profile = dir.path().join("profile");
    let app = app(Version::new(0, 3, 0));
    let status = json!({"op":"hasCode","channel":"beta"});
    let core = Core::open(profile.clone()).unwrap();
    assert_eq!(
        handle(app.handle(), &core, status.clone()).await.unwrap(),
        false
    );
    core.set_secret(BETA_SECRET, "test-only").unwrap();
    drop(core);

    let core = Core::with_key_source(profile, || panic!("must not unlock vault")).unwrap();
    let session = app.state::<Session>();
    let mut slot = session.current.lock().await;
    *slot = select(release(), "beta", "ios", &Version::new(0, 3, 0), 9).unwrap();
    assert_eq!(handle(app.handle(), &core, status).await.unwrap(), true);
    assert_eq!(
        handle(
            app.handle(),
            &core,
            json!({"op":"hasCode","channel":"stable"})
        )
        .await,
        Err(INVALID.into())
    );
    assert!(slot.is_some());
}

#[cfg(any(target_os = "macos", windows))]
#[test]
fn same_version_plugin_rejects_invalid_bytes_before_installation() {
    let app = app(Version::new(0, 3, 0));
    let suffix = if cfg!(windows) { "exe" } else { "app.tar.gz" };
    let mut data = release();
    data["platform"] = json!(PLATFORM);
    data["url"] = json!(format!(
        "{BASE}/beta/{PLATFORM}/0.3.0-10/KumaPlayer-0.3.0-10-{PLATFORM}.{suffix}"
    ));
    data["signature"] = json!("invalid");
    let selected = select(data, "beta", PLATFORM, &Version::new(0, 3, 0), 9)
        .unwrap()
        .unwrap();
    let update = updater(app.handle(), "beta", &selected).unwrap();
    assert!(update.verify(b"corrupted package").is_err());
}

#[cfg(all(any(target_os = "macos", windows), not(feature = "smoke")))]
#[tokio::test]
async fn ipc_only_accepts_known_channels_and_checked_packages() {
    let app = app(Version::new(0, 3, 0));
    let dir = tempfile::tempdir().unwrap();
    let core = Core::open(dir.path().join("profile")).unwrap();
    for (op, channel) in [
        ("open", "stable"),
        ("install", "beta"),
        ("download", "stable"),
        ("check", "../beta"),
    ] {
        assert!(handle(
            app.handle(),
            &core,
            json!({"op":op,"channel":channel,"url":"https://example.invalid/"})
        )
        .await
        .is_err());
    }
    assert_eq!(
        access_code(&core, "stable", Some("never-send"))
            .await
            .unwrap(),
        None
    );
    assert!(access_code(&core, "beta", Some("wrong\ninput"))
        .await
        .is_err());
}

#[cfg(all(target_os = "macos", not(feature = "smoke")))]
#[tokio::test]
#[ignore = "联网验收需显式指定已授权的测试版访问码文件和已上传的版本"]
async fn verify_private_release_in_a_disposable_app_bundle() {
    use std::fs;
    let app = app(Version::new(0, 2, 9));
    let dir = tempfile::tempdir().unwrap();
    let core = Core::open(dir.path().join("profile")).unwrap();
    let code = fs::read_to_string(std::env::var("KUMA_TEST_CODE_FILE").unwrap()).unwrap();
    assert_eq!(
        handle(app.handle(), &core, json!({"op":"check","channel":"beta"}))
            .await
            .unwrap_err(),
        "请输入测试版访问码。"
    );
    let info = handle(
        app.handle(),
        &core,
        json!({"op":"check","channel":"beta","code":code.trim()}),
    )
    .await
    .unwrap();
    assert!(info["build"].as_u64().is_some_and(|b| b > 0));
    assert!(info.get("url").is_none());
    assert!(handle(
        app.handle(),
        &core,
        json!({"op":"download","channel":"stable"})
    )
    .await
    .is_err());
    handle(
        app.handle(),
        &core,
        json!({"op":"download","channel":"beta","version": info["version"],"build": info["build"]}),
    )
    .await
    .unwrap();
    let session = app.state::<Session>();
    let mut release = session.current.lock().await.take().unwrap();
    let mut package = Arc::into_inner(release.package.take().unwrap()).unwrap();
    let bundle = dir.path().join("Kuma Player.app");
    let exe = bundle.join("Contents/MacOS/kuma-tauri");
    fs::create_dir_all(exe.parent().unwrap()).unwrap();
    fs::write(&exe, b"previous").unwrap();
    let update = app
        .updater_builder()
        .executable_path(&exe)
        .endpoints(vec![endpoint("beta").parse().unwrap()])
        .unwrap()
        .version_comparator(|old, new| new.version >= old)
        .build()
        .unwrap()
        .restore_update(release.manifest.clone())
        .unwrap()
        .unwrap();
    assert_eq!(
        tauri_plugin_updater::extract_path_from_executable(&exe).unwrap(),
        bundle
    );
    package[0] ^= 1;
    assert!(update.install(&package).is_err());
    assert_eq!(fs::read(&exe).unwrap(), b"previous");
    package[0] ^= 1;
    update.install(&package).unwrap();
    assert!(std::process::Command::new("codesign")
        .args(["--verify", "--strict", "--deep"])
        .arg(&bundle)
        .status()
        .unwrap()
        .success());
    for (field, expected) in [
        (
            "CFBundleShortVersionString",
            release.manifest["version"].as_str().unwrap().to_string(),
        ),
        ("CFBundleVersion", release.manifest["build"].to_string()),
    ] {
        let actual = std::process::Command::new("plutil")
            .args(["-extract", field, "raw"])
            .arg(bundle.join("Contents/Info.plist"))
            .output()
            .unwrap();
        assert_eq!(String::from_utf8(actual.stdout).unwrap().trim(), expected);
    }
}

#[test]
fn stale_or_cancelled_checks_cannot_publish_or_cancel_a_later_choice() {
    let mut checks = Checks::default();
    let (_, mut older) = checks.start(Some(1)).unwrap();
    let (_, mut latest) = checks.start(Some(2)).unwrap();
    assert!(matches!(
        older.try_recv(),
        Err(tokio::sync::oneshot::error::TryRecvError::Closed)
    ));
    assert!(!checks.finish(1));
    checks.cancel(1);
    assert!(matches!(
        latest.try_recv(),
        Err(tokio::sync::oneshot::error::TryRecvError::Empty)
    ));
    assert!(checks.finish(2));
    assert!(checks.start(Some(1)).is_err());
    let _current = checks.start(Some(3)).unwrap();
    checks.cancel(3);
    assert!(!checks.finish(3));
    checks.cancel(4);
    assert!(checks.start(Some(4)).is_err());
}

#[test]
fn only_the_release_the_user_saw_can_be_opened_downloaded_or_installed() {
    let manifest = release();
    let choice = json!({"version":"0.3.0","build":10});
    assert!(matches_choice(&manifest, "beta", &choice));
    assert!(!matches_choice(&manifest, "stable", &choice));
    assert!(!matches_choice(&manifest, "beta", &Value::Null));
    assert!(!matches_choice(
        &manifest,
        "beta",
        &json!({"version":"0.3.0","build":9})
    ));
    assert!(!matches_choice(
        &manifest,
        "beta",
        &json!({"version":"0.2.9","build":10})
    ));
}
