#![cfg_attr(
    all(not(debug_assertions), not(feature = "smoke")),
    windows_subsystem = "windows"
)]

#[cfg(desktop)]
fn main() {
    kuma_player_lib::run();
}

#[cfg(mobile)]
fn main() {}
