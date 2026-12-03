import { normalizeContent, type ModuleData } from "./modules";
import { stripRichText } from "./rich-text";

type Field = { id?: string; key: string; label: string; value: string };
type Group = { id: string; type: string; title: string; fields: Field[] };

/** Only the text a candidate can copy or put in a form. No avatar, layout or revisions. */
export function resumeAutofillGroups(modules: ModuleData[]): Group[] {
  const groups: Group[] = [];
  for (const moduleData of modules) {
    const { type, label, content, key } = moduleData;
    const options = { stableIdPrefix: key };
    const add = (title: string, entries: [string, string, string | undefined, string?][], rowId = "") => {
      const fields = entries.flatMap(([key, label, text, id]) => {
        const value = text?.trim();
        return value ? [{ key, label, value, ...(id ? { id } : {}) }] : [];
      });
      if (fields.length) groups.push({ id: JSON.stringify([key, rowId]), type, title, fields });
    };
    if (type === "basic") {
      const b = normalizeContent(type, content, options);
      add(label, [["name", "姓名", b.name], ["phone", "手机", b.phone], ["email", "邮箱", b.email],
        ["location", "居住地", b.location], ["links", "个人链接", b.links], ["birthday", "生日", b.birthday],
        ["gender", "性别", b.gender], ["age", "年龄", b.age]]);
    } else if (type === "education") {
      for (const row of normalizeContent(type, content, options)) {
        add(row.school || label, [["school", "学校", row.school], ["field", "专业", row.field],
          ["degree", "学历", row.degree], ["start", "开始时间", row.start], ["end", "结束时间", row.end],
          ["description", "在校经历", stripRichText(row.description)]], row.id);
      }
    } else if (type === "work" || type === "projects" || type === "custom") {
      for (const row of normalizeContent(type, content, options)) {
        const entries: [string, string, string | undefined, string?][] = [];
        if ("company" in row) entries.push(["company", "公司", row.company], ["title", "职位", row.title]);
        else if ("role" in row) entries.push(["project", "项目名称", row.name], ["role", "项目角色", row.role]);
        else entries.push(["customTitle", "标题", row.title], ["subtitle", "副标题", row.subTitle]);
        entries.push(["start", "开始时间", row.start], ["end", "结束时间", row.end],
          ["description", "描述", stripRichText(row.description)]);
        for (const sub of row.subItems ?? []) entries.push(["extra", sub.label, stripRichText(sub.value), "extra:" + sub.id]);
        add(entries[0]![2] || label, entries, row.id);
      }
    } else if (type === "skills") {
      add(label, [["skills", "技能", normalizeContent(type, content, options).items.map(stripRichText).join("\n")]]);
    } else if (type === "summary") {
      add(label, [["summary", "自我评价", stripRichText(normalizeContent(type, content, options).text)]]);
    }
  }
  return groups;
}
