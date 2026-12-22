#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// Desktop entry point. Everything lives in lib.rs so the Android build can load the same
// code as a library.
fn main() {
    driftleaf_lib::run();
}
