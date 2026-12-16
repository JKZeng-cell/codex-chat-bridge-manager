export function setupStartupSettings({ $, bridge = globalThis.desktopSettings, showToast = () => {} }) {
  const input = $("startup-enabled");
  const message = $("startup-status");
  const row = $("startup-row");
  let current = null;
  let busy = false;
  let revision = 0;
  function render(value) {
    current = value;
    input.checked = value?.enabled === true;
    input.disabled = busy || !value?.supported;
    row.setAttribute("aria-busy", String(busy));
    message.classList.toggle("startup-warning", value?.blockedBySystem === true);
    if (busy) message.textContent = "正在保存…";
    else if (!value) message.textContent = "无法读取启动设置，请重新检测。";
    else if (!value.supported) message.textContent = value.reason || "请在 Windows 桌面应用中设置，浏览器版不支持。";
    else if (value.blockedBySystem) message.textContent = "已被 Windows 禁用，可重新开启；若仍未生效，请检查系统的“启动应用”设置。";
    else message.textContent = (value.enabled ? "已开启，登录 Windows 后在托盘后台运行。" : "未开启，不会随 Windows 自动启动。") + (value.portable ? " 免安装版更换位置后，请重新开启。" : "");
  }
  async function refresh() {
    if (busy) return;
    const token = ++revision;
    input.disabled = true;
    if (!bridge?.getStartup || !bridge?.setStartup) {
      render({ supported: false });
      return;
    }
    try {
      const value = await bridge.getStartup();
      if (token === revision) render(value);
    } catch {
      if (token === revision) render(null);
    }
  }
  input.addEventListener("change", async () => {
    if (busy || !current?.supported) return;
    const requested = input.checked;
    const previous = current;
    ++revision;
    busy = true;
    render({ ...previous, enabled: requested });
    try {
      const value = await bridge.setStartup(requested);
      busy = false;
      render(value);
      if (value.enabled !== requested) showToast("设置尚未生效，请检查 Windows 启动应用权限", true);
      else showToast(requested ? "已开启开机自启动" : "已关闭开机自启动");
    } catch {
      busy = false;
      render(previous);
      showToast("启动设置保存失败，请重新检测后重试", true);
      await refresh();
    }
  });
  $("refresh-startup").addEventListener("click", () => { void refresh(); });
  void refresh();
  return { refresh };
}
