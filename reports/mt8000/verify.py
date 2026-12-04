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
from collections import Counter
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


def audit_current(data, stats, windows, labels, tags, events):
    """Validate the declared sizes and every exported reference against this fixture."""
    counts = stats["counts"]
    expanded = stats["evidence"].get("screenText") == "control-handle"
    require(stats["source"]["exob"]["sha256"] == hashlib.sha256(data).hexdigest(), "DSH SHA-256 mismatch")
    require(stats["evidence"]["events"] == "EL+EVENT_LOG" and not stats["evidence"]["warnings"], "Unverified sections")
    require([(s["id"], s["name"], s["off"]) for s in stats["screens"]] == windows, "Incomplete window directory")
    require([(l["name"], l["s1"], l["s2"], l["off"]) for l in stats["library"]] == [r[:4] for r in labels],
            "Incomplete label library")
    u16 = lambda p: struct.unpack_from("<H", data, p)[0]
    u32 = lambda p: struct.unpack_from("<I", data, p)[0]
    tag_types = [u32(off + len(name.encode())) for name, off in tags]
    require([(t["index"], t["name"], t["off"], t["typeCode"]) for t in stats["tags"]] ==
            [(i, name, off, tag_types[i]) for i, (name, off) in enumerate(tags)], "Incomplete tag dictionary")
    device = data[marker(data, b"TAG_DATA") + 16]
    handle_base = marker(data, b"HANDLE")
    pos = handle_base + 8
    handles = []
    expected_text = {}
    for _ in range(u16(handle_base + 6)):
        require(data.startswith(b"HA", pos), "Invalid handle boundary")
        handles.append(pos)
        kind, states = data[pos + 2], u16(pos + 3)
        pos += 5
        if kind in (4, 20):
            for state in range(states):
                at = pos + 21
                end = at + u16(pos + 14)
                require(data[end] == 0, "Text state terminator mismatch")
                value = data[at:end].decode()
                if value.strip() and not re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", value):
                    expected_text.setdefault(handles[-1], []).append((state, data[pos + 12], at, value))
                pos = end + 1
        else:
            pos += {1: 4, 7: 8, 23: 40}[kind] * states
    require(data[pos:marker(data, b"EVENT_LOG\0\x01")] in (b"ME\x09\x00", b"\x00ME\x09\x00"), "HANDLE end mismatch")

    starts = [m.start() for m in re.finditer(b"WINDOW", data[:handle_base])
              if m.start() + 12 + u32(m.start() + 6) == handle_base]
    require(len(starts) == 1, "Cannot identify the counted WINDOW section")
    start = starts[0]
    pos = start + 12
    fields = {"NE": (19, 82), "BL": (15, 36), "TS": (15, 36, 57), "WL": (15, 75), "EL": (28,)}
    with_layout = "inspection" in stats
    extra_fields = {
        "MS": ((145,), (15, 36)), "MV": ((115,), (15,)), "SW": ((137,), (15,)),
        "OL": ((179,), (15, 36)), "BG": ((185,), (15,)),
        "AE": ((133, 134, 135, 136), (19, 61)), "WC": ((41, 42, 53, 54), (16,)),
    }

    def combo_fields(pos, size):
        end = pos + size + 2
        anchor = None
        if size >= 55 and data[pos + 17] == 0:
            anchor = 24
        elif size >= 98 and data[pos + 17] == 2 and u16(pos + 18) == 6:
            anchor = 45
        prefix = [17] if anchor == 45 else []
        if anchor is None or data[pos + anchor + 2] not in (0, 1):
            return prefix, {}
        cursor = pos + anchor + (33 if data[pos + anchor + 2] else 11)
        actions = {}
        def take(fmt):
            nonlocal cursor
            size = struct.calcsize(fmt)
            if cursor + size > end:
                raise ValueError("CB field extends past record")
            result = struct.unpack_from(fmt, data, cursor)
            cursor += size
            return result
        try:
            phases, = take("<H")
            if not 1 <= phases <= 3:
                return prefix, {}
            for phase in range(phases):
                for _ in range(take("<I")[0]):
                    for _ in range(take("<I")[0]):
                        for _ in range(take("<I")[0]):
                            op, version, length = take("<HHI")
                            if version != 10 or cursor + length > end:
                                return prefix, {}
                            if op in (100, 101, 102) and length == 23 and u16(cursor) == 1:
                                actions[cursor + 2 - pos] = (op, phase)
                            cursor += length
            footer, = take("<I")
            if cursor + footer != end:
                return prefix, {}
        except ValueError:
            return prefix, {}
        return prefix + list(actions), actions

    controls = iter(stats["controls"])
    runtime = []
    owners = {}
    owner_types = {}
    new_display_refs = []
    event_links = []
    step_refs = {}
    binding_count = 0
    for _ in range(u16(start + 10)):
        require(data.startswith(b"WI", pos), "Invalid WI record")
        wid, width, height, count = struct.unpack_from("<4H", data, pos + 2)
        runtime.append((wid, width, height, count, pos))
        pos += 20
        for ordinal in range(count):
            c = next(controls)
            typ = data[pos:pos + 2].decode("ascii")
            size = u16(pos + 2)
            end = pos + size + 2
            require(end <= handle_base and (c["windowId"], c["ordinal"], c["off"], c["type"], c["size"]) ==
                    (wid, ordinal, pos, typ, size), f"Window control mismatch at {hex(pos)}")
            pointer = None
            if typ in ("EL", "TX"):
                pointer = pos + (113 if typ == "EL" else 15)
            elif expanded:
                pointer = c.get("textRefOff")
            if pointer is not None:
                require(isinstance(pointer, int) and pos + 4 <= pointer and pointer + 2 <= end,
                        f"Text pointer crosses record at {hex(pos)}")
                index = u16(pointer)
                require(index < len(handles) and c.get("textRefOff") == pointer and c.get("textHandle") == index,
                        f"Text handle mismatch at {hex(pos)}")
                handle_off = handles[index]
                require(data[handle_off + 2] in (4, 20), "Referenced handle is not text")
                if expanded:
                    require(c.get("textUse") == ("event" if typ == "EL" else "display"), "Incorrect text use")
                if typ == "EL":
                    event_links.append((pos, pointer, index, handle_off, wid))
                else:
                    owners.setdefault(index, set()).add(wid)
                    owner_types.setdefault(index, set()).add(typ)
                    if typ != "TX" and handle_off in expected_text:
                        new_display_refs.append((index, wid, ordinal, typ, pos, pointer, handle_off))
            elif expanded:
                require(c.get("textHandle") is None and c.get("textUse") is None, "Display use has no source field")
            refs = []
            supported = fields.get(typ, ())
            actions = {}
            if with_layout and typ in extra_fields and size in extra_fields[typ][0]:
                supported = extra_fields[typ][1]
            if with_layout and typ == "CB":
                supported, actions = combo_fields(pos, size)
            if "conditionalTextRecords" in stats.get("inspection", {}) and typ == "TX" and size == 41 and u32(pos+17) == 2 and data[pos+21] in (3,11):
                supported = [22]
            for field in supported:
                a = pos + field
                if a + 11 > end or data[a] != device or u16(a + 1) != 6:
                    continue
                index = u32(a + 3)
                if index < len(tags) and u32(a + 7) == tag_types[index]:
                    refs.append((field, a + 3, index))
                    if wid in (113, 1203, 1204) and typ == "NE":
                        key = (wid, tags[index][0])
                        step_refs[key] = step_refs.get(key, 0) + 1
            require([(r["field"], r["off"], r["index"]) for r in c.get("tagRefs", [])] == refs,
                    f"Control tag reference mismatch at {hex(pos)}")
            for ref in c.get("tagRefs", []):
                if ref["field"] in actions:
                    require((ref.get("opcode"), ref.get("phase")) == actions[ref["field"]], "CB action mismatch")
            binding_count += len(refs)
            pos = end
    require(pos == handle_base and next(controls, None) is None, "Window controls do not exhaust WINDOW")
    require([(w["id"], w["width"], w["height"], w["controlCount"], w["off"]) for w in stats["runtimeWindows"]]
            == runtime, "Runtime window list differs")
    require([(e["controlOff"], e["textRefOff"], e["handle"], e["off"], e["windowId"]) for e in stats["events"]]
            == event_links, "EL evidence differs")
    require([e[3] for e in event_links] == [p for p, _ in events], "Event handles differ from physical event block")
    actual_text = {o["off"]: [(r["state"], r["lang"], r["at"], r["text"]) for r in o["recs"]]
                   for o in stats["objects"]}
    require(actual_text == expected_text, "Decoded text state sequence differs from HANDLE")
    event_offsets = {p for p, _ in events}
    assigned = 0
    for obj in stats["objects"]:
        i = obj["handle"]
        require(handles[i] == obj["off"] and set(obj["windowIds"]) == owners.get(i, set()), "Text ownership mismatch")
        require(obj["role"] == ("event" if handles[i] in event_offsets else "text"), "Incorrect text role")
        if expanded:
            require(obj.get("screenSource") == ("+".join(sorted(owner_types.get(i, ()))) or None),
                    "Incorrect ownership evidence")
        assigned += bool(obj["windowIds"])
    expected_counts = {"screens": len(windows), "events": len(events), "eventCandidates": 0, "library": len(labels),
                       "plcTags": len(tags), "controlRecords": sum(r[3] for r in runtime),
                       "tagBindings": binding_count, "screenTextObjects": assigned, "textObjects": len(expected_text),
                       "unassignedTextObjects": sum(off not in event_offsets and not owners.get(i)
                                                    for i, off in enumerate(handles) if off in expected_text)}
    window_counts = Counter(wid for i, ids in owners.items() if handles[i] in expected_text for wid in ids)
    require(all(s["textObjects"] == window_counts[s["id"]] for s in stats["screens"]), "Window text count mismatch")
    if expanded:
        expected_counts["nonEventTextObjects"] = len(expected_text.keys() - event_offsets)
        # Frozen from the pre-upgrade independent field audit, sorted by handle.
        # Bind the control identity, field offset and exact target in each of 3,544 rows.
        canonical = "".join(",".join(map(str, row)) + "\n" for row in sorted(new_display_refs)).encode("ascii")
        require(len(new_display_refs) == 3544 and hashlib.sha256(canonical).hexdigest() ==
                "e8bba97d9fe4d3983d721a3c3f8757e286b63e45d0f8f7e41b631a6aa97de12d",
                "Display references differ from the independent MT8000 audit")
        require([o["handle"] for o in stats["objects"] if o["role"] == "text" and not o["windowIds"]]
                == [0, 1, 2, 3, 4], "Unexpected unresolved text handles")
    require(all(counts[k] == v for k, v in expected_counts.items()), "Summary counts differ from binary")
    expected_steps = {
        (113, "Application.MachineOpen.HMI_EQ.Init_Steps"): 30,
        (113, "Application.CATL.SeqenceMonitor[0].TimeDone"): 1,
        (113, "Application.CATL.SeqenceMonitor[0].TimeActive"): 1,
        (1203, "Application.MachineOpen.HMI_EQ.Process_steps"): 41,
        (1204, "Application.MachineOpen.HMI_EQ.Process_steps"): 12,
    }
    require(step_refs == expected_steps, "Step diagnosis window bindings changed")
    step_bindings = [{"window": w, "base_tag": t, "numeric_controls": n} for (w, t), n in sorted(step_refs.items())]
    return step_bindings, handles


def check_exports(directory, stats, handles):
    """Read the TSVs with independent quoting and escaping rules and compare their values."""
    decode = {"\\": "\\", "r": "\r", "n": "\n", "t": "\t"}
    def rows(name):
        raw = (directory / name).read_bytes()
        require(raw.endswith(b"\n") and b"\r" not in raw, f"Invalid physical rows in {name}")
        physical = raw.count(b"\n") - 1
        reader = csv.reader(io.StringIO(raw.decode(), newline=""), delimiter="\t", strict=True)
        width = len(next(reader))
        records = []
        for row in reader:
            require(len(row) == width, f"Column count differs in {name}")
            records.append([re.sub(r"\\([\\rnt])", lambda m: decode[m[1]], field) for field in row])
        require(len(records) == physical, f"Physical line count differs in {name}")
        return records

    result = {}
    def compare(name, expected, select):
        actual = rows(name)
        require([select(r) for r in actual] == list(expected), f"TSV content mismatch in {name}")
        result[name] = {"logical_records": len(actual), "physical_lines_excluding_header": len(actual)}

    objects = stats["objects"]
    by_off = {o["off"]: o for o in objects}
    compare("10-画面.tsv", ((w["id"], w["name"], w["off"]) for w in stats["screens"]),
            lambda r: (int(r[1]), r[0], int(r[3], 16)))
    compare("11-文字对象.tsv", ((r["text"], r["at"], o["handle"], tuple(o["windowIds"]),
            o.get("screenSource") or ("TX" if o["windowIds"] else "待确认")) for o in objects
            if o["role"] == "text" or o["windowIds"] for r in o["recs"]),
            lambda r: (r[3], int(r[12], 16), int(r[10]), tuple(map(int, filter(None, r[9].split(",")))), r[13]))
    def alarm_row(event, record):
        value = record["text"]
        number = NUMBER.match(value)
        category = CATEGORY.search(value)
        return (event["off"], value, event["controlOff"], number[1] if number else "",
                *(category.groups() if category else ("", "")))
    compare("12-报警事件.tsv", (alarm_row(e, r) for e in stats["events"] for r in by_off[e["off"]]["recs"]),
            lambda r: (int(r[0], 16), r[2], int(r[3], 16), *r[5:8]))
    compare("13-文字库.tsv", ((l["name"], l["s1"], l["s2"], l["off"]) for l in stats["library"]),
            lambda r: (*r[:3], int(r[3], 16)))
    compare("14-PLC标签.tsv", ((t["index"], t["name"], t["off"], t["typeCode"]) for t in stats["tags"]),
            lambda r: (int(r[0]), r[1], int(r[2], 16), int(r[3], 16)))
    def control_row(c):
        i = c.get("textHandle")
        ref = c.get("textRefOff")
        row = [c["windowId"], c["ordinal"], c["type"], c["off"], c["size"] + 2, i, ref,
               handles[i] if i is not None else None]
        if stats["evidence"].get("screenText") == "control-handle":
            row += [ref - c["off"] if ref is not None else None, {"display": "画面", "event": "事件"}.get(c.get("textUse"), "")]
        return row

    def read_control(r):
        row = [int(r[0]), int(r[2]), r[3], int(r[4], 16), int(r[5]),
               *(int(value, 0) if value else None for value in r[6:9])]
        if len(r) > 9:
            row += [int(r[9]) if r[9] else None, r[10]]
        return row

    compare("15-窗口控件.tsv", (control_row(c) for c in stats["controls"]), read_control)
    compare("16-控件标签引用.tsv", ((c["windowId"], c["off"], r["off"], stats["tags"][r["index"]]["name"])
            for c in stats["controls"] for r in c.get("tagRefs", [])),
            lambda r: (int(r[0]), int(r[3], 16), int(r[5], 16), r[7]))
    compare("17-待核对事件.tsv", (), tuple)
    return result


def audit_inspection(data, stats, folder):
    """Replay geometry, navigation, original tag captions and I/O line offsets."""
    controls = {(c["windowId"], c["ordinal"]): c for c in stats["controls"]}
    placed = [c for c in controls.values() if "box" in c]
    fields = dict.fromkeys(("TB","CB","OV","BK","YS","DC","MT","QR","CE"), 9)
    fields.update(WC=8, WP=8, ap=11)
    for c in placed:
        raw = struct.unpack_from("<4h", data, c["off"] + fields.get(c["type"],7))
        if "line" in c.get("drawing", {}):
            require(tuple(c["drawing"]["line"]) == raw, "Line endpoints differ")
            x,y,r,b = raw
            raw = (min(x,r),min(y,b),max(x,r)+(x==r),max(y,b)+(y==b))
        require(tuple(c["box"]) == raw, "Geometry differs from binary")
    counts = stats["inspection"]
    if "conditionalWindowRecords" in counts:
        records = [c for c in controls.values() if c.get("conditionWindow")]
        require(len(records) == counts["conditionalWindowRecords"], "Condition window count differs")
        for c in records:
            a = c["conditionWindow"]
            require(a["off"] == c["off"]+37 and a["target"] == struct.unpack_from("<H",data,a["off"])[0]
                    and tuple(a["anchor"]) == struct.unpack_from("<2h",data,c["off"]+8), "Window condition differs from binary")
    require(len(placed) == counts["positionedControls"] and len({c["windowId"] for c in placed}) == counts["layoutWindows"],
            "Geometry counts differ")

    def rows(name):
        with (folder / name).open(encoding="utf-8", newline="") as stream:
            return list(csv.DictReader(stream, delimiter="\t"))

    nav = rows("20-窗口跳转.tsv")
    for n in nav:
        field = n["条件目标字段偏移"] or n["动作字段偏移"]
        if n["目标窗口"]:
            require(struct.unpack_from("<H", data, int(field, 16))[0] == int(n["目标窗口"]), "Navigation target mismatch")
    require({(n["来源窗口"], n["按钮序号"], n["目标窗口"]) for n in nav} >=
            {("20", "28", "401"), ("400", "5", "433"), ("433", "1", "425")}, "Missing manual navigation path")
    require(controls[425, 11]["box"] == [261, 509, 436, 604], "Home button geometry changed")
    for wid, expected in [(113, 62), (1203, 70), (1204, 6)]:
        linked = [cell for c in controls.values() if c["windowId"] == wid for cell in c.get("grid", {}).get("cells", []) if "control" in cell]
        require(len(linked) == expected, "Step diagnostic table mismatch")

    variables = rows("19-变量文字索引.tsv")
    found = {(r["窗口编号"], r["绑定控件序号"], r["PLC标签"], r["依据"], r["原文"]) for r in variables}
    require({
        ("425", "11", "Application.Station.EM01V.Axis_X1.In.Home_HMI", "同控件原文", "回原"),
        ("425", "38", "Application.Station.EM01V.Axis_X1.Out.Homed", "右侧相邻文字（推定）", "回原完成"),
        ("159", "8", "Application.Station.EM01V.Cy_Location1.In.Manual_R", "组合键动作字段", "回退"),
    } <= found, "Missing source window/variable captions")
    points = rows("21-点表.tsv")
    for row in points:
        pos = int(row["行首偏移"], 16)
        require(data.startswith(row["I/O点号"].encode("ascii"), pos), "I/O point address mismatch")
        end = min(x for x in (data.find(b"\n", pos), data.find(b"\x00", pos)) if x >= 0)
        require(data[pos:end].decode("utf-8").strip()[7:].strip() == row["点位文字"], "I/O point caption mismatch")
    require(len({row["I/O点号"] for row in points}) == 8192, "Point directory incomplete")
    require({(r["I/O点号"], r["首组PLC标签"]) for r in points} >=
            {("X060105", "Application.MachineOpen.X[6,1,5]"), ("Y010101", "")}, "Point/tag join mismatch")
    return counts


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
    current = "evidence" in stats
    raw_files = RAW_FILES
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
    if current:
        raw_files += ("14-PLC标签.tsv", "15-窗口控件.tsv", "16-控件标签引用.tsv", "17-待核对事件.tsv")
        summary["step_window_bindings"], handles = audit_current(data, stats, windows, labels, tags, events)
        summary["export_rows"] = check_exports(args.dsh_output, stats, handles)
        if "inspection" in stats:
            raw_files += ("18-窗口布局.tsv", "19-变量文字索引.tsv", "20-窗口跳转.tsv", "21-点表.tsv", "窗口与变量.html")
            if "graphicFrames" in stats["inspection"]:
                raw_files += ("HMI全工程.html",)
            summary["window_variable_inspection"] = audit_inspection(data, stats, args.dsh_output)
        if stats["evidence"].get("screenText") == "control-handle":
            summary["unassigned_display_text"] = [
                {"handle": o["handle"], "offset": hex(o["off"]), "texts": [r["text"] for r in o["recs"]]}
                for o in objects if o["role"] == "text" and not o["windowIds"]]
        summary["same_type_objects_outside_event_block"] = summary.pop("candidate_objects_outside_event_block")
        summary.pop("dsh_text_objects_before_first_screen")
    else:
        for name, records in (("11-文字对象.tsv", sum(len(o["recs"]) for o in dsh_texts)),
                              ("12-报警事件.tsv", sum(len(o["recs"]) for o in objects if o["type"] == 0x0401))):
            physical = len((args.dsh_output / name).read_text(encoding="utf-8").splitlines()) - 1
            summary["export_rows"][name] = {"logical_records": records, "physical_lines_excluding_header": physical}

    args.archive.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.archive.parent) as temp:
        archive_path = Path(temp) / "evidence.zip"
        with zipfile.ZipFile(archive_path, "w", zipfile.ZIP_DEFLATED) as archive:
            for name in raw_files:
                archive.write(args.dsh_output / name, "DSH原始输出/" + name)
            archive.writestr("核验/摘要.json", json.dumps(summary, ensure_ascii=False, indent=2) + "\n")
            write_csv(archive, "窗口", ["编号", "名称", "记录偏移"], ((n, t, hex(o)) for n, t, o in windows))
            write_csv(archive, "文字库", ["名称", "状态1", "状态2", "记录偏移", "名称字节", "状态1字节", "状态2字节"],
                      ((n, a, b, hex(p), *sizes) for n, a, b, p, *sizes in labels))
            write_csv(archive, "PLC标签首组", ["完整名称", "名称偏移"], ((n, hex(p)) for n, p in tags))
            write_csv(archive, "事件块文本", ["对象偏移", "编号", "分类码", "类别", "文本"], event_rows)
            write_csv(archive, "事件块外同类型文字" if current else "事件块外的报警候选", ["对象偏移", "文本"], outside)
            write_csv(archive, "需复核的报警原文", ["编号", "对象偏移", "复核项", "I/O文字", "另一处I/O文字偏移", "报警原文"], reviews)
        archive_path.replace(args.archive)
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
