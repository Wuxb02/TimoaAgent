"""从直接用户请求确定单个候选动作。所有相对时间都使用首次接收快照。"""

import re
from datetime import UTC, datetime, timedelta

from .reminders import clean, parse_time, zone

ZONE = re.compile(r"(?<![\w/])(?:UTC|[A-Za-z_]+(?:/[A-Za-z_+0-9-]+)+)(?![a-zA-Z/])", re.ASCII)
HOURS = {char: n for n, char in enumerate("零一二三四五六七八九十")}
HOURS.update({"两": 2, "十一": 11, "十二": 12})
STATES = {"待提醒": "scheduled", "已取消": "cancelled", "已触发": "fired", "全部": "all"}


def restricted(text):
    return bool(re.search(r"提醒|\bremind(?:er|ers)?\b", text, re.I))


def snapshot(text, saved, system, stamp):
    names = set(ZONE.findall(text.partition("提醒我")[0]))
    if len(names) > 1:
        return None, None
    name = next(iter(names), None) or saved or system
    if not name:
        return None, None
    try:
        local = datetime.fromtimestamp(stamp / 1000, zone(name))
    except ValueError:
        return None, None
    return name, local.date().isoformat()


def wall_time(wall, name):
    tz = zone(name)
    choices = set()
    for fold in (0, 1):
        candidate = wall.replace(tzinfo=tz, fold=fold)
        if candidate.astimezone(UTC).astimezone(tz).replace(tzinfo=None) == wall:
            choices.add(candidate.isoformat())
    if len(choices) != 1:
        raise ValueError("AMBIGUOUS_TIME")
    return choices.pop()


def parse(text, stamp, name):
    text = text.strip()
    target = re.fullmatch(r"(取消|读取|查看)提醒(?:正文)?\s*([0-9a-f]{32})", text)
    if target:
        return ("reminder_cancel" if target[1] == "取消" else "reminder_get"), {"id": target[2]}
    listing = re.fullmatch(r"(?:列出|查看|查询)(?:我的)?(待提醒|已取消|已触发|全部)(?:的?提醒)?", text)
    if listing:
        return "reminder_list", {"status": STATES[listing[1]]}
    if not name or text.count("提醒我") != 1:
        raise ValueError("CLARIFY")
    when, message = text.split("提醒我", 1)
    if re.search(r"(取消|读取|查看|列出|查询)(?:我的)?(?:待|已取消|已触发|全部)?提醒", message):
        raise ValueError("CLARIFY")
    when = ZONE.sub("", when).strip()
    if not when:
        raise ValueError("CLARIFY")
    duration = re.fullmatch(r"(\d{1,6})\s*(分钟|小时)后", when)
    calendar = re.fullmatch(
        r"(今天|明天|后天|\d{4}-\d\d-\d\d)\s*(上午|下午|晚上|中午)?\s*"
        r"(\d{1,2}|[零一二两三四五六七八九十]{1,2})(?:点(?:(\d{1,2})分?|半)?|[:：](\d\d))",
        when,
    )
    base = datetime.fromtimestamp(stamp / 1000, zone(name))
    if duration:
        seconds = int(duration[1]) * (60 if duration[2] == "分钟" else 3600)
        run_at = (base.astimezone(UTC) + timedelta(seconds=seconds)).astimezone(zone(name)).isoformat()
    elif calendar:
        day, period, raw, minute, colon = calendar.groups()
        date = (base + timedelta(days=["今天", "明天", "后天"].index(day))).date() if day.endswith("天") else datetime.fromisoformat(day).date()
        hour = int(raw) if raw.isdigit() else HOURS.get(raw, -1)
        if period:
            if not 1 <= hour <= 12:
                raise ValueError("INVALID_TIME")
            hour = hour % 12 + (0 if period == "上午" else 12)
        minute = 30 if when.endswith("半") else int(minute or colon or 0)
        run_at = wall_time(datetime(date.year, date.month, date.day, hour, minute), name)
    else:
        run_at = when
    if parse_time(run_at, name) <= stamp:
        raise ValueError("PAST_TIME")
    return "reminder_create", dict(message=clean(message.strip()), run_at=run_at, timezone=name)
