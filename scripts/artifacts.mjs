import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../", import.meta.url));
const targets = ["target/prod", "target/dev", "src-tauri/target"];
const locks = [".cargo-lock", ".cargo-build-lock", ".cargo-artifact-lock"];

// Cargo가 만든 프로필만 대상으로 삼고 잠금 상태가 불명확하면 보존한다.
function withCargoLocks(dir, command) {
	let found = false;
	for (const name of locks) {
		const file = path.join(dir, name);
		const stat = fs.lstatSync(file, { throwIfNoEntry: false });
		if (!stat) continue;
		if (!stat.isFile()) return false;
		found = true;
		command = ["/usr/bin/lockf", "-k", "-n", "-s", "-t", "0", file, ...command];
	}
	if (!found) return false;
	const [program, ...args] = command;
	const result = spawnSync(program, args);
	if (result.error) throw result.error;
	return result.status === 0;
}

// 실제 경로가 달라지는 심볼릭 링크와 실행 중인 앱·빌드의 출력은 건드리지 않는다.
export function cleanArtifacts({ root = project, dryRun = false } = {}) {
	const base = fs.realpathSync(root);
	const processes = execFileSync("/bin/ps", ["-axww", "-o", "args="], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	for (const target of targets) {
		for (const profile of ["debug", "release"]) {
			const relative = path.join(target, profile);
			const dir = path.join(base, relative);
			try {
				if (!fs.existsSync(dir)) continue;
				if (
					fs.realpathSync(dir) !== dir ||
					processes.includes(dir) ||
					!withCargoLocks(dir, ["/usr/bin/true"])
				) {
					console.log("보존", relative);
					continue;
				}
				const kb = Number.parseInt(
					execFileSync("/usr/bin/du", ["-sk", dir], { encoding: "utf8" }),
					10,
				);
				if (!dryRun) {
					const trash = fs.mkdtempSync(
						path.join(path.dirname(dir), ".cleanup-"),
					);
					const moved = path.join(trash, profile);
					try {
						if (
							fs.realpathSync(dir) !== dir ||
							!withCargoLocks(dir, ["/bin/mv", dir, moved])
						) {
							console.log("보존", relative);
							continue;
						}
						fs.rmSync(moved, { recursive: true, force: true });
					} finally {
						fs.rmdirSync(trash);
					}
				}
				console.log(
					dryRun ? "정리 예정" : "정리 완료",
					relative,
					Math.round(kb / 1024),
					"MiB",
				);
			} catch (error) {
				console.warn("빌드 캐시 정리 실패", relative, error.message);
			}
		}
	}
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	if (args.length !== 1 || !["status", "clean"].includes(args[0]))
		throw new Error("status 또는 clean을 지정하세요.");
	if (args[0] === "clean" && fs.existsSync(path.join(project, "release/.lock")))
		throw new Error("릴리즈 작업 중에는 수동 정리를 실행할 수 없습니다.");
	cleanArtifacts({ dryRun: args[0] === "status" });
}
