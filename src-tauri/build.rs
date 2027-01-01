use std::num::NonZeroU32;

// All desktop targets use the value that Tauri puts in the Mac's CFBundleVersion.
// Read it here too so direct Cargo builds and dev sessions use the same number.
fn desktop_build() -> NonZeroU32 {
    println!("cargo:rerun-if-changed=tauri.conf.json");
    let config: serde_json::Value =
        serde_json::from_str(include_str!("tauri.conf.json")).expect("Invalid tauri.conf.json");
    let value = config["bundle"]["macOS"]["bundleVersion"]
        .as_str()
        .expect("Missing desktop Build in bundle.macOS.bundleVersion");
    value
        .parse::<NonZeroU32>()
        .ok()
        .filter(|number| number.to_string() == value)
        .expect("Desktop Build must be a positive integer without leading zeros")
}

fn main() {
    let target = std::env::var("CARGO_CFG_TARGET_OS").unwrap();
    if target == "android" {
        println!("cargo:rustc-link-arg-cdylib=-Wl,-z,max-page-size=16384");
    }
    // MinGW can auto-export every symbol from the unoptimized cdylib,
    // exceeding the PE export limit. Desktop links the Rust library directly.
    if target == "windows"
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("gnu")
        && std::env::var("PROFILE").as_deref() == Ok("debug")
    {
        println!("cargo:rustc-link-arg-cdylib=-Wl,--exclude-all-symbols");
    }
    let build = if matches!(target.as_str(), "ios" | "android") {
        println!("cargo:rerun-if-env-changed=KUMA_MOBILE_BUILD");
        std::env::var("KUMA_MOBILE_BUILD")
            .unwrap_or_else(|_| "1".into())
            .parse::<NonZeroU32>()
            .expect("Mobile Build must be a positive integer")
    } else {
        desktop_build()
    };
    println!("cargo:rustc-env=KUMA_APP_BUILD={build}");
    tauri_build::build()
}
