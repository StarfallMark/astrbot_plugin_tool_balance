# 工具天平（astrbot_plugin_tool_balance）设计规格

> 版本：草案 v0.1（讨论阶段产出）
> 状态：待实现

## 1. 概述

工具天平是一个 AstrBot 插件。用户可以把多个「同类工具」挂到同一个「天平条目」下，
并定义该条目的**触发方式**与**判断方式**。当条目被触发后，**天平内容**暴露给 LLM，
由 LLM（或规则）在候选工具中做出选择；随后 LLM **照常**调用被选中的工具——插件只负责
「决定/引导选哪个工具」，**不干涉**工具的实际调用、参数生成与结果处理。

> 定位关键词：**决策层，不碰调用**。

## 2. 核心概念

| 概念 | 说明 |
|---|---|
| **条目（Entry / 天平）** | 一台「天平」，代表一类任务（如「生图」），下面挂若干候选工具 |
| **成员工具（Tool）** | 条目引用的其他插件提供的 LLM 工具，以 `tool_name` 标识（如 `game_companion_create_room`） |
| **天平内容** | 条目触发后暴露给 LLM 的信息：LLM 判断形式 = 成员工具的「描述 + 选择条件」；规则形式 = 一组 if/else 触发词规则 |
| **触发方式（trigger_mode）** | 条目在什么时机被激活（简介 / 触发词 / 工具） |
| **判断方式（judge_mode）** | 条目激活后如何选工具（LLM 判断 / 规则 if/else） |

## 3. 两个正交的轴

### 3.1 轴一：条目触发方式（三选一，一个条目只能有一种）

| 值 | 触发时机 | 行为 |
|---|---|---|
| `intro` 简介触发 | 简介固定注入上下文 | LLM 通过「入口工具」选择该条目 → 暴露天平内容 |
| `keyword` 触发词触发 | 用户请求命中触发词 | LLM 不做判断，直接暴露天平内容 |
| `tool` 工具触发 | bot 试图调用某个具体工具 | 前置软引导：暴露天平内容，让 LLM 重选 |

### 3.2 轴二：天平内容 / 判断方式（二选一）

| 值 | 判断逻辑 |
|---|---|
| `llm` LLM 判断 | 注入各成员工具的「描述 + 选择条件」+ 成员工具可见，LLM 自己选 |
| `rules` 规则 if/else | 顺序匹配：请求含触发词1 → 工具1；含触发词2 → 工具2；都没有 → 默认工具 |

两者正交，共 **3 × 2 = 6 种组合**，不强制配对、不设限。

## 4. 数据模型

### 4.1 Entry 结构

```
Entry
├─ id / name              # 唯一标识 / 显示名
├─ enabled: bool          # 是否启用
├─ trigger_mode: enum     # intro | keyword | tool
│    ├─ intro: intro_text          # 简介（注入上下文）
│    ├─ keyword: keywords[]        # 触发词列表
│    └─ tool: trigger_tool_name    # 引用的触发工具名
├─ judge_mode: enum       # llm | rules
│    ├─ llm: （使用 tools[].description + tools[].condition）
│    └─ rules: rules[]             # 有序 [{触发词 → 工具名}, ...]
│             default_tool         # 都没命中时的默认工具（必填）
└─ tools[]                # 成员工具
     ├─ tool_name         # 引用的 LLM 工具名
     ├─ description       # 描述（llm 判断用）
     └─ condition         # 什么情况选它（llm 判断用）
```

### 4.2 示例

```yaml
- id: entry_sheng_tu
  name: 生图
  enabled: true
  trigger_mode: keyword
  keyword:
    - 画图
    - 生成图片
    - 生图
  judge_mode: llm
  tools:
    - tool_name: image_tool_realistic
      description: 写实风格图片生成
      condition: 当用户要求写实、摄影、真实照片时选择本工具
    - tool_name: image_tool_anime
      description: 二次元风格图片生成
      condition: 当用户要求动漫、二次元、插画时选择本工具
```

```yaml
- id: entry_avatar
  name: 头像
  enabled: true
  trigger_mode: tool
  tool: some_avatar_tool
  judge_mode: rules
  rules:
    - keyword: 动漫
      tool: image_tool_anime
    - keyword: 写实
      tool: image_tool_realistic
  default_tool: image_tool_realistic
  tools:
    - { tool_name: image_tool_realistic, description: ..., condition: ... }
    - { tool_name: image_tool_anime, description: ..., condition: ... }
```

## 5. 触发方式详述

### 5.1 `intro` 简介触发
- 简介文本固定注入上下文（每次 LLM 请求）。
- 为每个简介条目注册一个**「入口工具」**（描述 = 简介）。LLM 调用入口工具 = 选择了该条目。
- 选择后暴露天平内容（见 §6），让 LLM 继续选具体工具。

### 5.2 `keyword` 触发词触发
- LLM 不参与判断。
- 用户请求命中任一触发词 → 直接暴露天平内容。

### 5.3 `tool` 工具触发
- 绑定一个「触发工具」。当 bot 试图调用该工具时，**前置软引导**：暴露天平内容，让 LLM 重新判断用哪个工具。
- 采用软引导而非硬拦截（见 §10）。

## 6. 判断方式详述

### 6.1 `llm` LLM 判断
- 暴露各成员工具的「描述 + 选择条件」为文本，成员工具对 LLM 可见。
- 最终选哪个工具由 LLM 决定。

### 6.2 `rules` 规则 if/else
- 对**用户原始请求文本**做顺序匹配：从上到下，第一个命中触发词就选对应工具。
- 全部未命中 → 选 `default_tool`（必填）。
- 选定 X 后：注入「本次请用 X」，并在本次请求中隐藏落选成员工具。

## 7. 运行流程

```
用户消息
   │
   ▼
[on_llm_request 钩子，每条消息一次]
   ├─ 1. 判断哪些条目被触发（intro / keyword / tool）
   ├─ 2. 对被触发条目执行「工具判断」
   │      ├─ rules：if/else 匹配 → 确定工具 X
   │      │         → 注入「本次请用 X」+ 本次隐藏落选成员工具
   │      └─ llm  ：注入天平内容（描述+条件）+ 成员工具可见
   ▼
LLM 正常跑 → 自己调用工具 → 自己生成参数、消化结果、正常回复
（插件不再介入）
```

## 8. 关键机制（AstrBot 钩子）

| 机制 | 说明 |
|---|---|
| `@filter.on_llm_request()` | 每条消息、每次 LLM 循环开始前触发一次；可修改 `req.system_prompt` / `req.extra_user_content_parts` / `req.func_tool` |
| 文本注入 | 通过 `req.extra_user_content_parts` 在用户消息后追加「系统提醒/指令」块 |
| 本次工具过滤 | 修改 `req.func_tool`（本次请求可用工具集），隐藏落选成员工具 |
| 入口工具 | `intro` 触发条目的载体，注册为 LLM 工具，描述 = 简介 |
| `@filter.on_using_llm_tool()` | 工具调用前触发，**只读通知**（返回值被丢弃，无法 veto）；用于「是否返回工具调用」的观测 |

## 9. 配置与交互（WebUI）

- 条目 / 成员工具的增删改查（`pages` 页面）。
- 成员工具的 `tool_name` 通过**自动枚举已装插件的 LLM 工具**提供下拉选择。
- 全局调试开关「是否返回工具调用」：默认关闭；开启时 bot 明确告知本次用了哪个工具
  （通过观测实际工具调用实现）。

## 10. 机制验证结论（已用测试实例验证）

已用测试 AstrBot（`astrbot-dev/AstrBot-v4.26.8/.venv`）以**独立探针脚本**验证（不启动服务、不占用端口）。

1. ✅ **`req.func_tool` 每请求独立**
   - `FunctionToolManager.get_full_tool_set()` 每次返回全新 `ToolSet`（`func_tool_manager.py:496-513`）。
   - 探针实证：连续两次获取返回不同对象（`fs1 is fs2 == False`），对 `fs1` 的增删不影响后续新获取的副本。
   - `req.func_tool` 在每条消息的 agent 构建阶段重新赋值（`astr_main_agent.py:562-580`）。
   - 结论：在 `on_llm_request` 里增删 `req.func_tool` 安全、仅本次生效。

2. ✅ **入口工具可「当场把成员工具加入本次请求工具集」**
   - `on_llm_request(event, req)` 的 `req` 与 runner 内部 `self.req` 是**同一对象**
     （`astr_main_agent.py:1645/1678` → `internal.py:249/269/276` → `tool_loop_agent_runner.py:235` `self.req = request`）。
   - 每次 LLM 调用实时读取 `self.req.func_tool`（`tool_loop_agent_runner.py:468` → `602-612`）。
   - `event.set_extra/get_extra` 可用（`astr_message_event.py:220/224`），用于在钩子与入口工具 handler 间传递 `req` 引用。
   - 结论：入口工具 handler 里取回 `req` 并 `req.func_tool.add_tool(成员工具)`，下一次 LLM 调用即生效。

3. ✅ **`on_using_llm_tool` 只读**（`astr_agent_hooks.py:43-54`，返回值被丢弃）→ `tool` 触发采用软引导。

剩余注意点：
- `tool_schema_mode: skills_like`（非默认）时，runner 会在 reset 阶段把 `req.func_tool` 换成轻量 schema 集（`tool_loop_agent_runner.py:299-307`），届时"中途加工具"需按该模式适配；默认 `full` 不受影响。
- 同名工具冲突：成员工具若同时被全局使用，隐藏策略的影响需评估（必要时给条目加"是否隐藏成员工具"开关）。

## 11. 范围外（后续版本）

- 结构化参数工具（把用户请求翻译成工具的多参数，如 `game_type`/`difficulty`）。
- 多条目联动 / 嵌套天平。
- 权重、优先级、排序等更复杂的评分。
- 每条目级「是否返回工具调用」覆盖（当前仅全局开关）。
