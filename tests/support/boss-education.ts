import fs from "node:fs";

export const bossEducationHtml = fs.readFileSync("src/lib/__tests__/fixtures/boss-education.html", "utf8");

// Models the saved controls locally; never loads BOSS scripts or submits a resume.
export function installBossEducationControls() {
  document.querySelector("form")!.onsubmit = event => { event.preventDefault(); document.body.dataset.submitted = "true"; };
  document.querySelector<HTMLAnchorElement>(".item-primary .link-edit")!.onclick = () => {
    document.getElementById("education")!.classList.add("resume-education");
    document.querySelector<HTMLElement>(".item-primary")!.style.display = "none";
    document.querySelector<HTMLElement>(".item-form")!.hidden = false;
  };
  for (const root of document.querySelectorAll<HTMLElement>(".scope-select")) {
    const popup = root.querySelector<HTMLElement>(".ui-select-dropdown")!;
    root.querySelector<HTMLElement>(".ui-select-selection")!.onclick = () => { popup.style.display = "block"; };
    for (const option of root.querySelectorAll<HTMLElement>(".ui-select-item")) option.onclick = () => {
      root.querySelector(".ui-select-selected-value")!.textContent = option.textContent;
      root.querySelector<HTMLInputElement>("input")!.value = option.textContent!;
      popup.style.display = "none";
    };
  }
  const degree = document.querySelector<HTMLElement>(".ui-cascader")!, popup = degree.querySelector<HTMLElement>(".ui-select-dropdown")!;
  degree.querySelector<HTMLInputElement>("input[type=text]")!.onclick = () => { popup.style.display = "block"; };
  let parent = "";
  const lists = degree.querySelectorAll(".ui-dropdown-list");
  for (const option of lists[0]!.querySelectorAll<HTMLElement>("li")) option.onclick = () => {
    parent = option.textContent!;
    if (!option.classList.contains("ui-select-item-arrow")) {
      degree.querySelector(".ui-cascader-label")!.textContent = parent; popup.style.display = "none";
    }
  };
  for (const option of lists[1]!.querySelectorAll<HTMLElement>("li")) option.onclick = () => {
    degree.querySelector(".ui-cascader-label")!.textContent = parent + " / " + option.textContent; popup.style.display = "none";
  };
  for (const root of document.querySelectorAll<HTMLElement>(".ui-suggest")) {
    const input = root.querySelector<HTMLInputElement>("input")!, list = root.querySelector<HTMLElement>(".ui-dropmenu-list")!;
    const populate = () => {
      list.replaceChildren(); list.style.display = document.activeElement === input ? "block" : "none";
      for (let i = 0; i < Number(root.dataset.matches ?? 1); i++) {
        const option = document.createElement("li"); option.className = "ui-dropmenu-list-item";
        const label = document.createElement("span"); label.className = "school-suggest-text"; label.textContent = input.value;
        option.append(label);
        if (root.classList.contains("school-name-select")) { const badge = document.createElement("span"); badge.textContent = "院校标签"; option.append(badge); }
        option.onclick = () => { input.value = label.textContent!; root.dataset.selected = "true"; list.style.display = "none"; };
        list.append(option);
      }
    };
    input.oninput = () => {
      if (root.dataset.deferred) { root.dataset.queried = "true"; Reflect.set(root, "showCandidates", populate); }
      else populate();
    };
  }
}
