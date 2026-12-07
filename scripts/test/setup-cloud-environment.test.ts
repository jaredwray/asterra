import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const scriptPath = resolve("scripts/setup-cloud-environment.sh");

let rootDir = "";
let shimsDir = "";
let realBinDir = "";

function runStub(cmd: "python" | "python3", args: string[]) {
	return spawnSync(join(shimsDir, cmd), args, {
		env: {
			PATH: `${shimsDir}:${realBinDir}:/usr/bin:/bin`,
		},
		encoding: "utf8",
	});
}

function expectedExecOutput(args: string[]) {
	return `EXEC${args.map((arg) => `\0${arg}`).join("")}`;
}

beforeAll(() => {
	rootDir = realpathSync(mkdtempSync(join(tmpdir(), "setup-cloud-env-")));
	const homeDir = join(rootDir, "home");
	const workDir = join(rootDir, "work");
	realBinDir = join(rootDir, "real-bin");
	shimsDir = join(homeDir, ".safe-chain", "shims");

	mkdirSync(homeDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	mkdirSync(realBinDir, { recursive: true });

	const fakePython = `#!/usr/bin/env bash\nprintf 'EXEC'\nfor arg in "$@"; do\n  printf '\\0%s' "$arg"\ndone\n`;
	for (const cmd of ["python", "python3"]) {
		const target = join(realBinDir, cmd);
		writeFileSync(target, fakePython);
		chmodSync(target, 0o755);
	}

	const setup = spawnSync("bash", [scriptPath], {
		cwd: workDir,
		env: {
			HOME: homeDir,
			CLAUDE_ENV_FILE: join(rootDir, "claude.env"),
			GIT_CEILING_DIRECTORIES: rootDir,
			PATH: process.env.PATH ?? "/usr/bin:/bin",
		},
		encoding: "utf8",
	});

	expect(setup.status).toBe(1);
	expect(setup.stderr).toContain("no pnpm-lock.yaml");
});

afterAll(() => {
	if (rootDir) {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

describe("python Safe Chain stubs", () => {
	it.each<[string, string[], string]>([
		["plain -m pip", ["-m", "pip", "--version"], "pip"],
		["plain -m pipx", ["-m", "pipx", "--version"], "pipx"],
		["plain -m uv", ["-m", "uv", "--version"], "uv"],
		["plain -m poetry", ["-m", "poetry", "--version"], "poetry"],
		["plain -m pdm", ["-m", "pdm", "--version"], "pdm"],
		["submodule -m pip.__main__", ["-m", "pip.__main__", "--version"], "pip.__main__"],
		["multi-dot submodule -m pip._internal.cli.main", ["-m", "pip._internal.cli.main"], "pip._internal.cli.main"],
		["attached -mpip", ["-mpip", "--version"], "pip"],
		["separate flag then -m pip", ["-I", "-m", "pip", "--version"], "pip"],
		["bundled flags that end in m", ["-BIm", "pip", "--version"], "pip"],
		["bundled flags with attached module -Impip", ["-Impip", "--version"], "pip"],
		["repeated flag with attached module -OOmpip", ["-OOmpip", "--version"], "pip"],
		["bundled flags with attached submodule -Impip.__main__", ["-Impip.__main__", "--version"], "pip.__main__"],
		["bundled -BW with separate value before -m pip", ["-BW", "ignore", "-m", "pip", "--version"], "pip"],
		["bundled -BX with separate value before -m pip", ["-BX", "utf8", "-m", "pip", "--version"], "pip"],
		["bundled -BW with attached value before -m pip", ["-BWignore", "-m", "pip", "--version"], "pip"],
		["bundled -BX with attached value before -m pip", ["-BXutf8", "-m", "pip", "--version"], "pip"],
		["bundled -BWm attached value before -m pip", ["-BWm", "-m", "pip", "--version"], "pip"],
		["-W value -m before -m pip", ["-W", "-m", "-m", "pip", "--version"], "pip"],
		["-X value -- before -m pip", ["-X", "--", "-m", "pip", "--version"], "pip"],
		["-W empty value before -m pip", ["-W", "", "-m", "pip", "--version"], "pip"],
		[
			"--check-hash-based-pycs separate value before -m pip",
			["--check-hash-based-pycs", "default", "-m", "pip", "--version"],
			"pip",
		],
		[
			"bundled flag with -check-hash-based-pycs before -m pip",
			["-B-check-hash-based-pycs", "default", "-m", "pip", "--version"],
			"pip",
		],
		[
			"bundled flag with -check-hash-based-pycs before -Impip",
			["-q-check-hash-based-pycs", "never", "-Impip", "--version"],
			"pip",
		],
		[
			"combined long option, bundled -BW -m, and -Impip",
			["-B", "--check-hash-based-pycs", "never", "-BW", "-m", "-Impip", "--version"],
			"pip",
		],
	])("blocks python3 %s", (_label, args, expectedModule) => {
		const result = runStub("python3", args);
		expect(result.status).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain(`python3 -m ${expectedModule} is blocked`);
	});

	it("blocks python with bundled flags and attached module", () => {
		const result = runStub("python", ["-Impip", "--version"]);
		expect(result.status).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("python -m pip is blocked");
	});

	it.each<[string, string[]]>([
		["script path before -m pip", ["script.py", "-m", "pip"]],
		["non-package-manager module before -m pip", ["-m", "http.server", "-m", "pip"]],
		["bundled attached non-package-manager module before -m pip", ["-Imjson.tool", "-m", "pip"]],
		["module with pip prefix only", ["-m", "pipenv"]],
		["-c separate command before -m pip", ["-c", "print(1)", "-m", "pip"]],
		["-c attached command before -m pip", ["-cprint(1)", "-m", "pip"]],
		["bundled -Bc command before -m pip", ["-Bc", "-m", "pip"]],
		["-c attached command that ends in m before pip", ["-cimport random", "pip"]],
		["stdin terminator - before -m pip", ["-", "-m", "pip"]],
		["option terminator -- before -m pip", ["--", "-m", "pip"]],
		["attached -W value that ends in m before pip.py", ["-Wignore::m", "pip.py"]],
		["attached -X value that ends in m before pip.py", ["-Xfoo=m", "pip.py"]],
		["--version flag", ["--version"]],
	])("forwards python3 %s", (_label, args) => {
		const result = runStub("python3", args);
		expect(result.status).toBe(0);
		expect(result.stderr).toBe("");
		expect(result.stdout).toBe(expectedExecOutput(args));
	});

	it("forwards python for non-package-manager invocations", () => {
		const args = ["-c", "print(1)"];
		const result = runStub("python", args);
		expect(result.status).toBe(0);
		expect(result.stderr).toBe("");
		expect(result.stdout).toBe(expectedExecOutput(args));
	});
});
