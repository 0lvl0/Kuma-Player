#[cfg(desktop)]
#[test]
fn native_build_matches_the_tracked_macos_bundle_version() {
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    assert_eq!(
        env!("KUMA_APP_BUILD"),
        config["bundle"]["macOS"]["bundleVersion"].as_str().unwrap()
    );
}
