document.getElementById("error").textContent = new URL(location.href).searchParams.get("message") || "无法访问当前网页，请刷新后重试。";
document.getElementById("close").onclick = () => window.close();
