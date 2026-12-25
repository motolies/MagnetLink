import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { version } from "../package.json";
import icon from "../packaging/icon.svg?no-inline";
import "./style.css";

type Link = { uri: string; name: string };
type UpdateStatus =
	| { type: "disabled" | "idle" | "checking" }
	| { type: "downloading" | "blocked"; version: string }
	| { type: "ready"; version: string; notes: string }
	| { type: "failed"; message: string };
type UpdateInfo = { currentVersion: string; status: UpdateStatus };
const desktop = isTauri();

// 수동 확인을 마친 상태를 사용자에게 알릴 문구로 바꾼다.
function checkResult(status: UpdateStatus) {
	switch (status.type) {
		case "ready":
			return `${status.version} 버전을 받았습니다. 다시 시작하거나 앱을 닫으면 적용됩니다.`;
		case "blocked":
			return `${status.version} 버전은 직접 설치해야 합니다.`;
		case "failed":
			return status.message;
		default:
			return "최신 버전입니다.";
	}
}

function App() {
	const [links, setLinks] = useState<Link[]>([]);
	const [pinned, setPinned] = useState(true);
	const [message, setMessage] = useState("");
	const timer = useRef<number>(0);
	const list = useRef<HTMLOListElement>(null);
	const previous = useRef(new Set<string>());
	const request = useRef(0);
	const [update, setUpdate] = useState<UpdateInfo | null>(null);
	const [checking, setChecking] = useState(false);
	const restartUntil = useRef(0);

	const toast = useCallback((text: string, duration = 2000) => {
		window.clearTimeout(timer.current);
		setMessage(text);
		timer.current = window.setTimeout(() => setMessage(""), duration);
	}, []);

	const refresh = useCallback(async () => {
		const id = ++request.current;
		try {
			const [items, notice] =
				await invoke<[Link[], string | null]>("get_links");
			if (id === request.current) setLinks(items);
			if (notice) toast(notice);
		} catch {
			toast("목록을 불러오지 못했습니다.");
		}
	}, [toast]);

	useEffect(() => {
		if (!desktop) return;
		const subscription = listen("links-changed", refresh);
		subscription
			.then(refresh)
			.catch(() => toast("링크 수신을 시작하지 못했습니다."));
		return () => {
			subscription.then((stop) => stop());
			window.clearTimeout(timer.current);
		};
	}, [toast, refresh]);

	// 구독한 뒤 처음 상태를 읽는다. 그 사이에 온 알림이 더 새것이므로 덮어쓰지 않는다.
	useEffect(() => {
		if (!desktop) return;
		const subscription = listen<UpdateInfo>("update-changed", (event) =>
			setUpdate(event.payload),
		);
		subscription
			.then(() => invoke<UpdateInfo>("update_status"))
			.then((info) => setUpdate((current) => current ?? info))
			.catch((e) => console.error("업데이트 상태를 읽지 못했습니다.", e));
		return () => {
			subscription.then((stop) => stop());
		};
	}, []);

	useEffect(() => {
		const last = links.at(-1);
		if (last && !previous.current.has(last.uri)) {
			const row = list.current?.lastElementChild;
			row?.scrollIntoView({ block: "nearest" });
			row?.animate(
				[
					{ backgroundColor: "rgba(49,132,255,.23)" },
					{ backgroundColor: "transparent" },
				],
				1100,
			);
		}
		previous.current = new Set(links.map((l) => l.uri));
	}, [links]);

	async function act(
		command: "copy_all" | "copy_link" | "clear_links" | "remove_link",
		uri?: string,
	) {
		try {
			await invoke(command, uri ? { uri } : undefined);
			if (command.startsWith("copy"))
				toast(
					command === "copy_all"
						? "모든 링크를 복사했습니다."
						: "링크를 복사했습니다.",
				);
			else await refresh();
		} catch (e) {
			toast(typeof e === "string" ? e : "요청을 처리하지 못했습니다.");
		}
	}

	async function pin(enabled: boolean) {
		try {
			if (desktop) await invoke("set_always_on_top", { enabled });
			setPinned(enabled);
		} catch {
			toast("창 고정 설정을 변경하지 못했습니다.");
		}
	}

	// 지금 확인하고, 새 버전이 있으면 받은 결과까지 알린다.
	async function checkUpdate() {
		setChecking(true);
		try {
			const info = await invoke<UpdateInfo>("update_check");
			setUpdate(info);
			toast(checkResult(info.status));
		} catch {
			toast("업데이트를 확인하지 못했습니다.");
		} finally {
			setChecking(false);
		}
	}

	// 링크는 메모리에만 있으므로 남아 있으면 5초 안에 한 번 더 눌러야 다시 시작한다.
	async function restart() {
		if (links.length && Date.now() > restartUntil.current) {
			restartUntil.current = Date.now() + 5000;
			toast("수집한 링크가 사라집니다. 한 번 더 누르면 다시 시작합니다.", 5000);
			return;
		}
		restartUntil.current = 0;
		try {
			await invoke("update_restart");
		} catch (e) {
			toast(typeof e === "string" ? e : "다시 시작하지 못했습니다.");
		}
	}

	// 하단 오른쪽의 버전 자리에 업데이트 상태에 맞는 글자나 단추를 만든다.
	function versionSlot() {
		const status = update?.status;
		const label = `v${update?.currentVersion ?? version}`;
		if (!status || status.type === "disabled") return <span>{label}</span>;
		if (status.type === "blocked")
			return <span>{status.version} 직접 설치 필요</span>;
		if (status.type === "ready")
			return (
				<button type="button" className="ready" onClick={restart}>
					다시 시작하면 {status.version}
				</button>
			);
		return (
			<button
				type="button"
				title="업데이트 확인"
				disabled={checking}
				onClick={checkUpdate}
			>
				{label}
			</button>
		);
	}

	return (
		<>
			<header>
				<button
					type="button"
					disabled={!links.length}
					onClick={() => act("clear_links")}
				>
					초기화
				</button>
				<button
					type="button"
					className="primary"
					disabled={!links.length}
					onClick={() => act("copy_all")}
				>
					전체 복사
				</button>
				<label>
					<input
						type="checkbox"
						checked={pinned}
						onChange={(e) => pin(e.target.checked)}
					/>
					항상 위
				</label>
			</header>
			<main>
				{links.length === 0 ? (
					<section>
						<img src={icon} alt="" width="86" height="86" />
						<h1>마그넷 링크 수집</h1>
						<p>
							브라우저에서 마그넷 링크를 클릭하면
							<br />
							이곳에 순서대로 모입니다.
						</p>
					</section>
				) : (
					<ol ref={list}>
						{links.map(({ uri, name }, i) => (
							<li key={uri}>
								<span>{String(i + 1).padStart(2, "0")}</span>
								<div>
									<strong title={name}>{name}</strong>
									<small title={uri}>{uri}</small>
								</div>
								<button
									type="button"
									aria-label={`${i + 1}번 링크 복사`}
									onClick={() => act("copy_link", uri)}
								>
									복사
								</button>
								<button
									type="button"
									className="delete"
									aria-label={`${i + 1}번 링크 삭제`}
									onClick={() => act("remove_link", uri)}
								>
									삭제
								</button>
							</li>
						))}
					</ol>
				)}
			</main>
			<footer>
				<span>
					총 <b>{links.length}</b>개 링크
				</span>
				{versionSlot()}
			</footer>
			<output>{message}</output>
		</>
	);
}
const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
