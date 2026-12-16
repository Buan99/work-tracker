// ---------- 工具函数 ----------

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function $(id) {
  return document.getElementById(id);
}

export async function api(path, options = {}) {
  const opts = { ...options };
  if (opts.json !== undefined) {
    opts.headers = { ...(opts.headers || {}), "Content-Type": "application/json" };
    opts.body = JSON.stringify(opts.json);
    delete opts.json;
  }
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

export function showToast(message, type = "info", action = null) {
  const container = $("toast-container");
  const toast = document.createElement("div");
  toast.className = `toast ${type}`;
  const span = document.createElement("span");
  span.textContent = message;
  toast.appendChild(span);

  if (action && action.label && typeof action.onClick === "function") {
    const btn = document.createElement("button");
    btn.className = "btn btn-primary btn-xs";
    btn.textContent = action.label;
    btn.addEventListener("click", () => {
      action.onClick();
      toast.remove();
    });
    toast.appendChild(btn);
  }

  container.appendChild(toast);
  const ttl = action ? 6500 : 3200;
  setTimeout(() => {
    if (toast.isConnected) toast.remove();
  }, ttl);
}

// 列表可能包含大量图标，复用静态路径，避免每次重绘都创建 SVG use 实例树。
const icons = new Map();
export function icon(name) {
  if (!icons.has(name)) {
    const symbol = $("i-" + name);
    icons.set(name, `<svg class="icon icon-${name}" viewBox="0 0 24 24" aria-hidden="true">${symbol.innerHTML}</svg>`);
  }
  return icons.get(name);
}

export async function copyTextToClipboard(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      // fallback below
    }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand("copy");
  ta.remove();
  return ok;
}

export function downloadTextFile(filename, content) {
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  downloadBlob(filename, blob);
}

export function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------- 模态框 ----------

let modalOpener = null;

export function openModal(html) {
  modalOpener = document.activeElement;
  const dialog = $("modal-dialog");
  dialog.innerHTML = html;
  $("modal-backdrop").classList.remove("hidden");
  for (const el of document.querySelectorAll(".topbar, .main-content, .drawer, .popover")) el.inert = true;
  dialog.scrollTop = 0;
  const initialFocus = dialog.querySelector("[autofocus]") || dialog.querySelector("button");
  initialFocus?.focus({ preventScroll: true });
}

export function closeModal() {
  if ($("modal-dialog").getAttribute("aria-busy") === "true") return;
  $("modal-backdrop").classList.add("hidden");
  $("modal-dialog").innerHTML = "";
  for (const el of document.querySelectorAll(".topbar, .main-content, .drawer, .popover")) el.inert = false;
  modalOpener?.focus({ preventScroll: true });
  modalOpener = null;
}
