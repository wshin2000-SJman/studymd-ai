// Windows release builds open no console window: the app runs in the background
// and stops by itself a few minutes after its window is closed.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

#[tokio::main]
async fn main() {
    my_tiny_library::desktop::run_desktop().await
}
