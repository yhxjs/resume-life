async function connect() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const response = await chrome.runtime.sendMessage({ type: "side", tabId: tab.id });
    if (response?.error) throw new Error(response.error);
    location.replace("panel.html?tabId=" + tab.id + "#" + response.value.ticket);
  } catch { document.getElementById("status").textContent = "请在目标职位网页点击工具栏的扩展图标，再连接当前网页。"; }
}
document.getElementById("connect").onclick = connect;
void connect();
