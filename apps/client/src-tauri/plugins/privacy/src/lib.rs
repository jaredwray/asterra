//! The privacy cover of the Asterra app (`apps/client/README.md` › Phase 1, F16).
//!
//! While the app lock is on:
//!
//! - Android sets `FLAG_SECURE` on the window. The app switcher shows no snapshot, and screenshots are blank.
//! - iOS puts a cover view over the window when the app leaves the foreground.
//!
//! A desktop has no app switcher snapshot of this kind. There the calls do nothing.

use tauri::plugin::{Builder, TauriPlugin};
use tauri::{Manager, Runtime};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_asterra_privacy);

/// The handle of the plugin.
pub struct Privacy<R: Runtime> {
	#[cfg(mobile)]
	handle: tauri::plugin::PluginHandle<R>,
	#[cfg(desktop)]
	_runtime: std::marker::PhantomData<fn() -> R>,
}

impl<R: Runtime> Privacy<R> {
	/// Turns the cover on or off. The Rust core calls it when the lock setting changes.
	pub fn set_cover(&self, enabled: bool) {
		#[cfg(mobile)]
		{
			let _ = self
				.handle
				.run_mobile_plugin::<serde_json::Value>("setCover", serde_json::json!({ "enabled": enabled }));
		}
		#[cfg(desktop)]
		let _ = enabled;
	}
}

/// Access to the plugin from the app.
pub trait PrivacyExt<R: Runtime> {
	fn privacy(&self) -> &Privacy<R>;
}

impl<R: Runtime, T: Manager<R>> PrivacyExt<R> for T {
	fn privacy(&self) -> &Privacy<R> {
		self.state::<Privacy<R>>().inner()
	}
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
	Builder::new("asterra-privacy")
		.setup(|app, api| {
			#[cfg(target_os = "android")]
			let handle = api.register_android_plugin("org.asterra.privacy", "PrivacyPlugin")?;
			#[cfg(target_os = "ios")]
			let handle = api.register_ios_plugin(init_plugin_asterra_privacy)?;
			#[cfg(mobile)]
			app.manage(Privacy { handle });
			#[cfg(desktop)]
			{
				let _ = api;
				app.manage(Privacy::<R> {
					_runtime: std::marker::PhantomData,
				});
			}
			Ok(())
		})
		.build()
}
