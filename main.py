"""工具天平 (Tool Balance) —— AstrBot 插件。

让用户把多个「同类工具」挂到同一个「天平条目」下，定义触发方式与判断方式。
条目被触发后，天平内容暴露给 LLM，由 LLM（或规则）在候选工具中做出选择，
随后 LLM 照常调用被选中的工具。插件只负责「决定/引导选哪个工具」，不干涉
工具的实际调用、参数生成与结果处理。

详细设计见 SPEC.md。
"""
from __future__ import annotations

import json
import re
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from astrbot.api import AstrBotConfig, logger
from astrbot.api.event import AstrMessageEvent, MessageChain, filter
from astrbot.api.message_components import Plain
from astrbot.api.provider import ProviderRequest
from astrbot.api.star import Context, Star, StarTools, register
from astrbot.api.web import request
from astrbot.core.agent.tool import ToolSet

PLUGIN_NAME = "astrbot_plugin_tool_balance"
PLUGIN_VERSION = "0.0.1"
PAGE_API_PREFIX = f"/{PLUGIN_NAME}/page"
GATE_TOOL_PREFIX = "tool_balance_enter_"
REQ_EXTRA_KEY = "_tool_balance_req"

TRIGGER_MODES = ("intro", "keyword", "tool")
JUDGE_MODES = ("llm", "rules")


# --------------------------------------------------------------------------- #
# 数据模型
# --------------------------------------------------------------------------- #
@dataclass
class ToolRef:
    """条目下引用的一个成员工具。"""

    tool_name: str = ""
    description: str = ""
    condition: str = ""


@dataclass
class Rule:
    """规则判断里的一条 if/else 规则。"""

    keyword: str = ""
    tool: str = ""


@dataclass
class Entry:
    """一个天平条目。"""

    id: str = ""
    name: str = ""
    enabled: bool = True
    trigger_mode: str = "keyword"  # intro | keyword | tool
    trigger_keywords: list[str] = field(default_factory=list)
    trigger_intro: str = ""
    trigger_tool: str = ""
    judge_mode: str = "llm"  # llm | rules
    rules: list[Rule] = field(default_factory=list)
    default_tool: str = ""
    tools: list[ToolRef] = field(default_factory=list)


def _text(value: Any, default: str = "") -> str:
    return str(value) if value is not None else default


def _flag(value: Any, default: bool = True) -> bool:
    if isinstance(value, str):
        return value.strip().lower() in {"true", "1", "yes", "on", "是", "开启"}
    return bool(value) if value is not None else default


def _coerce_rule(item: Any) -> Rule:
    if not isinstance(item, dict):
        return Rule()
    return Rule(keyword=_text(item.get("keyword")), tool=_text(item.get("tool")))


def _coerce_tool(item: Any) -> ToolRef:
    if not isinstance(item, dict):
        return ToolRef()
    return ToolRef(
        tool_name=_text(item.get("tool_name")),
        description=_text(item.get("description")),
        condition=_text(item.get("condition")),
    )


def _coerce_entry(item: dict) -> Entry:
    trigger_mode = _text(item.get("trigger_mode"), "keyword")
    judge_mode = _text(item.get("judge_mode"), "llm")
    if trigger_mode not in TRIGGER_MODES:
        trigger_mode = "keyword"
    if judge_mode not in JUDGE_MODES:
        judge_mode = "llm"
    return Entry(
        id=_text(item.get("id")),
        name=_text(item.get("name")),
        enabled=_flag(item.get("enabled"), True),
        trigger_mode=trigger_mode,
        trigger_keywords=[_text(x) for x in (item.get("trigger_keywords") or [])],
        trigger_intro=_text(item.get("trigger_intro")),
        trigger_tool=_text(item.get("trigger_tool")),
        judge_mode=judge_mode,
        rules=[_coerce_rule(x) for x in (item.get("rules") or [])],
        default_tool=_text(item.get("default_tool")),
        tools=[_coerce_tool(x) for x in (item.get("tools") or [])],
    )


def _sanitize_id(value: str) -> str:
    value = re.sub(r"[^a-zA-Z0-9_-]", "_", value or "").strip("_")
    return value or "entry"


# --------------------------------------------------------------------------- #
# 持久化存储
# --------------------------------------------------------------------------- #
class EntryStore:
    """条目与全局开关的 JSON 存储。"""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.entries: list[Entry] = []
        self.show_tool_used: bool = False

    def load(self) -> None:
        if not self.path.exists():
            self.entries = []
            self.show_tool_used = False
            return
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            logger.error("[ToolBalance] 读取配置失败: %s", exc)
            self.entries = []
            self.show_tool_used = False
            return
        if not isinstance(data, dict):
            data = {}
        self.show_tool_used = _flag(data.get("show_tool_used"), False)
        raw = data.get("entries", [])
        self.entries = [
            _coerce_entry(item) for item in raw if isinstance(item, dict)
        ]

    def save(self) -> None:
        payload = {
            "version": 1,
            "show_tool_used": self.show_tool_used,
            "entries": [asdict(e) for e in self.entries],
        }
        tmp = self.path.with_suffix(".json.tmp")
        tmp.write_text(
            json.dumps(payload, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        tmp.replace(self.path)


# --------------------------------------------------------------------------- #
# 插件主体
# --------------------------------------------------------------------------- #
@register(PLUGIN_NAME, "StarfallMark", "工具天平：在多个同类工具之间做选择与引导", PLUGIN_VERSION)
class ToolBalancePlugin(Star):
    def __init__(self, context: Context, config: AstrBotConfig) -> None:
        super().__init__(context)
        self.context = context
        self.config = config or {}
        self.data_dir = Path(StarTools.get_data_dir(PLUGIN_NAME))
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.store = EntryStore(self.data_dir / "config.json")
        self.store.load()
        self._gate_tool_names: set[str] = set()
        self._register_page_api()
        self._refresh_gate_tools()

    async def initialize(self) -> None:
        logger.info("[ToolBalance] 工具天平已加载，共 %d 个条目", len(self.store.entries))

    async def terminate(self) -> None:
        self._remove_gate_tools()

    # ------------------------------------------------------------------ #
    # 工具管理
    # ------------------------------------------------------------------ #
    def _tool_manager(self):
        return self.context.get_llm_tool_manager()

    def _refresh_gate_tools(self) -> None:
        """按当前条目重建 intro 触发的入口工具。"""
        self._remove_gate_tools()
        for entry in self.store.entries:
            if not entry.enabled or entry.trigger_mode != "intro":
                continue
            name = self._gate_name(entry)
            self._tool_manager().add_func(
                name,
                [],
                _text(entry.trigger_intro, entry.name) or "工具天平条目",
                self._make_gate_handler(entry),
            )
            self._gate_tool_names.add(name)

    def _remove_gate_tools(self) -> None:
        mgr = self._tool_manager()
        for name in list(self._gate_tool_names):
            mgr.remove_func(name)
        self._gate_tool_names.clear()

    @staticmethod
    def _gate_name(entry: Entry) -> str:
        return f"{GATE_TOOL_PREFIX}{_sanitize_id(entry.id or entry.name)}"

    def _make_gate_handler(self, entry: Entry):
        async def gate(event: AstrMessageEvent, **kwargs: Any) -> str:
            req = event.get_extra(REQ_EXTRA_KEY)
            if req is not None:
                for tool in entry.tools:
                    self._reveal_member_tool(tool.tool_name, req)
            return self._balance_content(entry)

        return gate

    def _reveal_member_tool(self, tool_name: str, req: ProviderRequest) -> None:
        if not tool_name:
            return
        if req.func_tool is None:
            req.func_tool = ToolSet()
        if req.func_tool.get_tool(tool_name):
            return
        tool = self._tool_manager().get_func(tool_name)
        if tool is not None:
            req.func_tool.add_tool(tool)

    # ------------------------------------------------------------------ #
    # 触发 / 判断
    # ------------------------------------------------------------------ #
    @filter.on_llm_request()
    async def _on_llm_request(
        self, event: AstrMessageEvent, req: ProviderRequest
    ) -> None:
        text = event.message_str or ""
        event.set_extra(REQ_EXTRA_KEY, req)

        # 隐藏 keyword / intro 条目的成员工具，待触发后再暴露，防止 LLM 绕过天平。
        hidden = set()
        for entry in self.store.entries:
            if entry.enabled and entry.trigger_mode in ("keyword", "intro"):
                hidden.update(t.tool_name for t in entry.tools if t.tool_name)
        if hidden and req.func_tool is not None:
            for name in hidden:
                req.func_tool.remove_tool(name)

        for entry in self.store.entries:
            if not entry.enabled:
                continue
            if entry.trigger_mode == "keyword":
                if self._keyword_hit(entry, text):
                    self._steer(entry, text, req)
            elif entry.trigger_mode == "tool":
                self._inject_tool_guidance(entry, req)
            # intro：交给入口工具处理，此处不做任何事。

    def _keyword_hit(self, entry: Entry, text: str) -> bool:
        if not entry.trigger_keywords:
            return False
        return any(
            kw.strip() and kw.strip() in text for kw in entry.trigger_keywords
        )

    def _steer(self, entry: Entry, text: str, req: ProviderRequest) -> None:
        if entry.judge_mode == "rules":
            tool_name = self._match_rules(entry, text)
            if not tool_name:
                return
            self._reveal_member_tool(tool_name, req)
            self._append_guidance(
                req,
                f"[工具天平] 条目「{entry.name}」已触发，本次请求请调用工具「{tool_name}」。",
            )
        else:
            for tool in entry.tools:
                self._reveal_member_tool(tool.tool_name, req)
            self._append_guidance(req, self._balance_content(entry))

    def _inject_tool_guidance(self, entry: Entry, req: ProviderRequest) -> None:
        """tool 触发的软引导：预先注入一条「用 X 前先按天平确认」的指令。"""
        if not entry.trigger_tool:
            return
        content = self._balance_content(entry)
        guidance = (
            f"[工具天平] 当你准备调用工具「{entry.trigger_tool}」时，"
            f"请先根据以下信息确认该用哪个工具：\n{content}"
        )
        self._append_guidance(req, guidance)

    def _match_rules(self, entry: Entry, text: str) -> str:
        for rule in entry.rules:
            kw = _text(rule.keyword).strip()
            if kw and kw in text:
                return _text(rule.tool)
        return _text(entry.default_tool)

    def _balance_content(self, entry: Entry) -> str:
        """生成「天平内容」文本。"""
        if entry.judge_mode == "rules":
            lines = [f"[工具天平] 条目「{entry.name}」规则判断："]
            for rule in entry.rules:
                if _text(rule.keyword):
                    lines.append(f"- 请求包含「{_text(rule.keyword)}」→ 使用 {_text(rule.tool)}")
            if entry.default_tool:
                lines.append(f"- 否则 → 使用 {entry.default_tool}")
            return "\n".join(lines)

        lines = [f"[工具天平] 条目「{entry.name}」已触发，请根据以下信息选择要调用的工具："]
        for tool in entry.tools:
            lines.append(f"- {tool.tool_name}：{_text(tool.description)}")
            if _text(tool.condition):
                lines.append(f"  选择时机：{_text(tool.condition)}")
        return "\n".join(lines)

    @staticmethod
    def _append_guidance(req: ProviderRequest, text: str) -> None:
        req.system_prompt = f"{req.system_prompt or ''}\n{text}".strip()

    # ------------------------------------------------------------------ #
    # 调试：返回工具调用
    # ------------------------------------------------------------------ #
    @filter.on_using_llm_tool()
    async def _on_using_llm_tool(self, event: AstrMessageEvent, tool, tool_args) -> None:
        if not self.store.show_tool_used:
            return
        member_names = {
            t.tool_name for e in self.store.entries if e.enabled for t in e.tools
        }
        if getattr(tool, "name", "") not in member_names:
            return
        try:
            await event.send(MessageChain([Plain(f"🔧 工具天平：使用工具「{tool.name}」")]))
        except Exception as exc:  # noqa: BLE001 - 调试提示失败不影响主流程
            logger.debug("[ToolBalance] 发送工具调用提示失败: %s", exc)

    # ------------------------------------------------------------------ #
    # Web API（供 WebUI 使用）
    # ------------------------------------------------------------------ #
    def _register_page_api(self) -> None:
        register_api = getattr(self.context, "register_web_api", None)
        if not callable(register_api):
            return
        register_api(f"{PAGE_API_PREFIX}/state", self.page_state, ["GET"], "读取工具天平配置")
        register_api(f"{PAGE_API_PREFIX}/state", self.page_state_save, ["POST"], "保存工具天平配置")

    async def page_state(self) -> dict[str, Any]:
        return {
            "status": "ok",
            "data": {
                "show_tool_used": self.store.show_tool_used,
                "entries": [asdict(e) for e in self.store.entries],
                "available_tools": self._available_tools(),
            },
        }

    async def page_state_save(self) -> dict[str, Any]:
        try:
            payload = await request.json(default={}) or {}
        except Exception as exc:  # noqa: BLE001
            return {"status": "error", "message": f"解析请求失败: {exc}", "data": {}}
        if not isinstance(payload, dict):
            return {"status": "error", "message": "请求体格式错误", "data": {}}

        raw_entries = payload.get("entries")
        if isinstance(raw_entries, list):
            entries = []
            seen: set[str] = set()
            for item in raw_entries:
                if not isinstance(item, dict):
                    continue
                entry = _coerce_entry(item)
                entry.id = _sanitize_id(entry.id or entry.name)
                if entry.id in seen:
                    continue
                seen.add(entry.id)
                entries.append(entry)
            self.store.entries = entries
        if "show_tool_used" in payload:
            self.store.show_tool_used = _flag(payload.get("show_tool_used"), False)

        self.store.save()
        self._refresh_gate_tools()
        return {"status": "ok", "data": {"saved": len(self.store.entries)}}

    def _available_tools(self) -> list[dict[str, str]]:
        mgr = self._tool_manager()
        result: list[dict[str, str]] = []
        for tool in mgr.func_list:
            name = getattr(tool, "name", "") or ""
            if not name or name.startswith(GATE_TOOL_PREFIX):
                continue
            if not getattr(tool, "active", True):
                continue
            result.append(
                {
                    "name": name,
                    "description": _text(getattr(tool, "description", "")),
                }
            )
        result.sort(key=lambda item: item["name"])
        return result
