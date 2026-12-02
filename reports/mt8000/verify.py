"""Cross-check this MT8000 binary against the EasyBuilder Pro decoder's output."""

import argparse
import csv
import hashlib
import io
import json
import re
import struct
import tempfile
import zipfile
from pathlib import Path


RAW_FILES = (
    "00-格式说明.md", "08-统计.json", "10-画面.tsv", "11-文字对象.tsv",
    "12-报警事件.tsv", "13-文字库.tsv", "HMI解码报告.md",
)
NUMBER = re.compile(r"^(\d+)\s*[-－]")
CATEGORY = re.compile(r"\bCat\.\s*(\d+)\s*/\s*\[([^\]]+)\]", re.I)
COVER = re.compile(
    r"([12]#[新旧])保护盖料仓[^；;\n]*[；;]\s*请检查"
    r"([12]#[新旧])保护盖有料检测(\d+)\s+(X\d+)"
)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def marker(data, name):
    require(data.count(name) == 1, f"Expected one section marker {name!r}")
    return data.index(name)


def windows_and_labels(data):
    pos = marker(data, b"WINAME") + len(b"WINAME")
    count = struct.unpack_from("<H", data, pos)[0]
    pos += 2
    windows = []
    for _ in range(count):
        number, field = struct.unpack_from("<H60s", data, pos)
        windows.append((number, field.split(b"\0", 1)[0].decode(), pos))
        pos += 62
    require(len({row[0] for row in windows}) == count, "Duplicate window ID")
    require(pos == marker(data, b"LABE_LIB"), "Window directory end differs from LABE_LIB")

    pos += len(b"LABE_LIB")
    count = struct.unpack_from("<H", data, pos)[0]
    pos += 2
    labels = []
    for _ in range(count):
        start = pos
        lengths = struct.unpack_from("3B", data, pos)
        pos += 3
        fields = []
        for length in lengths:
            require(pos + length <= len(data), "Truncated label")
            fields.append(data[pos:pos + length].decode())
            pos += length
        labels.append((*fields, start, *lengths))
    require(pos == marker(data, b"ENHANCEDTAGS_L32"), "Unexpected label table end")
    return windows, labels


def first_tag_group(data):
    base = marker(data, b"TAG_DATA")
    require(data[base + 10:base + 12] == b"TG", "Missing TG signature")
    end = base + 16 + struct.unpack_from("<I", data, base + 12)[0]
    require(end <= len(data), "Truncated TG section")
    count = struct.unpack_from("<I", data, base + 21)[0]
    pos = base + 25
    tags = []
    for _ in range(count):
        length = struct.unpack_from("<H", data, pos)[0]
        start = pos + 2
        pos = start + length + 9
        require(pos <= end, "Tag crosses TG section boundary")
        name = data[start:start + length].decode("ascii")
        require(name.startswith("Application."), "Unexpected first-group tag structure")
        tags.append((name, start))
    require(len({name for name, _ in tags}) == count, "Duplicate first-group tag name")
    return tags


def event_text_block(data):
    start = marker(data, b"HANDLE") + 8
    header = b"EVENT_LOG\0\x01"
    event_marker = marker(data, header)
    count_pos = event_marker + len(header)
    count = struct.unpack_from("<I", data, count_pos)[0]
    require(data.startswith(b"DATA_LOG", count_pos + 4), "Unexpected EVENT_LOG header")

    # In this sample, two physically contiguous runs have zero text metrics.
    # Select the run independently corroborated by the EVENT_LOG header count.
    runs = []
    last_end = -1
    for match in re.compile(b"HA\x04\x01\x00").finditer(data, start, event_marker):
        pos = match.start()
        if data[pos + 5:pos + 13] != bytes(8) or pos + 26 >= event_marker:
            continue
        length = struct.unpack_from("<I", data, pos + 19)[0]
        end = pos + 26 + length
        if not length or end >= event_marker or data[end] != 0:
            continue
        try:
            value = data[pos + 26:end].decode()
        except UnicodeDecodeError:
            continue
        if not value.strip() or "\0" in value:
            continue
        if pos != last_end:
            runs.append([])
        runs[-1].append((pos, value))
        last_end = end + 1
    matching = [run for run in runs if len(run) == count]
    require(len(matching) == 1, "Cannot identify a unique event text block with the declared count")
    return count_pos, matching[0]


def audit_events(data, events, objects):
    candidates = {obj["off"]: obj for obj in objects if obj["type"] == 0x0401}
    block_offsets = {pos for pos, _ in events}
    rows, reviews = [], []
    for pos, text in events:
        require(pos in candidates and any(r["text"] == text for r in candidates[pos]["recs"]),
                f"Event text mismatch at {hex(pos)}")
        number = NUMBER.match(text)
        category = CATEGORY.search(text)
        number = number[1] if number else ""
        cat, label = category.groups() if category else ("", "")
        rows.append((hex(pos), number, cat, label, text))
        if number and not category:
            reviews.append((number, hex(pos), "编号报警缺分类字段", "", "", text))
        cover = COVER.search(text)
        if cover and cover[1] != cover[2]:
            expected = f"{cover[4]}  {cover[2]}保护盖有料检测{cover[3]}"
            independent = data.find(expected.encode())
            reviews.append((number, hex(pos), "料仓与排查传感器名称不一致", cover[4],
                            hex(independent) if independent >= 0 else "", text))
    outside = [(hex(pos), r["text"]) for pos, obj in candidates.items()
               if pos not in block_offsets for r in obj["recs"]]
    return rows, outside, reviews


def write_csv(archive, name, header, rows):
    stream = io.StringIO(newline="")
    writer = csv.writer(stream)
    writer.writerow(header)
    writer.writerows(rows)
    archive.writestr("核验/" + name + ".csv", stream.getvalue().encode("utf-8-sig"))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("project", type=Path)
    parser.add_argument("dsh_output", type=Path)
    parser.add_argument("archive", type=Path)
    args = parser.parse_args()
    data = args.project.read_bytes()
    stats = json.loads((args.dsh_output / "08-统计.json").read_text(encoding="utf-8"))
    require(data.startswith(b"MT8000Series"), "Unexpected file signature")
    require(stats["source"]["exob"]["size"] == len(data), "DSH input size mismatch")
    objects = stats["objects"]
    for obj in objects:
        require(data.startswith(b"HA" + obj["type"].to_bytes(2, "big"), obj["off"]),
                f"Object header mismatch at {hex(obj['off'])}")
        for record in obj["recs"]:
            require(data.startswith(record["text"].encode(), record["at"]),
                    f"Text mismatch at {hex(record['at'])}")

    windows, labels = windows_and_labels(data)
    tags = first_tag_group(data)
    count_pos, events = event_text_block(data)
    event_rows, outside, reviews = audit_events(data, events, objects)
    dsh_labels = [(r["name"], r["s1"], r["s2"]) for r in stats["library"]]
    require(dsh_labels == [row[:3] for row in labels[:len(dsh_labels)]], "DSH label prefix differs")
    dsh_texts = [o for o in objects if o["type"] != 0x0401]
    last_pos, last_text = events[-1]
    first_omitted = None
    if len(dsh_labels) < len(labels):
        name, _, _, pos, _, size1, size2 = labels[len(dsh_labels)]
        first_omitted = {"name": name, "offset": hex(pos), "state_sizes": [size1, size2]}
    summary = {
        "source_sha256": hashlib.sha256(data).hexdigest(), "dsh_counts": stats["counts"],
        "checked_dsh_text_records": sum(len(o["recs"]) for o in objects),
        "windows": len(windows), "distinct_window_names": len({w[1] for w in windows}),
        "raw_0x1408_signatures": data.count(b"HA\x14\x08"),
        "dsh_text_objects_before_first_screen": sum(o["screen"] == "（首屏之前）" for o in dsh_texts),
        "step_windows": [(n, name) for n, name, _ in windows if "步序" in name],
        "labels": len(labels), "first_omitted_label": first_omitted,
        "first_group_tag_names": len(tags), "first_group_step_tags": [n for n, _ in tags if "step" in n.lower()],
        "event_count_field_offset": hex(count_pos), "event_block_records": len(events),
        "event_block_start": hex(events[0][0]), "event_block_end_exclusive": hex(last_pos + 27 + len(last_text.encode())),
        "numbered_event_texts": sum(bool(r[1]) for r in event_rows),
        "numbered_and_categorized": sum(bool(r[1] and r[2]) for r in event_rows),
        "candidate_objects_outside_event_block": len({r[0] for r in outside}),
        "alarms_flagged_for_text_review": [r[0] for r in reviews],
        "export_rows": {},
    }
    for name, records in (("11-文字对象.tsv", sum(len(o["recs"]) for o in dsh_texts)),
                          ("12-报警事件.tsv", sum(len(o["recs"]) for o in objects if o["type"] == 0x0401))):
        physical = len((args.dsh_output / name).read_text(encoding="utf-8").splitlines()) - 1
        summary["export_rows"][name] = {"logical_records": records, "physical_lines_excluding_header": physical}

    args.archive.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.archive.parent) as temp:
        archive_path = Path(temp) / "evidence.zip"
        with zipfile.ZipFile(archive_path, "w", zipfile.ZIP_DEFLATED) as archive:
            for name in RAW_FILES:
                archive.write(args.dsh_output / name, "DSH原始输出/" + name)
            archive.writestr("核验/摘要.json", json.dumps(summary, ensure_ascii=False, indent=2) + "\n")
            write_csv(archive, "窗口", ["编号", "名称", "记录偏移"], ((n, t, hex(o)) for n, t, o in windows))
            write_csv(archive, "文字库", ["名称", "状态1", "状态2", "记录偏移", "名称字节", "状态1字节", "状态2字节"],
                      ((n, a, b, hex(p), *sizes) for n, a, b, p, *sizes in labels))
            write_csv(archive, "PLC标签首组", ["完整名称", "名称偏移"], ((n, hex(p)) for n, p in tags))
            write_csv(archive, "事件块文本", ["对象偏移", "编号", "分类码", "类别", "文本"], event_rows)
            write_csv(archive, "事件块外的报警候选", ["对象偏移", "文本"], outside)
            write_csv(archive, "需复核的报警原文", ["编号", "对象偏移", "复核项", "I/O文字", "另一处I/O文字偏移", "报警原文"], reviews)
        archive_path.replace(args.archive)
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
