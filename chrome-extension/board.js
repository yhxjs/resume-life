// A capture is bound to the board tab that the extension opened.
window.addEventListener("message", async event => {
  const m = event.data;
  if (event.source !== window || event.origin !== location.origin || m?.channel !== "resume-life:capture" ||
      location.pathname !== "/applications" || m.capture !== new URL(location.href).searchParams.get("jdCapture")) return;
  let reply;
  try { reply = await chrome.runtime.sendMessage({ ...m, type: "board" }); }
  catch { reply = { error: "扩展已重新加载，请重新采集职位" }; }
  window.postMessage({ ...reply, channel: "resume-life:reply", requestId: m.requestId }, location.origin);
});
