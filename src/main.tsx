import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { version } from "../package.json";
import icon from "../packaging/icon.svg?no-inline";
import "./style.css";

type Link = { uri: string; name: string };
const desktop = isTauri();

function App() {
	const [links, setLinks] = useState<Link[]>([]);
	const [pinned, setPinned] = useState(true);
	const [message, setMessage] = useState("");
	const timer = useRef<number>(0);
	const list = useRef<HTMLOListElement>(null);
	const previous = useRef(new Set<string>());
	const request = useRef(0);

	const toast = useCallback((text: string) => {
		window.clearTimeout(timer.current);
		setMessage(text);
		timer.current = window.setTimeout(() => setMessage(""), 2000);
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
				<span>v{version}</span>
			</footer>
			<output>{message}</output>
		</>
	);
}
const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
