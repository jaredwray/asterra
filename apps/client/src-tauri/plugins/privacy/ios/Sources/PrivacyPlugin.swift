import SwiftRs
import Tauri
import UIKit
import WebKit

class SetCoverArgs: Decodable {
  let enabled: Bool
}

// While the app lock is on, a cover view hides the window before iOS takes the app switcher snapshot.
class PrivacyPlugin: Plugin {
  private var enabled = false
  private var cover: UIView?

  public override func load(webview: WKWebView) {
    NotificationCenter.default.addObserver(
      self, selector: #selector(willResignActive),
      name: UIApplication.willResignActiveNotification, object: nil)
    NotificationCenter.default.addObserver(
      self, selector: #selector(didBecomeActive),
      name: UIApplication.didBecomeActiveNotification, object: nil)
  }

  @objc public func setCover(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetCoverArgs.self)
    DispatchQueue.main.async {
      self.enabled = args.enabled
      invoke.resolve()
    }
  }

  @objc private func willResignActive() {
    guard enabled, cover == nil else { return }
    let window = UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap { $0.windows }
      .first { $0.isKeyWindow }
    guard let window else { return }
    let view = UIView(frame: window.bounds)
    view.backgroundColor = .systemBackground
    view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    window.addSubview(view)
    cover = view
  }

  @objc private func didBecomeActive() {
    cover?.removeFromSuperview()
    cover = nil
  }
}

@_cdecl("init_plugin_asterra_privacy")
func initPlugin() -> Plugin {
  return PrivacyPlugin()
}
