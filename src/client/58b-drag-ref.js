/**
 * 58b-drag-ref：把 dsh-drag-ref 的「拖动文件到输入框 → @引用」「复制代码选区 →
 * 代码引用」「粘贴引用 chip」「点击 chip 跳回代码」整合进IDE编程客户端。
 */
G.installIdeRefBridge = function installIdeRefBridge(ctx) {
	if (typeof document === "undefined") return () => {}
const DRAG_TYPE = "application/x-dsh-explorer-path";
		const CODE_REF_TYPE = "application/x-dsh-code-ref";
		const ROW = "[data-edrv-path]";
		const COMPOSER = "[data-conversation-region=\"composer\"]";
		const CHAT = "[data-conversation-content]";
		const TREE_PANEL = "[data-ide-explorer]";

		function toast(text, kind) {
  /* 只保留错误提示；复制/插入成功不再打扰用户 */
  if (kind !== "err") return;
  try { G.refToast(String(text), "err") } catch (_) {}
}

function activeSessionId() {
			const el = document.querySelector("[data-conversation-session]");
			const id = el === null ? null : el.getAttribute("data-conversation-session");
			return typeof id === "string" && id !== "" ? id : void 0;
		}

		function mentionOf(path) {
			/* 复用统一编码器：只在 Windows 归一分隔符，macOS/Linux 字面反斜杠不被改写 */
			return G.mentionOfPath(path);
		}

		function isWindows() {
			return typeof G.isWindowsPlatform === "function" && G.isWindowsPlatform() === true;
		}

		function refPath(path) {
			const raw = String(path);
			return isWindows() ? raw.replace(/\\/g, "/") : raw;
		}

		function labelOf(path) {
			const raw = String(path);
			const parts = raw.split(isWindows() ? /[\\/]/ : /\//);
			return parts[parts.length - 1] || raw;
		}

		function rangeText(startLine, endLine) {
			if (!Number.isFinite(startLine) || !Number.isFinite(endLine)) return "";
			const a = Math.min(startLine, endLine);
			const b = Math.max(startLine, endLine);
			return a === b ? G.t("ref.lineSingle", { a }) : G.t("ref.lineRange", { a, b });
		}

		function detectEnd(snapshot) {
			const total = String(snapshot && snapshot.draft !== void 0 ? snapshot.draft : "").length;
			const occurrences = snapshot && snapshot.occurrences;
			if (!Array.isArray(occurrences) || occurrences.length === 0) return total;
			let extra = 0;
			for (const item of occurrences) {
				const len = Number(item && item.length);
				if (Number.isFinite(len) && len > 1) extra += len - 1;
			}
			return Math.max(0, total - extra);
		}

		function caretOffset(input, fallback) {
			try {
				if (typeof input.caretSpan !== "function") return fallback;
				const span = input.caretSpan();
				const end = span ? Number(span.end) : NaN;
				if (!Number.isFinite(end)) return fallback;
				return Math.min(Math.max(0, end), fallback);
			} catch (_) {
				return fallback;
			}
		}

		function typeIntoComposer(text) {
			const editor = document.querySelector(COMPOSER + " [contenteditable=\"true\"]") || document.querySelector(COMPOSER);
			if (editor === null) return false;
			try {
				editor.focus();
				/* focus() 落空时 execCommand/paste 会写进当前真实焦点（常见是编辑器），不能继续 */
				if (!editor.contains(document.activeElement)) return false;
				if (document.execCommand("insertText", false, text)) return true;
			} catch (_) {}
			try {
				const data = new DataTransfer();
				data.setData("text/plain", text);
				editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
				/* 合成 paste 可能没有任何监听器消费，文本实际没插入；确认后才算成功，否则走失败提示 */
				return (editor.textContent ?? '').includes(text);
			} catch (_) {}
			return false;
		}

		/** Insert a file/folder reference (optionally with a line range). */
		function insertRef(ctx, info) {
			/* 会话 cwd 与 IDE 工作区不一致时，@ 相对路径会被 AI 按会话 cwd 解析到错文件 */
			if (G.ideRefWorkspaceMismatch === true) return { ok: false, reason: G.t('ref.workspaceMismatch') };
			const isDir = info.isDir === true;
			const path = refPath(info.path);
			const lines = refLines(info.startLine, info.endLine);
			const mention = mentionOf(path);
			const hasRange = !isDir && lines.startLine !== void 0 && lines.endLine !== void 0;
			const ref = hasRange
				? mention + (lines.startLine === lines.endLine ? ` L${lines.startLine}` : ` L${lines.startLine}-${lines.endLine}`)
				: mention;
			const label = hasRange
				? labelOf(path) + " " + rangeText(lines.startLine, lines.endLine)
				: labelOf(path);
			const reference = {
				source: "reference",
				ref,
				label,
				appearance: isDir ? "folder" : "file",
				clipboardText: mention,
				refKey: refIdentity(currentRefRoot(), path, lines.startLine, lines.endLine)
			};
			let input = null;
			let reason = "";
			try {
				const sessions = ctx.get("sessions");
				const conversation = ctx.get("conversation");
				const sessionId = activeSessionId();
				if (sessionId === void 0) reason = G.t("ref.reason.noSession");
				else if (sessions === void 0) reason = G.t("ref.reason.noSessions");
				else if (conversation === void 0) reason = G.t("ref.reason.noConversation");
				else {
					const actx = typeof sessions.scope === "function" ? sessions.scope(sessionId) : void 0;
					if (actx === void 0) reason = G.t("ref.reason.scopeMissing", { id: sessionId.slice(0, 12) + "…" });
					else {
						input = conversation.input.for(actx);
						if (input === void 0) reason = G.t("ref.reason.inputMissing");
					}
				}
			} catch (error) {
				reason = G.t("ref.reason.parseFailed", { detail: String(error && error.message || error) });
			}
			if (input != null && typeof input.state?.getSnapshot === "function") {
				try {
					const snapshot = input.state.getSnapshot();
					const offset = caretOffset(input, detectEnd(snapshot));
					const span = { start: offset, end: offset, draftRev: snapshot && snapshot.draftRev };
					if (typeof input.insertReference === "function" && input.insertReference(reference, span) === true) return { ok: true, via: "insertReference" };
					if (typeof input.insertText === "function" && input.insertText(mention + " ", span) === true) return { ok: true, via: "insertText" };
					reason = reason || G.t("ref.reason.insertReturnedFalse");
				} catch (error) {
					reason = G.t("ref.reason.insertException", { detail: String(error && error.message || error) });
				}
			}
			if (typeIntoComposer(mention + " ")) return { ok: true, via: "composer" };
			return { ok: false, reason: reason || G.t("ref.reason.noInput") };
		}

		function isOurs(transfer) {
			if (transfer === null || transfer === void 0) return false;
			try {
				return Array.prototype.indexOf.call(transfer.types, DRAG_TYPE) !== -1;
			} catch (_) {
				return false;
			}
		}

		function payloadOf(transfer) {
			if (transfer === null || transfer === void 0) return null;
			try {
				const raw = transfer.getData(DRAG_TYPE);
				if (raw !== "") {
					const parsed = JSON.parse(raw);
					if (parsed && typeof parsed.path === "string" && parsed.path !== "") return parsed;
				}
			} catch (_) {}
			try {
				const text = transfer.getData("text/plain");
				if (text !== "") return { path: text, isDir: false };
			} catch (_) {}
			return null;
		}

		function hasCodeRef(clipboard) {
			if (clipboard === null || clipboard === void 0) return false;
			try {
				return Array.prototype.indexOf.call(clipboard.types, CODE_REF_TYPE) !== -1;
			} catch (_) {
				return false;
			}
		}

		function codeRefOf(clipboard) {
			try {
				const raw = clipboard.getData(CODE_REF_TYPE);
				if (raw === "") return null;
				const parsed = JSON.parse(raw);
				if (!parsed || typeof parsed.path !== "string" || parsed.path === "") return null;
				return parsed;
			} catch (_) {
				return null;
			}
		}

		function dropZoneOf(node) {
			if (!(node instanceof Element)) return null;
			return node.closest(COMPOSER) || node.closest(CHAT);
		}

		/** The focused Monaco editor (copy source). */
		function focusedEditor() {
			const monaco = window.monaco;
			if (!monaco || !monaco.editor || typeof monaco.editor.getEditors !== "function") return null;
			let editors = [];
			try {
				editors = monaco.editor.getEditors() || [];
			} catch (_) {
				return null;
			}
			for (const editor of editors) {
				try {
					if (editor && typeof editor.hasTextFocus === "function" && editor.hasTextFocus()) return editor;
				} catch (_) {}
			}
			/* 不做单编辑器兜底：diff 编辑器、查找框/重命名输入框复制时不能接管主编辑器旧选区 */
			return null;
		}

		/** Monaco uri.fsPath 已是解码后的路径；只有缺 fsPath 时才回退 uri.path，二者都不能再 decodeURIComponent。 */
		function modelUriPath(model) {
			const uri = model && model.uri;
			if (!uri) return "";
			const value = uri.fsPath ?? uri.path;
			return value == null ? "" : String(value);
		}

		/** File path + selected line range + selected text from one Monaco editor.
		 *  `fullLines` 只在选区完整覆盖整行时为真；不足一行或首尾带半行的选区
		 *  按普通文本复制，不生成代码引用。 */
		function editorSelectionOf(editor) {
  try {
    const model = editor.getModel();
    const selection = editor.getSelection();
    if (!model || !selection) return null;
    const text = model.getValueInRange(selection);
    if (!text) return null;
    const rawPath = modelUriPath(model);
    const win = isWindows();
    let absolute = rawPath.replace(/^\//, "");
    if (win) absolute = absolute.replace(/\\/g, "/");
    if (absolute === "") return null;
    /* ide 的 model URI 是项目绝对路径；引用 chip 需要项目相对路径。
       Windows 下 Monaco URI 用正斜杠、projectRoot 用反斜杠，统一后再比。 */
    let path = absolute;
    try {
      const normalizeRoot = (value) => {
        let root = String(value);
        if (win) root = root.replace(/\\/g, "/");
        if (win && /^[A-Za-z]:/.test(root)) root = root[0].toLowerCase() + root.slice(1);
        return root.replace(/\/+$/, "");
      };
      const root = typeof G.projectRoot === "string" ? normalizeRoot(G.projectRoot) : "";
      const absoluteNorm = win && /^[A-Za-z]:\//.test(absolute) ? absolute[0].toLowerCase() + absolute.slice(1) : absolute;
      const rootNoSlash = root.replace(/^\//, "");
      /* Windows 盘符/目录大小写在主路径与项目根之间可能不同；仅比较时折叠大小写，返回路径保留原大小写 */
      const probe = win ? absoluteNorm.toLowerCase() : absoluteNorm;
      const rootProbe = win ? root.toLowerCase() : root;
      const rootNoSlashProbe = win ? rootNoSlash.toLowerCase() : rootNoSlash;
      if (root !== "" && probe.startsWith(rootProbe + "/")) path = absoluteNorm.slice(rootProbe.length + 1);
      else if (rootNoSlash !== "" && probe.startsWith(rootNoSlashProbe + "/")) path = absoluteNorm.slice(rootNoSlashProbe.length + 1);
    } catch (_) {}
    if (path === "") return null;
    const startLine = Math.min(selection.startLineNumber, selection.endLineNumber);
    const endLine = Math.max(selection.startLineNumber, selection.endLineNumber);
    const startColumn = Math.min(selection.startColumn, selection.endColumn);
    const endColumn = Math.max(selection.startColumn, selection.endColumn);
    /* 单行：从行首选到行尾才算引用；多行：任意列都算引用。 */
    const fullLines = startLine !== endLine
      ? true
      : startColumn === 1 && endColumn === model.getLineMaxColumn(endLine);
    return { path, startLine, endLine, fullLines, text };
  } catch (_) {
    return null;
  }
}

function install(ctx) {
			loadRefs();
			const onDragStart = (event) => {
				const target = event.target;
				const row = target instanceof Element ? target.closest(ROW) : null;
				if (row === null || event.dataTransfer === null) return;
				const path = row.getAttribute("data-edrv-path");
				if (path === null || path === "") return;
				const chevron = row.querySelector(".edrv-tree-chev");
				const isDir = chevron !== null && (chevron.textContent || "").trim() !== "";
				event.dataTransfer.effectAllowed = "copy";
				event.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ path, isDir, root: canonicalRoot(currentRefRoot()) }));
				event.dataTransfer.setData("text/plain", path);
			};
			const onDragOver = (event) => {
				if (!isOurs(event.dataTransfer) || dropZoneOf(event.target) === null) return;
				event.preventDefault();
				if (event.dataTransfer !== null) event.dataTransfer.dropEffect = "copy";
			};
			const onDrop = (event) => {
				if (!isOurs(event.dataTransfer)) return;
				/* 资源管理器内部拖拽移动文件：交给 Explorer 自己的 drop 处理，不当作 @ 引用插入 */
				if (event.dataTransfer !== null && Array.prototype.indexOf.call(event.dataTransfer.types, "application/x-ide-explorer-move") !== -1
					&& event.target instanceof Element && event.target.closest(".ide-sidepanel") !== null) return;
				if (dropZoneOf(event.target) === null) {
					/* 资源管理器内的拖动 = 移动文件，交给树自己的 drop 处理，不算「放错位置」 */
					const row = event.target instanceof Element ? event.target.closest(ROW) : null;
					if (row !== null) return;
					if (event.target instanceof Element && event.target.closest(TREE_PANEL) !== null) return;
					toast(G.t('ref.dropOutsideInput'), "err");
					return;
				}
				event.preventDefault();
				event.stopPropagation();
				const payload = payloadOf(event.dataTransfer);
				if (payload === null) {
					return;
				}
				/* 拖拽负载已带来源根：跨工作区拖来的相对路径不能按当前根解释 */
				if (typeof payload.root !== "string" || canonicalRoot(payload.root) === "" || canonicalRoot(payload.root) !== canonicalRoot(currentRefRoot())) {
					toast(G.t('ref.crossWorkspaceCannotOpen'), "err");
					return;
				}
				const result = insertRef(ctx, { path: payload.path, isDir: payload.isDir === true });
				if (result.ok) rememberRef(payload.path, void 0, void 0);
			if (result.ok) toast(G.t('ref.fileInserted', { label: labelOf(payload.path) }), "ok");
				else toast(G.t('ref.insertFailedReason', { reason: result.reason }), "err");
			};

			/** Copying a selection inside Monaco records the path + line range. */
			const onCopy = (event) => {
  const target = event.target;
  if (!(target instanceof Element) || target.closest(".monaco-editor") === null) return;
  const editor = focusedEditor();
  if (editor === null) return;
  /* 事件目标必须属于当前持有文本焦点的编辑器 DOM；查找/重命名输入框或独立 diff 编辑器不能被旧选区劫持 */
  let dom = null;
  try {
    dom = typeof editor.getDomNode === "function" ? editor.getDomNode() : null;
  } catch (_) {
    return;
  }
  if (dom === null || dom === void 0 || (dom !== target && !(typeof dom.contains === "function" && dom.contains(target)))) return;
  const info = editorSelectionOf(editor);
  if (info === null) return;
  /* 引用判定：跨行选区一律算引用（哪怕首行/末行只选中半行）；
     单行必须完整整行选中，否则按普通文本复制。 */
  const multiLine = info.startLine !== info.endLine;
  if (!multiLine && info.fullLines !== true) return;
  try {
    event.preventDefault();
    event.stopPropagation();
    if (event.clipboardData !== null) {
      event.clipboardData.setData("text/plain", info.text);
      event.clipboardData.setData(CODE_REF_TYPE, JSON.stringify({ ...info, root: canonicalRoot(currentRefRoot()) }));
    }
  } catch (_) {}
};

const onPaste = (event) => {
				if (!hasCodeRef(event.clipboardData)) return;
				if (dropZoneOf(event.target) === null) return;
				const info = codeRefOf(event.clipboardData);
				if (info === null) return;
				/* 剪贴板可能跨项目/跨窗口：来源根缺失或不匹配时绝不按相对路径猜目标，交回默认文本粘贴 */
				if (typeof info.root !== "string" || canonicalRoot(info.root) === "" || canonicalRoot(info.root) !== canonicalRoot(currentRefRoot())) {
					toast(G.t('ref.crossWorkspacePasted'), "err");
					return;
				}
				event.preventDefault();
				event.stopPropagation();
				const result = insertRef(ctx, { path: info.path, startLine: info.startLine, endLine: info.endLine, text: info.text });
				if (result.ok) rememberRef(info.path, info.startLine, info.endLine);
			if (result.ok) toast(G.t('ref.codeInserted', { label: labelOf(info.path), range: rangeText(info.startLine, info.endLine) }), "ok");
				else toast(G.t('ref.insertFailedReason', { reason: result.reason }), "err");
			};

			/**
			 * Clicking a reference chip re-opens the target and selects its line range.
			 * Only real chips are considered: a title chip, a Lexical decorator inside
			 * the composer, or an inline leaf whose text matches a known chip label.
			 * Message containers and the editable root never match.
			 */
			const onReferenceClick = (event) => {
				const target = event.target;
				if (!(target instanceof Element)) return;
				/* 与插入/点击官方 mention 同一围栏：会话属于别的工作区时相对路径不能按当前根打开 */
				if (G.ideRefWorkspaceMismatch === true) {
					toast(G.t('ref.workspaceMismatch'), "err");
					return;
				}
				let info = null;

				/* 1) chip carrying a title (`@path L12-34` or `@path`, quoted paths JSON-escaped). */
				const titleChip = target.closest("[title^=\"@\"]");
				if (titleChip !== null) {
					const chipText = (titleChip.textContent || "").trim();
					if (chipText.length > 80) return;
					const title = (titleChip.getAttribute("title") || "").trim();
					info = parseRefText(title);
					if (info !== null && (info.startLine === void 0 || info.endLine === void 0)) {
						const sibling = titleChip.nextSibling;
						const tail = sibling !== null && sibling.nodeType === 3 ? sibling.textContent : "";
						const range = /^\s*L(\d+)(?:-(\d+))?/u.exec(String(tail || ""));
						if (range) {
							info = { path: info.path, startLine: Number(range[1]), endLine: range[2] === void 0 ? Number(range[1]) : Number(range[2]) };
						}
					}
					if (info !== null) {
						const lines = refLines(info.startLine, info.endLine);
						const path = refPath(info.path);
						/* 先按当前根查；跨根找不到时再按路径+行范围找旧工作区的引用，
						   让下面的跨工作区围栏拦住「同名相对路径打开错文件」。 */
						let stored = recordAt(path, lines.startLine, lines.endLine);
						if (stored === null) {
							for (const record of insertedRefs.values()) {
								if (record.path !== path || (record.startLine ?? null) !== (lines.startLine ?? null) || (record.endLine ?? null) !== (lines.endLine ?? null)) continue;
								stored = record;
								break;
							}
						}
						info = stored ? Object.assign({}, stored) : { path, startLine: lines.startLine, endLine: lines.endLine };
					}
				} else {
					/* 2) Lexical decorator chip inside the composer (no title attribute). */
					const decorator = target.closest("[data-lexical-decorator=\"true\"], [contenteditable=\"false\"]");
					if (decorator !== null && decorator.closest("[data-conversation-region=\"composer\"]") !== null) {
						const label = (decorator.textContent || "").trim();
						if (label === "" || label.length > 80) return;
						info = resolveChipText(ctx, label, decorator);
					} else {
						/* 3) inline leaf fallback (never the editable root or a block container). */
						if (target.getAttribute && target.getAttribute("contenteditable") === "true") return;
						try {
							const display = getComputedStyle(target).display;
							if (display !== "inline" && display !== "inline-flex" && display !== "inline-block") return;
						} catch (_) { return; }
						if (target.childElementCount > 0) return;
						const text = (target.textContent || "").trim();
						if (text === "" || text.length > 80) return;
						info = resolveChipText(ctx, text, target);
					}
				}

				if (info === null || info.path === void 0 || info.path === "") return;
				/* 与粘贴同一策略：引用根缺失或不等于当前工作区时，不按同名相对路径猜目标，避免打开错文件/选错模型。 */
				const infoRoot = typeof info.root === "string" && info.root !== "" ? info.root : currentRefRoot();
				if (canonicalRoot(infoRoot) === "" || canonicalRoot(infoRoot) !== canonicalRoot(currentRefRoot())) {
					toast(G.t('ref.crossWorkspaceCannotOpen'), "err");
					return;
				}
				event.preventDefault();
				event.stopPropagation();
				openAtRange(ctx, info.path, info.startLine, info.endLine, currentRefRoot());
			};

			const mark = (root) => {
				const rows = root && typeof root.querySelectorAll === "function" ? root.querySelectorAll(ROW) : [];
				for (const row of rows) {
					if (row.getAttribute("draggable") !== "true") row.setAttribute("draggable", "true");
				}
			};

			document.addEventListener("dragstart", onDragStart, true);
			document.addEventListener("dragover", onDragOver, true);
			document.addEventListener("drop", onDrop, true);
			document.addEventListener("click", onReferenceClick, true);
			document.addEventListener("copy", onCopy, true);
			document.addEventListener("paste", onPaste, true);
			mark(document);
			/* 逐节点 matches + querySelectorAll 在长对话里是每秒几十次的强制布局；
			   把整批新增节点攒到下一帧，一次扫完。 */
			let pending = [];
			let rafId = 0;
			const flush = () => {
				rafId = 0;
				const nodes = pending;
				pending = [];
				for (const node of nodes) {
					if (!(node instanceof Element)) continue;
					if (node.matches(ROW)) node.setAttribute("draggable", "true");
					mark(node);
				}
			};
			const observer = new MutationObserver((mutations) => {
				for (const mutation of mutations) {
					for (const node of mutation.addedNodes) {
						if (!(node instanceof Element)) continue;
						pending.push(node);
					}
				}
				if (pending.length === 0) return;
				if (rafId === 0) rafId = window.requestAnimationFrame(flush);
			});
			observer.observe(document.body, { childList: true, subtree: true });

			return () => {
				document.removeEventListener("dragstart", onDragStart, true);
				document.removeEventListener("dragover", onDragOver, true);
				document.removeEventListener("drop", onDrop, true);
				document.removeEventListener("click", onReferenceClick, true);
				document.removeEventListener("copy", onCopy, true);
				document.removeEventListener("paste", onPaste, true);
				observer.disconnect();
				if (rafId !== 0) window.cancelAnimationFrame(rafId);
			};
		}

		/** Inserted references keyed by canonical root + workspace-relative path + line range. */
		const insertedRefs = new Map();
		const REF_STORE_KEY = "ide-code.refs.v1";
		const REF_STORE_VERSION = 2;

		function currentRefRoot() {
			return typeof G.projectRoot === "string" ? G.projectRoot : "";
		}

		function canonicalRoot(value) {
			let root = String(value == null ? "" : value);
			if (isWindows()) {
				root = root.replace(/\\/g, "/");
				if (/^[A-Za-z]:/.test(root)) root = root[0].toLowerCase() + root.slice(1);
			}
			while (root.length > 1 && root.endsWith("/")) root = root.slice(0, -1);
			return root;
		}

		function refLines(startLine, endLine) {
			if (startLine === void 0 || endLine === void 0 || startLine === null || endLine === null) {
				return { startLine: void 0, endLine: void 0 };
			}
			const start = Number(startLine);
			const end = Number(endLine);
			if (!Number.isFinite(start) || !Number.isFinite(end)) return { startLine: void 0, endLine: void 0 };
			return { startLine: Math.min(start, end), endLine: Math.max(start, end) };
		}

		function refIdentity(root, path, startLine, endLine) {
			const lines = refLines(startLine, endLine);
			return JSON.stringify([canonicalRoot(root), refPath(path), lines.startLine === void 0 ? null : lines.startLine, lines.endLine === void 0 ? null : lines.endLine]);
		}

		function refRecord(root, path, startLine, endLine) {
			const lines = refLines(startLine, endLine);
			const record = { root: canonicalRoot(root), path: refPath(path) };
			if (lines.startLine !== void 0 && lines.endLine !== void 0) {
				record.startLine = lines.startLine;
				record.endLine = lines.endLine;
			}
			return record;
		}

		function rememberRef(path, startLine, endLine) {
			const record = refRecord(currentRefRoot(), path, startLine, endLine);
			const key = refIdentity(record.root, record.path, record.startLine, record.endLine);
			insertedRefs.delete(key);
			insertedRefs.set(key, record);
			saveRefs();
		}

		function recordAt(path, startLine, endLine) {
			return insertedRefs.get(refIdentity(currentRefRoot(), path, startLine, endLine)) || null;
		}

		function refLabel(path, startLine, endLine) {
			const lines = refLines(startLine, endLine);
			return lines.startLine === void 0 ? labelOf(path) : labelOf(path) + " " + rangeText(lines.startLine, lines.endLine);
		}

		function currentInput(ctx) {
			if (ctx === null || ctx === void 0) return null;
			try {
				const sessionId = activeSessionId();
				const sessions = ctx.get("sessions");
				const conversation = ctx.get("conversation");
				if (sessionId === void 0 || sessions === void 0 || conversation === void 0) return null;
				const actx = typeof sessions.scope === "function" ? sessions.scope(sessionId) : void 0;
				if (actx === void 0) return null;
				const input = conversation.input.for(actx);
				return input === void 0 ? null : input;
			} catch (_) {
				return null;
			}
		}

		/** Map an untitled DOM chip to its live occurrence, then resolve by stable identity. */
		function liveRefFromSnapshot(ctx, text, chip) {
			if (!chip || typeof chip.closest !== "function" || typeof chip.querySelectorAll !== "function") return null;
			const composer = chip.closest(COMPOSER);
			if (composer === null) return null;
			let nodes = [];
			try {
				nodes = Array.from(composer.querySelectorAll("[data-lexical-decorator=\"true\"], [contenteditable=\"false\"]"))
					.filter((node) => (node.textContent || "").trim() === text);
			} catch (_) {
				return null;
			}
			const index = nodes.indexOf(chip);
			if (index < 0) return null;
			const input = currentInput(ctx);
			let occurrences = [];
			try { occurrences = Array.from(input.state.getSnapshot().occurrences || []); } catch (_) { return null; }
			const matched = [];
			for (const occurrence of occurrences) {
				if (!occurrence || occurrence.source !== "reference" || occurrence.label !== text) continue;
				const parsed = parseRefText(occurrence.ref);
				if (parsed === null || parsed.startLine === void 0 || parsed.endLine === void 0) continue;
				const lines = refLines(parsed.startLine, parsed.endLine);
				const record = recordAt(parsed.path, lines.startLine, lines.endLine);
				if (record !== null) matched.push(record);
			}
			if (matched.length === 0 || matched.length !== nodes.length) return null;
			return matched[index];
		}

		/** Resolve untitled chips by live identity; exact/@ text or a sole label is the safe fallback. */
		function resolveChipText(ctx, text, chip) {
			const keyed = chip && typeof chip.getAttribute === "function"
				? chip.getAttribute("data-ide-ref-key") || chip.getAttribute("data-ref-key")
				: "";
			if (keyed) {
				const stored = insertedRefs.get(keyed);
				if (stored) return stored;
			}
			const live = liveRefFromSnapshot(ctx, text, chip);
			if (live !== null) return live;
			if (text.startsWith("@")) {
				const parsed = parseRefText(text);
				if (parsed !== null && parsed.startLine !== void 0 && parsed.endLine !== void 0) {
					const lines = refLines(parsed.startLine, parsed.endLine);
					return recordAt(parsed.path, lines.startLine, lines.endLine)
						|| refRecord(currentRefRoot(), parsed.path, lines.startLine, lines.endLine);
				}
			}
			const root = canonicalRoot(currentRefRoot());
			let found = null;
			for (const record of insertedRefs.values()) {
				if (record.root !== root) continue;
				if (refLabel(record.path, record.startLine, record.endLine) !== text) continue;
				if (found !== null) return null;
				found = record;
			}
			return found;
		}

		/** Restore identity → {root,path,startLine,endLine} from localStorage (drafts survive restarts). */
		function loadRefs() {
			try {
				const raw = localStorage.getItem(REF_STORE_KEY);
				if (raw === null) return;
				const parsed = JSON.parse(raw);
				if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return;
				if (parsed.version === REF_STORE_VERSION && parsed.refs !== null && typeof parsed.refs === "object") {
					for (const stored of Object.values(parsed.refs)) {
						if (stored === null || typeof stored !== "object") continue;
						if (typeof stored.root !== "string" || typeof stored.path !== "string" || stored.path === "") continue;
						const record = refRecord(stored.root, stored.path, stored.startLine, stored.endLine);
						insertedRefs.set(refIdentity(record.root, record.path, record.startLine, record.endLine), record);
					}
					return;
				}
				/* 旧版是平铺的 { label: {path,startLine,endLine} }，没有版本号和 root；
				   当前项目根下迁移成 v2，避免升级后草稿里的无 title chip 失去映射。 */
				if (parsed.version === void 0) {
					const root = currentRefRoot();
					if (root === "") return;
					let migrated = false;
					for (const info of Object.values(parsed)) {
						if (info === null || typeof info !== "object") continue;
						if (typeof info.path !== "string" || info.path === "") continue;
						const record = refRecord(root, info.path, info.startLine, info.endLine);
						insertedRefs.set(refIdentity(record.root, record.path, record.startLine, record.endLine), record);
						migrated = true;
					}
					if (migrated) saveRefs();
				}
			} catch (_) {}
		}

		/** Persist root-scoped identities so restored chips never share a filename-only slot. */
		function saveRefs() {
			try {
				const out = { version: REF_STORE_VERSION, refs: {} };
				const entries = Array.from(insertedRefs.entries());
				for (const [key, record] of entries.slice(-300)) out.refs[key] = record;
				localStorage.setItem(REF_STORE_KEY, JSON.stringify(out));
			} catch (_) {}
		}

		/** Parse `@path L12-34` / `@"quoted\\path" L12` into { path, startLine, endLine }. */
		function parseRefText(text) {
			const raw = String(text == null ? "" : text).trim();
			if (!raw.startsWith("@")) return null;
			let body = raw.slice(1);
			let path = "";
			if (body.startsWith('"')) {
				let end = -1;
				for (let i = 1; i < body.length; i += 1) {
					if (body[i] === "\\") { i += 1; continue; }
					if (body[i] === '"') { end = i; break; }
				}
				if (end < 0) return null;
				try { path = JSON.parse(body.slice(0, end + 1)); } catch (_) { return null; }
				if (typeof path !== "string") return null;
				body = body.slice(end + 1);
			} else {
				const space = body.indexOf(" ");
				path = space < 0 ? body : body.slice(0, space);
				body = space < 0 ? "" : body.slice(space);
			}
			if (path === "") return null;
			if (body.trim() === "") return { path, startLine: void 0, endLine: void 0 };
			const range = /^\s*L(\d+)(?:-(\d+))?\s*$/u.exec(body);
			if (!range) return null;
			const start = Number(range[1]);
			const end = range[2] === void 0 ? start : Number(range[2]);
			return { path, startLine: start, endLine: end };
		}

		/** Find the Monaco model for one root + workspace-relative path (exact normalized match). */
		function modelFor(root, path) {
			const monaco = window.monaco;
			if (!monaco || !monaco.editor || typeof monaco.editor.getModels !== "function") return null;
			let models = [];
			try { models = monaco.editor.getModels() || []; } catch (_) { return null; }
			const relative = refPath(path).replace(/^\.\//, "").replace(/^\/+/, "");
			const rawRoot = String(root == null ? "" : root);
			if (rawRoot === "" || relative === "") return null;
			const win = isWindows();
			const normalize = (value) => {
				let text = String(value == null ? "" : value);
				if (win) text = text.replace(/\\/g, "/").toLowerCase();
				return text.replace(/^\/+/, "").replace(/\/+$/, "");
			};
			/* 期望绝对路径 = 规范化 root + 相对路径；候选模型 uri.path 同口径归一后精确比较 */
			const wanted = normalize(normalize(rawRoot) + "/" + relative);
			for (const model of models) {
				if (!model) continue;
				try {
					if (typeof model.isDisposed === "function" && model.isDisposed()) continue;
					const raw = normalize(modelUriPath(model));
					if (raw === "" || raw !== wanted) continue;
					return model;
				} catch (_) {}
			}
			return null;
		}

		/** Select the line range once the editor for that file is mounted. */
		function selectRange(root, path, startLine, endLine) {
			const start = Number(startLine);
			const end = Number(endLine) || start;
			if (!Number.isFinite(start) || start <= 0) return;
			const deadline = Date.now() + 4000;
			let done = false;
			const tick = () => {
				if (done) return;
				const monaco = window.monaco;
				const model = modelFor(root, path);
				if (monaco && model) {
					let editors = [];
					try { editors = monaco.editor.getEditors() || []; } catch (_) {}
					const editor = editors.find((item) => item.getModel && item.getModel() === model);
					if (editor) {
						done = true;
						try {
							const lineCount = Math.max(1, Number(model.getLineCount()) || 1);
							const fromLine = Math.max(1, Math.min(start, lineCount));
							const toLine = Math.max(fromLine, Math.min(end, lineCount));
							const range = new monaco.Range(fromLine, 1, toLine, model.getLineMaxColumn(toLine));
							if (typeof editor.setSelection === "function") editor.setSelection(range);
							if (typeof editor.revealRangeInCenter === "function") editor.revealRangeInCenter(range);
							else if (typeof editor.revealLineInCenter === "function") editor.revealLineInCenter(start);
							if (typeof editor.focus === "function") editor.focus();
						} catch (_) {}
						return;
					}
				}
				if (Date.now() < deadline) setTimeout(tick, 120);
				else toast(G.t("ref.openFailed"), "err");
			};
			tick();
		}

		/** Open a file through the official resource route (falls back to workspaces.openPath). */
		function openAtRange(ctx, path, startLine, endLine, root) {
			const targetRoot = typeof root === "string" && root !== "" ? root : currentRefRoot();
			try {
				if (G.bus !== null && G.bus !== undefined && typeof G.bus.emit === "function") {
					G.bus.emit("editor:open-at", { path, line: Number(startLine) || 1, column: 1 });
					selectRange(targetRoot, path, startLine, endLine);
					return;
				}
			} catch (_) {}
			try {
				const sessionId = activeSessionId();
				const sidebarRight = ctx.get("sidebarRight");
				if (sessionId !== void 0 && sidebarRight !== void 0 && typeof sidebarRight.openResource === "function") {
					const address = "dsh-resource://file/session/" + encodeURIComponent(sessionId) + "/" + refPath(path).split("/").map(encodeURIComponent).join("/");
					sidebarRight.openResource(address, { params: { line: Number(startLine) || 1 } });
				} else {
					const workspaces = ctx.get("workspaces");
					if (workspaces !== void 0 && typeof workspaces.openPath === "function") workspaces.openPath(path);
				}
			} catch (_) {
				try {
					const workspaces = ctx.get("workspaces");
					if (workspaces !== void 0 && typeof workspaces.openPath === "function") workspaces.openPath(path);
				} catch (_) {
					/* 所有兜底都失败：明确告诉用户引用文件打不开，而不是点击无响应 */
					toast(G.t("ref.openFailed"), "err");
				}
			}
			selectRange(targetRoot, path, startLine, endLine);
		}

		
	return install(ctx)
}
