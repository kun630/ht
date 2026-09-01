import json
import sys
import os


def json_to_md(data):
    lines = []

    lines.append(f"# {data['title']}")
    lines.append("")
    lines.append("## 相关UI")
    lines.append("")
    lines.append("### UI操作序列")
    lines.append("")
    lines.append(" -> ".join(data["ui_sequence"]))
    lines.append("")
    lines.append("### 相关UI及文件路径")

    related_pages = data.get("related_ui_pages", [])
    if not related_pages:
        lines.append("")
        lines.append("None")
    else:
        lines.append("")
        lines.append("| 页面 | 绝对文件路径 |")
        lines.append("|------|-------------|")
        for p in related_pages:
            lines.append(f"| {p['page']} | {p['path']} |")

    lines.append("")
    lines.append("## 相关数据")
    lines.append("")
    lines.append("### 数据库表")
    lines.append("")

    for table in data.get("database_tables", []):
        lines.append(f"**表名：{table['name']}** ({table['db_file']})")
        lines.append("")
        lines.append("| 字段 | 类型 | 主键 | 约束   |")
        lines.append("|------|------|------|------|")
        for f in table["fields"]:
            pk = f.get("pk", "") or ""
            constraint = f.get("constraint", "") or ""
            lines.append(f"| {f['field']} | {f['type']} | {pk} | {constraint} |")
        lines.append("")

    lines.append("### Preferences相关键")
    lines.append("")

    prefs = data.get("preferences_keys", [])
    if not prefs:
        lines.append("None")
    else:
        lines.append("| 文件 | key | 类型 |")
        lines.append("|------|-----|------|")
        for p in prefs:
            lines.append(f"| {p['file']} | {p['key']} | {p['type']} |")

    lines.append("")
    lines.append("### 相关数据实体及文件路径")
    lines.append("")

    entities = data.get("data_entities", [])
    if not entities:
        lines.append("None")
    else:
        lines.append("| 数据实体 | 文件路径  |")
        lines.append("|---------|----------|")
        for e in entities:
            lines.append(f"| {e['entity']} | {e['path']} |")

    lines.append("")
    lines.append("## 实现当前UI所生成代码的归属模块")
    lines.append("")

    modules = data.get("code_modules", [])
    if not modules:
        lines.append("None")
    else:
        lines.append("| 逻辑模块名字  | 绝对文件路径  |")
        lines.append("|--------------|--------------|")
        for m in modules:
            lines.append(f"| {m['module_name']} | {m['path']}  |")

    lines.append("")
    return "\n".join(lines)


def _is_separator(line):
    stripped = line.strip()
    if not stripped.startswith("|") or not stripped.endswith("|"):
        return False
    cells = stripped[1:-1].split("|")
    return all(c.strip().replace("-", "").replace(" ", "") == "" for c in cells)


def _skip_blank(lines, idx):
    while idx < len(lines) and lines[idx].strip() == "":
        idx += 1
    return idx


def _parse_row(line):
    stripped = line.strip()
    if not stripped.startswith("|"):
        return None
    inner = stripped[1:]
    if inner.endswith("|"):
        inner = inner[:-1]
    parts = [p.strip() for p in inner.split("|")]
    return parts


def _parse_table_rows(lines, idx):
    idx = _skip_blank(lines, idx)
    rows = []
    if idx < len(lines) and lines[idx].strip().startswith("|"):
        idx += 1
    if idx < len(lines) and _is_separator(lines[idx]):
        idx += 1
    while idx < len(lines) and lines[idx].strip().startswith("|") and not _is_separator(lines[idx]):
        row = _parse_row(lines[idx])
        if row is not None:
            rows.append(row)
        idx += 1
    idx = _skip_blank(lines, idx)
    return rows, idx


def md_to_json(md_text):
    lines = md_text.strip().split("\n")
    data = {}

    data["title"] = lines[0].lstrip("# ").strip()

    idx = 1
    while idx < len(lines):
        line = lines[idx].strip()

        if line == "### UI操作序列":
            idx = _skip_blank(lines, idx + 1)
            if idx < len(lines):
                data["ui_sequence"] = lines[idx].split(" -> ")
            idx += 1
        elif line == "### 相关UI及文件路径":
            idx = _skip_blank(lines, idx + 1)
            if idx < len(lines) and lines[idx].strip() == "None":
                data["related_ui_pages"] = []
                idx += 1
            elif idx < len(lines) and lines[idx].strip().startswith("|"):
                rows, idx = _parse_table_rows(lines, idx)
                data["related_ui_pages"] = [{"page": r[0], "path": r[1]} for r in rows if len(r) >= 2]
            else:
                data["related_ui_pages"] = []
        elif line.startswith("**表名："):
            name = line.split("：")[1].split("**")[0].strip()
            db_file = line.split("(")[1].split(")")[0].strip()
            rows, idx = _parse_table_rows(lines, idx + 1)
            fields = []
            for r in rows:
                if len(r) >= 4:
                    fields.append({
                        "field": r[0],
                        "type": r[1],
                        "pk": r[2] if r[2] else "",
                        "constraint": r[3] if r[3] else ""
                    })
            if "database_tables" not in data:
                data["database_tables"] = []
            data["database_tables"].append({"name": name, "db_file": db_file, "fields": fields})
        elif line == "### Preferences相关键":
            idx = _skip_blank(lines, idx + 1)
            if idx < len(lines) and lines[idx].strip() == "None":
                data["preferences_keys"] = []
                idx += 1
            elif idx < len(lines) and lines[idx].strip().startswith("|"):
                rows, idx = _parse_table_rows(lines, idx)
                data["preferences_keys"] = [{"file": r[0], "key": r[1], "type": r[2]} for r in rows if len(r) >= 3]
            else:
                data["preferences_keys"] = []
        elif line == "### 相关数据实体及文件路径":
            idx = _skip_blank(lines, idx + 1)
            if idx < len(lines) and lines[idx].strip() == "None":
                data["data_entities"] = []
                idx += 1
            elif idx < len(lines) and lines[idx].strip().startswith("|"):
                rows, idx = _parse_table_rows(lines, idx)
                data["data_entities"] = [{"entity": r[0], "path": r[1]} for r in rows if len(r) >= 2]
            else:
                data["data_entities"] = []
        elif line == "## 实现当前UI所生成代码的归属模块":
            idx = _skip_blank(lines, idx + 1)
            if idx < len(lines) and lines[idx].strip() == "None":
                data["code_modules"] = []
                idx += 1
            elif idx < len(lines) and lines[idx].strip().startswith("|"):
                rows, idx = _parse_table_rows(lines, idx)
                data["code_modules"] = [{"module_name": r[0], "path": r[1]} for r in rows if len(r) >= 2]
            else:
                data["code_modules"] = []
        else:
            idx += 1

    return data


def convert_file(input_path, output_path, direction):
    with open(input_path, "r", encoding="utf-8") as f:
        content = f.read()

    if direction == "json2md":
        data = json.loads(content)
        md_text = json_to_md(data)
        with open(output_path, "w", encoding="utf-8") as f:
            f.write(md_text)
        print(f"Converted {input_path} -> {output_path}")
    elif direction == "md2json":
        data = md_to_json(content)
        json_text = json.dumps(data, ensure_ascii=False, indent=2)
        with open(output_path, "w", encoding="utf-8") as f:
            f.write(json_text)
        print(f"Converted {input_path} -> {output_path}")
    else:
        print(f"Unknown direction: {direction}. Use 'json2md' or 'md2json'.")
        sys.exit(1)


def main():
    if len(sys.argv) < 4:
        print("Usage: python ui_design_md.py <input_path> <output_path> <direction>")
        print("  direction: json2md | md2json")
        print("Example: python ui_design_md.py UI_DESIGN_3.json UI_DESIGN_3.md json2md")
        sys.exit(1)

    input_path = sys.argv[1]
    output_path = sys.argv[2]
    direction = sys.argv[3]
    convert_file(input_path, output_path, direction)


if __name__ == "__main__":
    main()