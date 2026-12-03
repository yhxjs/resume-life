const form = document.querySelector("form");
const address = form.elements.origin;
chrome.storage.local.get({ origin: "http://127.0.0.1:3714", mode: "floating" }).then(result => { address.value = result.origin; form.elements.mode.value = result.mode; });
form.addEventListener("submit", async event => {
  event.preventDefault();
  try {
    const url = new URL(address.value);
    if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) throw new Error("请输入本机看板的 HTTP 地址和端口");
    const mode = form.elements.mode.value;
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: mode === "side" });
    await chrome.storage.local.set({ origin: url.origin, mode });
    form.querySelector("output").value = "已保存";
  } catch (error) { form.querySelector("output").value = error.message; }
});
