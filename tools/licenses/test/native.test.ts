import { describe, expect, it } from "vitest";
import { dependenciesOf, nativeLicenses } from "../src/native.ts";
import { findViolations } from "../src/policy.ts";

const policy = { allowed: ["MIT", "Apache-2.0"], exceptions: [] };
const rules = {
	gradle: [
		{ name: "androidx.*", license: "Apache-2.0" },
		{ name: "com.google.android.material:material", license: "Apache-2.0" },
		{ name: "com.android.tools.build:gradle", license: "Apache-2.0" },
	],
	swift: [{ name: "https://github.com/brendonovich/swift-rs", license: "MIT OR Apache-2.0" }],
};

/** The names of the packages that the policy refuses. */
function refused(text: string, fileName = "build.gradle.kts"): string[] {
	return findViolations(nativeLicenses(dependenciesOf(fileName, text), rules), policy).map((v) => v.name);
}

describe("the license pass of the Gradle and SwiftPM dependencies", () => {
	// The check passes a file only when it read each dependency. A dependency that the reader drops gets no review.
	it("lists each dependency that a Gradle build ships, also of buildscript", () => {
		const text = `
buildscript {
    dependencies {
        classpath("com.android.tools.build:gradle:9.5.2")
    }
}
android {
    defaultConfig { minSdk = 24 }
}
dependencies {
    // implementation("com.example:in-a-comment:1.0")
    implementation("androidx.core:core-ktx:1.9.0")
    implementation(platform("androidx.compose:compose-bom:2024.01.00"))
    implementation("com.fasterxml.jackson.datatype:jackson-datatype-json-org:2.15.3") {
        exclude(group = "org.json", module = "json")
    }
    compileOnly(gradleApi())
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.5")
    implementation(project(":tauri-android"))
}
`;
		expect(dependenciesOf("build.gradle.kts", text)).toEqual([
			{ name: "gradle:com.android.tools.build:gradle", version: "9.5.2" },
			{ name: "gradle:androidx.core:core-ktx", version: "1.9.0" },
			{ name: "gradle:androidx.compose:compose-bom", version: "2024.01.00" },
			{ name: "gradle:com.fasterxml.jackson.datatype:jackson-datatype-json-org", version: "2.15.3" },
		]);
		// A group prefix covers AndroidX. The Jackson package has no rule here, so the policy refuses it.
		expect(refused(text)).toEqual(["gradle:com.fasterxml.jackson.datatype:jackson-datatype-json-org"]);
	});

	// A reader that drops a statement lets its package pass with no review. Each form here adds a package to a
	// build, so the check must list the package or stop. `com.example:lib` has no rule.
	it.each([
		["a block on one line", `dependencies { implementation("com.example:lib:1.0") }`, "com.example:lib"],
		["a block in allprojects", `allprojects { dependencies { api("com.example:lib:1.0") } }`, "com.example:lib"],
		["a brace on the next line", `dependencies\n{\n    implementation("com.example:lib:1.0")\n}`, "com.example:lib"],
		[
			"a block comment first",
			`dependencies {\n    /* x */ implementation("com.example:lib:1.0")\n}`,
			"com.example:lib",
		],
		[
			"two statements on a line",
			`dependencies {\n    implementation("androidx.core:core:1"); implementation("com.example:lib:1.0")\n}`,
			"com.example:lib",
		],
		["test fixtures", `dependencies {\n    testFixturesApi("com.example:lib:1.0")\n}`, "com.example:lib"],
		["the Groovy syntax", `dependencies {\n    implementation 'com.example:lib:1.0'\n}`, "com.example:lib"],
		[
			"a plugin with a version",
			`plugins {\n    id("com.android.library")\n    id("com.example.plugin") version "1.0"\n}`,
			"com.example.plugin:com.example.plugin.gradle.plugin",
		],
		[
			"a version catalog",
			`dependencies {\n    implementation(libs.okhttp)\n}`,
			"unreadable implementation(libs.okhttp)",
		],
		[
			"a plugin of a version catalog",
			`plugins {\n    alias(libs.plugins.tracker)\n}`,
			"unreadable alias(libs.plugins.tracker)",
		],
		[
			"a configuration as a string",
			`dependencies {\n    "implementation"("com.example:lib:1.0")\n}`,
			'unreadable "implementation"("com.example:lib:1.0")',
		],
		[
			"two packages in one statement",
			`dependencies {\n    implementation 'androidx.core:core:1', 'com.example:lib:1.0'\n}`,
			"unreadable implementation 'androidx.core:core:1', 'com.example:lib:1.0'",
		],
		[
			"a dependency in a condition",
			`dependencies {\n    if (full) {\n        implementation("com.example:lib:1.0")\n    }\n}`,
			"unreadable if (full)",
		],
		[
			"a call with no block",
			`dependencies.add("implementation", "com.example:lib:1.0")`,
			'unreadable dependencies.add("implementation", "com.example:lib:1.0")',
		],
	])("does not pass a Gradle package with no rule: %s", (_form, text, name) => {
		expect(refused(text)).toEqual([`gradle:${name}`]);
	});

	// A local package is code of the same build. A remote package needs a rule, with or without `.git`.
	it("lists the remote Swift packages, and refuses one with no rule", () => {
		const text = `let package = Package(
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api"),
    .package(name: "SwiftRs", url: "https://github.com/Brendonovich/swift-rs.git", from: "1.0.9"),
    .package(
      url: "https://github.com/example/tracker",
      exact: "2.0.0"),
    .package(name: "Mystery")
  ]
)`;
		expect(dependenciesOf("Package.swift", text)).toEqual([
			{ name: "swift:https://github.com/brendonovich/swift-rs", version: "1.0.9" },
			{ name: "swift:https://github.com/example/tracker", version: "2.0.0" },
			{ name: 'swift:unreadable name: "Mystery"', version: "" },
		]);
		expect(refused(text, "Package.swift")).toEqual([
			"swift:https://github.com/example/tracker",
			'swift:unreadable name: "Mystery"',
		]);
	});

	// A rule in native.json does not excuse a license that policy.json does not allow.
	it("applies the license policy to the license of a rule", () => {
		const packages = nativeLicenses([{ name: "gradle:org.example:copyleft", version: "1.0" }], {
			gradle: [{ name: "org.example:copyleft", license: "GPL-3.0-only" }],
			swift: [],
		});
		expect(findViolations(packages, policy)).toEqual([
			{ name: "gradle:org.example:copyleft", versions: ["1.0"], license: "GPL-3.0-only" },
		]);
	});
});
