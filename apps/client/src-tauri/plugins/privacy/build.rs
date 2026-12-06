//! The native parts of the plugin: Kotlin for Android and Swift for iOS. The plugin has no command for the
//! webview. Only the Rust core calls it.

fn main() {
	tauri_plugin::Builder::new(&[])
		.android_path("android")
		.ios_path("ios")
		.build();
}
