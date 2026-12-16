import type { LicensedPackage } from "./policy.ts";

// The Gradle and SwiftPM dependencies of the Asterra app (apps/client). The Tauri crates and the local plugin
// carry an Android library (`build.gradle.kts`) and a Swift package (`Package.swift`). Their dependencies go into
// the Android and iOS builds, but no registry gives the license of each one in a form that this check can read.
// So native.json holds the license that a person read for each one, and this module finds each dependency that
// a build file names. A dependency with no rule in native.json gets the license `UNKNOWN`, which the policy
// refuses.

/** A dependency that a build file names. `name` has the prefix `gradle:` or `swift:`. */
export interface NativeDependency {
	name: string;
	version: string;
}

/**
 * A reviewed license. `name` is `<group>:<artifact>` of a Maven package, a group prefix that ends with `*`
 * (`androidx.*`), or the URL of a Swift package in lowercase with no `.git`.
 */
export interface NativeRule {
	name: string;
	license: string;
}

export interface NativePolicy {
	gradle: NativeRule[];
	swift: NativeRule[];
}

// Gradle resolves a test configuration only when it runs the tests. No build of the app runs them, so these
// packages are never downloaded and never shipped. A different name that starts with `test`, such as
// `testFixturesApi`, is not in this list.
const TEST_CONFIGURATION = /^(test|androidTest)(Implementation|Api|CompileOnly|RuntimeOnly)$/;
// `project(":x")` is a module of the same build. `gradleApi()` and `localGroovy()` are parts of Gradle itself.
const LOCAL_ARGUMENT = /^(project|gradleApi|localGroovy)\s*\([^()]*\)\s*\)?$/;
// One coordinate, optionally in `platform( )`, and then nothing but the end of the call.
const COORDINATE = /^(?:platform\s*\(\s*)?["']([\w.-]+):([\w.-]+)(?::([^"':]*))?["']\s*\)*$/;
// A plugin with a version comes from a plugin repository.
const PLUGIN =
	/^id\s*\(?\s*["']([\w.-]+)["']\s*\)?\s*version\s*\(?\s*["']([^"']*)["']\s*\)?(\s+apply\s+(true|false))?$/;
// A plugin with no version is a part of Gradle, or comes from the `classpath` of `buildscript` or from buildSrc.
const LOCAL_PLUGIN = /^(id\s*\(?\s*["'][\w.-]+["']\s*\)?(\s+apply\s+(true|false))?|`[\w-]+`|\w+)$/;
const STRING = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g;
const THREE_QUOTES = ['"'.repeat(3), "'".repeat(3)];

/**
 * One `{ }` block while the reader is in it. `header` is the statement that the block belongs to. `top` is true
 * for a block that is in no other block.
 */
interface Frame {
	header: string;
	top: boolean;
	statement: string;
	last: string;
	parens: number;
}

/**
 * Lists the dependencies of each `dependencies { }` block of a Gradle build file (Kotlin or Groovy syntax), also
 * a block in `buildscript` or `allprojects`, and each plugin with a version of the `plugins { }` block.
 *
 * The reader must not drop a dependency. A statement of such a block that it cannot read is a dependency with
 * the name `gradle:unreadable <statement>`. A use of `dependencies` that is not a block is one also. No rule
 * matches that name, so the check fails and a person reads the file. The reader does not open a script that
 * the file applies (`apply from`).
 */
function gradleDependencies(text: string): NativeDependency[] {
	const found: NativeDependency[] = [];
	const unreadable = (statement: string) => {
		found.push({ name: `gradle:unreadable ${statement}`, version: "" });
	};
	// The reader does not know a string of three quotes, so it cannot tell where such a string ends.
	if (THREE_QUOTES.some((quotes) => text.includes(quotes))) unreadable("a string of three quotes");

	const finish = (frame: Frame) => {
		const statement = frame.statement.replace(/\s+/g, " ").trim();
		frame.statement = "";
		frame.parens = 0;
		if (statement === "") return;
		frame.last = statement;
		// Only the `plugins` block of the file itself applies plugins. `gradlePlugin { plugins { } }` defines them.
		if (frame.top && frame.header === "plugins") {
			const plugin = PLUGIN.exec(statement);
			if (plugin) found.push({ name: `gradle:${plugin[1]}:${plugin[1]}.gradle.plugin`, version: plugin[2] ?? "" });
			else if (!LOCAL_PLUGIN.test(statement)) unreadable(statement);
			return;
		}
		if (!/(?:^|\.)dependencies$/.test(frame.header)) {
			// `dependencies.add( )` and `dependencies.implementation( )` add a dependency with no block.
			if (/\bdependencies\b(?!\s*$)/.test(statement.replace(STRING, '""'))) unreadable(statement);
			return;
		}
		const call = /^(\w+)\s*(?:\(|\s)\s*(.*)$/.exec(statement);
		const [, configuration = "", argument = ""] = call ?? [];
		if (!call) unreadable(statement);
		else if (TEST_CONFIGURATION.test(configuration) || LOCAL_ARGUMENT.test(argument)) return;
		else {
			const coordinate = COORDINATE.exec(argument);
			if (coordinate) found.push({ name: `gradle:${coordinate[1]}:${coordinate[2]}`, version: coordinate[3] ?? "" });
			else unreadable(statement);
		}
	};

	const frames: Frame[] = [{ header: "", top: false, statement: "", last: "", parens: 0 }];
	for (let i = 0; i < text.length; i++) {
		const frame = frames[frames.length - 1] as Frame;
		const character = text[i] as string;
		if (character === "/" && text[i + 1] === "/") {
			while (i + 1 < text.length && text[i + 1] !== "\n") i++;
		} else if (character === "/" && text[i + 1] === "*") {
			const close = text.indexOf("*/", i + 2);
			i = close === -1 ? text.length : close + 1;
			frame.statement += " ";
		} else if (character === '"' || character === "'") {
			// A brace or a comment mark in a string is text.
			let end = i + 1;
			while (end < text.length && text[end] !== character && text[end] !== "\n") end += text[end] === "\\" ? 2 : 1;
			frame.statement += text.slice(i, end + 1);
			i = end;
		} else if (character === "{") {
			// The block belongs to the statement before it. That statement continues after the block.
			const header = frame.statement.replace(/\s+/g, " ").trim() || frame.last;
			frames.push({ header, top: frames.length === 1, statement: "", last: "", parens: 0 });
		} else if (character === "}") {
			finish(frame);
			if (frames.length > 1) frames.pop();
		} else if ((character === "\n" || character === ";") && frame.parens === 0) {
			finish(frame);
		} else {
			if (character === "(") frame.parens++;
			if (character === ")") frame.parens--;
			frame.statement += character;
		}
	}
	for (const frame of frames.reverse()) finish(frame);
	return found;
}

/**
 * Lists the remote packages of a `Package.swift`. A package with `path:` is a folder of the same build. An entry
 * with no `url:` and no `path:` is a dependency with the name `swift:unreadable <entry>`.
 */
function swiftDependencies(text: string): NativeDependency[] {
	const found: NativeDependency[] = [];
	for (const match of text.matchAll(/\.package\s*\(([^)]*)\)/g)) {
		const entry = (match[1] ?? "").replace(/\s+/g, " ").trim();
		if (/\bpath\s*:/.test(entry)) continue;
		const url = /\burl\s*:\s*"([^"]+)"/.exec(entry)?.[1];
		if (!url) {
			found.push({ name: `swift:unreadable ${entry}`, version: "" });
			continue;
		}
		const version = /"(\d[^"]*)"/.exec(entry.replace(url, ""))?.[1] ?? "";
		found.push({ name: `swift:${url.toLowerCase().replace(/\.git$/, "")}`, version });
	}
	return found;
}

/** The names of the build files that the check reads. */
export const BUILD_FILES: readonly string[] = ["build.gradle.kts", "build.gradle", "Package.swift"];

/** Lists the dependencies of one build file, by its name. */
export function dependenciesOf(fileName: string, text: string): NativeDependency[] {
	return fileName === "Package.swift" ? swiftDependencies(text) : gradleDependencies(text);
}

function ruleFor(name: string, rules: NativeRule[]): NativeRule | undefined {
	return rules.find((rule) => (rule.name.endsWith("*") ? name.startsWith(rule.name.slice(0, -1)) : rule.name === name));
}

/** Gives each dependency the license of its rule in native.json, or `UNKNOWN` when no rule names it. */
export function nativeLicenses(dependencies: NativeDependency[], policy: NativePolicy): LicensedPackage[] {
	const byName = new Map<string, LicensedPackage>();
	for (const dependency of dependencies) {
		const separator = dependency.name.indexOf(":");
		const kind = dependency.name.slice(0, separator);
		const rules = kind === "gradle" ? policy.gradle : policy.swift;
		const license = ruleFor(dependency.name.slice(separator + 1), rules)?.license ?? "UNKNOWN";
		const entry = byName.get(dependency.name);
		if (!entry) byName.set(dependency.name, { name: dependency.name, versions: [dependency.version], license });
		else if (!entry.versions.includes(dependency.version)) entry.versions.push(dependency.version);
	}
	return [...byName.values()];
}
