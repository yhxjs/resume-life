import fs from "node:fs";

export const bossExperienceHtml = fs.readFileSync("src/lib/__tests__/fixtures/boss-experience.html", "utf8");
export const bossIndustryHtml = fs.readFileSync("src/lib/__tests__/fixtures/boss-industry.html", "utf8");
export const bossProjectEditHtml = fs.readFileSync("src/lib/__tests__/fixtures/boss-project-edit.html", "utf8");

// Models the saved date-picker DOM and its public click behavior, without site scripts.
export function installBossExperienceControls() {
  for (const form of document.querySelectorAll("form")) form.onsubmit = event => {
    event.preventDefault(); document.body.dataset.submitted = "true";
  };
  const industry = document.querySelector<HTMLElement>(".industry-dialog");
  if (industry) {
    for (const input of document.querySelectorAll<HTMLInputElement>(".industry-container input")) input.onclick = () => {
      industry.style.display = "block"; industry.dataset.opened = "true";
      for (const option of industry.querySelectorAll<HTMLElement>(".industry-category-item > span")) option.onclick = () => {
        if (industry.dataset.unconfirmed || option.matches('.disabled,[aria-disabled=true]')) return;
        input.value = option.textContent!.trim();
        industry.dataset.selectedCategory = option.closest(".industry-item")!.querySelector(".industry-category")!.textContent!.trim();
        if (!industry.dataset.keepOpen) industry.style.display = "none";
      };
    };
    industry.querySelector<HTMLElement>(".close")!.onclick = () => { industry.style.display = "none"; };
  }
  for (const root of document.querySelectorAll<HTMLElement>(".ui-suggest")) {
    const input = root.querySelector<HTMLInputElement>("input")!, list = root.querySelector<HTMLElement>(".ui-dropmenu-list")!;
    input.oninput = () => {
      list.replaceChildren(); list.style.display = "block";
      for (let i = 0; i < Number(root.dataset.matches ?? 1); i++) {
        const option = document.createElement("li"); option.className = "ui-dropmenu-list-item"; option.textContent = input.value;
        option.onclick = () => { input.value = option.textContent!; root.dataset.selected = "true"; list.style.display = "none"; };
        list.append(option);
      }
    };
  }
  for (const root of document.querySelectorAll<HTMLElement>(".datepicker-wrap")) {
    const input = root.querySelector<HTMLInputElement>("input")!, month = root.querySelector<HTMLElement>(".datepicker-month")!, year = root.querySelector<HTMLElement>(".datepicker-year")!;
    let selectedYear = Number(month.querySelector(".month-year-btn")!.textContent!.replace("年", "")), firstYear = 2020;
    const show = (panel?: HTMLElement) => {
      month.style.display = panel === month ? "block" : "none"; year.style.display = panel === year ? "block" : "none";
    };
    const renderMonths = () => {
      month.querySelector(".month-year-btn")!.textContent = selectedYear + "年";
      const start = root.parentElement!.querySelector<HTMLInputElement>(".datepicker-wrap input")!.value;
      const end = root === root.parentElement!.querySelector(".datepicker-wrap:last-child");
      for (const [index, cell] of [...month.querySelectorAll<HTMLElement>(".cell.month")].entries()) {
        const value = selectedYear + "-" + String(index + 1).padStart(2, "0");
        cell.classList.toggle("disabled", selectedYear > 2026 || Boolean(end && start && value < start) || root.dataset.disabledMonth === value);
      }
    };
    const renderYears = () => {
      year.querySelector(".picker-header span:nth-child(2)")!.textContent = firstYear + " - " + (firstYear + 9) + "年";
      for (const [index, cell] of [...year.querySelectorAll<HTMLElement>(".cell.year")].entries()) {
        cell.textContent = String(firstYear + index); cell.classList.toggle("disabled", firstYear + index > 2026);
      }
    };
    input.onclick = () => { renderMonths(); show(month); };
    month.querySelector<HTMLElement>(".month-year-btn")!.onclick = () => { renderYears(); show(year); };
    for (const direction of ["prev", "next"]) year.querySelector<HTMLElement>("." + direction)!.onclick = () => {
      if (root.dataset.stalled) return;
      firstYear += direction === "prev" ? -10 : 10;
      queueMicrotask(renderYears);
    };
    for (const cell of year.querySelectorAll<HTMLElement>(".cell.year")) cell.onclick = () => {
      if (cell.classList.contains("disabled")) return;
      selectedYear = Number(cell.textContent); renderMonths(); show(month);
    };
    const commit = (value: string) => {
      if (root.dataset.unconfirmed) return;
      const prefix = root.querySelector<HTMLElement>(".prefix-totoday");
      input.value = value === "至今" && prefix ? "2026-12" : value;
      if (prefix) prefix.style.display = value === "至今" ? "inline" : "none";
      root.dataset.selected = value; show();
    };
    for (const [index, cell] of [...month.querySelectorAll<HTMLElement>(".cell.month")].entries()) cell.onclick = () => {
      if (!cell.classList.contains("disabled")) commit(selectedYear + "-" + String(index + 1).padStart(2, "0"));
    };
    for (const cell of root.querySelectorAll<HTMLElement>(".totoday")) cell.onclick = () => commit("至今");
  }
}
