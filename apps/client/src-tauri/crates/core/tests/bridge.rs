use asterra_client_core::bridge::{BridgeError, Caller, Platform, SHELL_ORIGINS, authorize_bridge, authorize_shell};
use asterra_client_core::origin::parse_typed_host;
use asterra_client_core::store::Store;
use asterra_client_core::well_known::Verified;
use url::Url;

fn store() -> (Store, String, String) {
	let mut store = Store::default();
	let mut add = |host: &str| {
		let v = Verified {
			origin: parse_typed_host(host, false).unwrap(),
			typed_host: host.into(),
			final_host: host.into(),
			needs_confirm: false,
			native_bridge: 1,
		};
		store.add(&v, None, 1).unwrap().id.clone()
	};
	let a = add("a.example.com");
	let b = add("b.example.com");
	(store, a, b)
}

fn url(text: &str) -> Url {
	Url::parse(text).unwrap()
}

#[test]
fn desktop_finds_the_workspace_by_label_and_checks_the_origin() {
	let (store, a, _) = store();
	let label = format!("ws-{a}");
	let ok = authorize_bridge(
		&store,
		Platform::Desktop,
		Caller {
			webview_label: &label,
			top_url: &url("https://a.example.com/chat"),
		},
	);
	assert_eq!(ok.unwrap().id, a);
	for other in [
		"https://b.example.com/",
		"http://a.example.com/",
		"https://a.example.com:8443/",
		"https://x.a.example.com/",
		"tauri://localhost/",
	] {
		let result = authorize_bridge(
			&store,
			Platform::Desktop,
			Caller {
				webview_label: &label,
				top_url: &url(other),
			},
		);
		assert_eq!(result.unwrap_err(), BridgeError::WrongOrigin, "{other}");
	}
}

#[test]
fn desktop_refuses_an_unknown_or_removed_label() {
	let (mut store, a, _) = store();
	let label = format!("ws-{a}");
	let top = url("https://a.example.com/");
	for bad in ["main", a.as_str(), "ws-0000000000000000"] {
		assert_eq!(
			authorize_bridge(
				&store,
				Platform::Desktop,
				Caller {
					webview_label: bad,
					top_url: &top
				}
			)
			.unwrap_err(),
			BridgeError::UnknownWorkspace,
			"{bad}"
		);
	}
	store.remove(&a).unwrap();
	assert_eq!(
		authorize_bridge(
			&store,
			Platform::Desktop,
			Caller {
				webview_label: &label,
				top_url: &top
			}
		)
		.unwrap_err(),
		BridgeError::UnknownWorkspace
	);
}

#[test]
fn mobile_finds_the_workspace_by_the_top_level_origin() {
	let (store, a, b) = store();
	let found = |u: &str| {
		authorize_bridge(
			&store,
			Platform::Mobile,
			Caller {
				webview_label: "main",
				top_url: &url(u),
			},
		)
		.map(|w| w.id.clone())
	};
	assert_eq!(found("https://a.example.com/x"), Ok(a));
	assert_eq!(found("https://b.example.com/"), Ok(b));
	assert_eq!(found("https://c.example.com/"), Err(BridgeError::UnknownWorkspace));
	assert_eq!(found("tauri://localhost/"), Err(BridgeError::UnknownWorkspace));
}

#[test]
fn the_shell_is_main_on_the_bundled_origin() {
	assert!(
		authorize_shell(
			Caller {
				webview_label: "main",
				top_url: &url("tauri://localhost/index.html")
			},
			&SHELL_ORIGINS
		)
		.is_ok()
	);
	assert!(
		authorize_shell(
			Caller {
				webview_label: "main",
				top_url: &url("http://tauri.localhost/")
			},
			&SHELL_ORIGINS
		)
		.is_ok()
	);
	assert_eq!(
		authorize_shell(
			Caller {
				webview_label: "ws-0123456789abcdef",
				top_url: &url("tauri://localhost/")
			},
			&SHELL_ORIGINS
		),
		Err(BridgeError::NotShell)
	);
	assert_eq!(
		authorize_shell(
			Caller {
				webview_label: "main",
				top_url: &url("https://a.example.com/")
			},
			&SHELL_ORIGINS
		),
		Err(BridgeError::NotShell)
	);
	assert_eq!(
		authorize_shell(
			Caller {
				webview_label: "main",
				top_url: &url("http://tauri.localhost.evil.example/")
			},
			&SHELL_ORIGINS
		),
		Err(BridgeError::NotShell)
	);
}
