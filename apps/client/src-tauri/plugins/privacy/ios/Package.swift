// swift-tools-version:5.9

import PackageDescription

let package = Package(
  name: "tauri-plugin-asterra-privacy",
  platforms: [
    .iOS(.v17)
  ],
  products: [
    .library(
      name: "tauri-plugin-asterra-privacy",
      type: .static,
      targets: ["tauri-plugin-asterra-privacy"])
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api")
  ],
  targets: [
    .target(
      name: "tauri-plugin-asterra-privacy",
      dependencies: [
        .byName(name: "Tauri")
      ],
      path: "Sources")
  ]
)
