import { $, downloadBlob, openModal, closeModal, escapeHtml } from "./ui.js";
import { formatShortDate } from "./dates.js";

function setBusy(busy, message) {
  $("backup-center").setAttribute("aria-busy", busy);
  for (const el of document.querySelectorAll("#backup-center button, #backup-center select")) {
    el.disabled = busy || el.hasAttribute("data-invalid");
  }
  $("backup-status").textContent = message;
}

async function requestBackup(path, options) {
  const response = await fetch(path, options);
  if (response.status === 404 && !path.startsWith("/api/backup/history/")) {
    throw new Error("当前服务未加载备份接口，请重启 Work Tracker 的 Python 服务后刷新页面。");
  }
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || `备份请求失败 (${response.status})`);
  }
  return response;
}

async function downloadBackup() {
  setBusy(true, "正在打包任务和截图…");
  try {
    const response = await requestBackup("/api/backup");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    downloadBlob(`work-tracker-${stamp}.zip`, await response.blob());
    setBusy(false, "已发起下载，请在浏览器中确认文件已保存。");
  } catch (error) {
    setBusy(false, error.message);
  }
}

async function sendBackup(file, revision, emergency = false) {
  if (file.id) return post("local", { id: file.id, revision, emergency });
  const headers = { "Content-Type": "application/zip" };
  if (emergency) headers["X-Emergency-Restore"] = "yes";
  if (revision) headers["X-Backup-Revision"] = revision;
  const response = await requestBackup(`/api/backup/${revision ? "restore" : "preview"}`, {
    method: "POST", headers, body: file,
  });
  return response.json();
}

async function previewBackup(file) {
  if (file.size > 256 * 1024 * 1024) return setBusy(false, "备份超过 256 MiB。");
  setBusy(true, "正在检查备份…");
  try {
    const info = await sendBackup(file);
    setBusy(false, "");
    if (!$("modal-backdrop").classList.contains("hidden")) return;
    openModal(`
      <h3 id="modal-title" class="modal-title">确认恢复备份</h3>
      <div>${escapeHtml(file.name)} · ${escapeHtml(formatShortDate(info.created_at))}</div>
      <div>将用备份中的 <strong>${info.tasks} 条任务</strong>和设置替换当前${info.current_tasks === null ? "" : ` ${info.current_tasks} 条`}任务及设置，同时恢复 ${info.images} 张关联截图。</div>
      <p class="muted">请先关闭其他工作台标签页。未保存的编辑会丢失，回收站保持不变。</p>
      ${info.emergency ? `<label class="backup-warning"><input id="emergency-consent" type="checkbox" /> ${escapeHtml(info.emergency)}我同意应急恢复，仅保留原始任务与配置文件供人工修复，旧图片留在原目录。</label>`
        : '<p class="muted">恢复前会自动创建可撤回的本地快照。</p>'}
      <div class="modal-actions">
        <button class="btn btn-secondary" id="backup-cancel">取消</button>
        <button class="btn btn-danger" id="backup-confirm">覆盖并恢复</button>
      </div>`);
    $("backup-cancel").onclick = closeModal;
    if (info.emergency) {
      $("backup-confirm").disabled = true;
      $("emergency-consent").onchange = (event) => { $("backup-confirm").disabled = !event.target.checked; };
    }
    $("backup-confirm").onclick = async () => {
      const dialog = $("modal-dialog");
      dialog.setAttribute("aria-busy", "true");
      $("backup-confirm").disabled = $("backup-cancel").disabled = true;
      $("backup-confirm").textContent = "正在恢复…";
      try {
        const result = await sendBackup(file, info.revision, !!info.emergency);
        window.alert(`恢复成功。恢复前的数据已保存到 ${result.snapshot}。页面即将刷新。`);
        location.reload();
      } catch (error) {
        dialog.removeAttribute("aria-busy");
        closeModal();
        setBusy(false, error.message);
      }
    };
  } catch (error) {
    setBusy(false, error.message);
  }
}

const labels = { intraday: "日内", daily: "每日", weekly: "每周", monthly: "每月", manual: "手动", before: "恢复前" };
const limits = { intraday: [96, "份"], daily: [90, "天"], weekly: [52, "周"], monthly: [60, "个月"] };
let history = [];
let policy;

function size(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1048576).toFixed(1)} MiB`;
}

function renderHistory() {
  const type = $("backup-filter").value;
  const entries = history.filter((item) => !type || item.kind === type);
  $("backup-history").innerHTML = entries.map((item) => `
    <article class="archive-row" data-archive="${item.id}">
      <span class="archive-kind">${labels[item.kind]}</span>
      <div><strong>${escapeHtml(formatShortDate(item.created || item.modified))}</strong>
        <div class="muted">${item.tasks === null ? "无法读取" : `${item.tasks} 条任务 · ${item.images} 张截图`}</div></div>
      <span title="${escapeHtml(item.name)}">${size(item.bytes)}${item.shared ? " · 共享" : ""}</span>
      <span class="${item.error ? "backup-warning" : "archive-ok"}" title="${escapeHtml(item.error || `校验于 ${formatShortDate(item.checked * 1000)}`)}">${item.error ? "校验失败" : "已校验"}</span>
      <div class="backup-controls">
        <button class="btn btn-secondary btn-sm" data-op="restore" ${item.error ? "disabled data-invalid" : ""}>恢复</button>
        <button class="btn btn-ghost btn-sm" data-op="download">下载</button>
        ${["manual", "before"].includes(item.kind) ? '<button class="btn btn-ghost btn-sm" data-op="remove">删除</button>' : ""}
      </div>
    </article>`).join("") || '<p class="muted">暂无此类备份。</p>';
}

function renderPolicy(settings) {
  policy = settings;
  const summary = Object.entries(limits).map(([kind, [, unit]]) =>
    `${labels[kind]} ${policy[kind] ? policy[kind] + unit : "暂停"}`);
  $("backup-policy").querySelector("summary").textContent = `自动备份策略 · ${summary.join(" / ")}`;
  $("backup-policy-form").innerHTML = `
    <label>有变化时，每隔<select class="select-sm" name="minutes">
      ${[15, 30, 60, 120].map((n) => `<option ${n === policy.minutes ? "selected" : ""} value="${n}">${n} 分钟</option>`).join("")}
    </select>备份</label>
    ${Object.entries(limits).map(([kind, [max, unit]]) => `<label>${labels[kind]}保留
      <input class="input" type="number" min="0" max="${max}" required name="${kind}" value="${policy[kind]}" />${unit}</label>`).join("")}
    <button class="btn btn-secondary btn-sm">保存策略</button>
    <p class="muted">填 0 暂停对应类型及清理。服务运行时每分钟检查；日、周、月按本机自然周期计算，周一为每周起点。</p>`;
}

function present(data) {
  history = data.items;
  const bad = history.filter((item) => item.error).length;
  const health = $("backup-health");
  health.classList.toggle("backup-warning", !!data.error || bad > 0);
  health.textContent = data.error ? `自动备份异常 · ${data.error}` : bad ? `${bad} 份校验失败` :
    !Object.keys(limits).some((key) => data.policy[key]) ? "自动备份已暂停" : history.length ? "校验通过" : "等待首次备份";
  $("backup-check-time").textContent = data.next_check
    ? `下次调度检查 ${formatShortDate(data.next_check * 1000)} · 列表更新时间 ${formatShortDate(Date.now())}` : "";
  const shared = history.reduce((total, item) => total + item.bytes, 0) - data.bytes;
  const metrics = [["最近备份", history.length ? formatShortDate(history[0].created || history[0].modified) : "暂无"],
    ["本地归档", `${history.length} 份`], ["去重后大小", size(data.bytes)], ["共享节省", size(shared)]];
  $("backup-stats").innerHTML = metrics.map(([label, value]) =>
    `<div><span class="muted">${label}</span><strong>${escapeHtml(value)}</strong></div>`).join("");
  if (!policy || JSON.stringify(policy) !== JSON.stringify(data.policy)) renderPolicy(data.policy);
  renderHistory();
}

async function manage(operation, message) {
  setBusy(true, "正在处理备份…");
  try {
    const data = await operation();
    present(data || await (await requestBackup("/api/backup/history")).json());
    setBusy(false, message);
  } catch (error) {
    $("backup-health").textContent = "操作失败";
    setBusy(false, error.message);
  }
}

export function refreshScheduledBackup() {
  if ($("backup-center").getAttribute("aria-busy") !== "true") return manage(() => null, "");
}

async function post(action, body = {}) {
  const response = await requestBackup(`/api/backup/${action}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return response.json();
}

export function bindBackupControls() {
  $("backup-now").onclick = () => manage(async () => { await post("manual"); }, "已在本机创建并校验备份。");
  $("backup-download").onclick = downloadBackup;
  $("backup-refresh").onclick = refreshScheduledBackup;
  $("backup-verify").onclick = () => manage(() => post("verify"), "已重新检查所有本地备份。");
  const input = $("backup-file");
  $("backup-select").onclick = () => input.click();
  input.onchange = () => {
    const file = input.files[0];
    input.value = "";
    if (file) previewBackup(file);
  };
  $("backup-policy-form").onsubmit = (event) => {
    event.preventDefault();
    const values = Object.fromEntries([...new FormData(event.target)].map(([key, value]) => [key, Number(value)]));
    if (Object.keys(limits).some((key) => values[key] && (!policy[key] || values[key] < policy[key])) &&
        !confirm("下一次检查将清理超过新保留范围的自动备份，确定应用？")) return;
    manage(async () => { await post("policy", values); }, "策略已保存，将在下一次检查时生效。");
  };
  const filter = $("backup-filter");
  for (const [kind, name] of Object.entries(labels)) filter.add(new Option(name, kind));
  filter.onchange = renderHistory;
  $("backup-history").onclick = async (event) => {
    const button = event.target.closest("[data-op]");
    if (!button) return;
    const entry = history.find((item) => item.id === button.closest("[data-archive]").dataset.archive);
    if (!entry) return;
    if (button.dataset.op === "remove") {
      if (confirm(`确定永久删除本机备份 ${entry.name}？此操作无法撤销。`)) {
        manage(async () => { await post("remove", { id: entry.id, confirm: true }); }, "已删除所选备份。");
      }
      return;
    }
    if (button.dataset.op === "restore") return previewBackup(entry);
    setBusy(true, "正在读取归档…");
    try {
      const response = await requestBackup(`/api/backup/history/${entry.id}`);
      const blob = await response.blob();
      downloadBlob(entry.name, blob);
      setBusy(false, "已发起下载。");
    } catch (error) {
      setBusy(false, error.message);
    }
  };
}
