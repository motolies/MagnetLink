import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

const hash = createHash("sha256")
	.update(process.cwd())
	.digest("hex")
	.slice(0, 12);
const build = process.argv[2] === "build";
const config = {
	productName: "MagnetLink Dev",
	identifier: `kr.hvy.magnetlink.dev.${hash}`,
	bundle: { macOS: { signingIdentity: "-", infoPlist: null } },
};
const args = build
	? ["--bundles", "app"]
	: process.argv.length > 2
		? ["--", "--", ...process.argv.slice(2)]
		: [];
execFileSync(
	"tauri",
	[build ? "build" : "dev", "--config", JSON.stringify(config), ...args],
	{
		stdio: "inherit",
		env: {
			...process.env,
			APPLE_SIGNING_IDENTITY: "-",
			CARGO_TARGET_DIR: resolve("target/dev"),
		},
	},
);
