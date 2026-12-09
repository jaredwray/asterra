// A release build on Windows has no console window.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
	asterra_client_lib::run();
}
