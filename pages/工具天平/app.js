/* 工具天平 WebUI */
(function () {
  "use strict";

  const state = { show_tool_used: false, entries: [], available_tools: [] };

  // ---------- 与 AstrBot 插件页桥接 ----------
  async function bridge() {
    for (let i = 0; i < 60; i += 1) {
      const candidate = window.AstrBotPluginPage;
      if (candidate?.apiGet && candidate?.apiPost) {
        if (candidate.ready) await candidate.ready();
        return candidate;
      }
      await new Promise((resolve) => window.setTimeout(resolve, 100));
    }
    throw new Error("请从 AstrBot 插件拓展页打开工具天平");
  }

  async function endpoint(method, path, payload = {}) {
    const api = await bridge();
    const result = method === "GET"
      ? await api.apiGet(`page/${path}`)
      : await api.apiPost(`page/${path}`, payload);
    if (result?.status === "error") throw new Error(result.message || "请求失败");
    return result?.data ?? result;
  }

  function toast(message, isError = false) {
    const el = document.getElementById("toast");
    el.textContent = message;
    el.className = "tb-toast" + (isError ? " error" : "");
    el.hidden = false;
    window.clearTimeout(toast._t);
    toast._t = window.setTimeout(() => { el.hidden = true; }, 2600);
  }

  // ---------- DOM 工具 ----------
  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    Object.entries(attrs).forEach(([k, v]) => {
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k === "html") node.innerHTML = v;
      else if (k === "checked") node.checked = !!v;
      else if (v !== undefined && v !== null) node.setAttribute(k, v);
    });
    children.forEach((child) => node.appendChild(child));
    return node;
  }

  function newId(prefix) {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function toolDatalist() {
    return el("datalist", { id: "tbToolNames" },
      state.available_tools.map((t) => el("option", { value: t.name, label: t.description })));
  }

  function toolInput(value) {
    const input = el("input", { class: "tb-input", list: "tbToolNames", placeholder: "工具名（可输入或选择）" });
    input.value = value || "";
    return input;
  }

  // ---------- 渲染 ----------
  function render() {
    const container = document.getElementById("entries");
    container.replaceChildren(toolDatalist());

    state.entries.forEach((entry, i) => container.appendChild(renderEntry(entry, i)));

    document.getElementById("empty").hidden = state.entries.length > 0;
    document.getElementById("showToolUsed").checked = state.show_tool_used;
  }

  function renderEntry(entry, i) {
    const card = el("fieldset", { class: "tb-entry", "data-i": String(i) });

    // 头部：名称 + 启用 + 删除
    const nameInput = el("input", { class: "tb-name", placeholder: "条目名称（如：生图）" });
    nameInput.value = entry.name || "";
    const enabledCheck = el("input", { type: "checkbox", class: "tb-enabled" });
    enabledCheck.checked = !!entry.enabled;
    const head = el("div", { class: "tb-entry-head" }, [
      nameInput,
      el("label", { class: "tb-check" }, [enabledCheck, el("span", { text: "启用" })]),
      el("button", { class: "tb-btn tb-btn-danger", type: "button", "data-action": "remove-entry", "data-i": String(i), text: "删除" }),
    ]);

    // 触发方式 + 判断方式
    const triggerSelect = el("select", { class: "tb-select tb-trigger-mode" },
      ["keyword", "intro", "tool"].map((m) => {
        const opt = el("option", { value: m, text: { keyword: "触发词触发", intro: "简介触发", tool: "工具触发" }[m] });
        if (entry.trigger_mode === m) opt.selected = true;
        return opt;
      }));
    const judgeSelect = el("select", { class: "tb-select tb-judge-mode" },
      [["llm", "LLM 判断"], ["rules", "规则 if/else"]].map(([m, label]) => {
        const opt = el("option", { value: m, text: label });
        if (entry.judge_mode === m) opt.selected = true;
        return opt;
      }));
    const grid = el("div", { class: "tb-grid" }, [
      el("label", { class: "tb-field" }, [el("span", { text: "触发方式" }), triggerSelect]),
      el("label", { class: "tb-field" }, [el("span", { text: "判断方式" }), judgeSelect]),
    ]);

    // 触发字段（按触发方式显隐）
    const kwField = el("div", { class: "tb-section tb-trigger-keywords" }, [
      el("div", { class: "tb-section-title", text: "触发词（每行一个）" }),
      el("textarea", { class: "tb-textarea tb-kw", placeholder: "画图\n生成图片\n生图" }),
    ]);
    kwField.querySelector(".tb-kw").value = (entry.trigger_keywords || []).join("\n");

    const introField = el("div", { class: "tb-section tb-trigger-intro" }, [
      el("div", { class: "tb-section-title", text: "简介（注入上下文，让 LLM 判断是否进入该条目）" }),
      el("textarea", { class: "tb-textarea tb-intro", placeholder: "当用户需要生成图片时进入本条目……" }),
    ]);
    introField.querySelector(".tb-intro").value = entry.trigger_intro || "";

    const toolField = el("div", { class: "tb-section tb-trigger-tool" }, [
      el("div", { class: "tb-section-title", text: "触发工具（bot 准备调用它时触发天平）" }),
      toolInput(entry.trigger_tool),
    ]);
    toolField.querySelector("input").classList.add("tb-trigger-tool-name");

    // 判断字段：LLM → 工具列表；rules → 规则 + 默认工具
    const toolsSection = renderTools(entry, i);
    const rulesSection = renderRules(entry, i);

    card.append(head, grid, kwField, introField, toolField, toolsSection, rulesSection);

    // 触发方式 / 判断方式切换时同步显隐
    const refreshVisibility = () => {
      const tm = triggerSelect.value;
      const jm = judgeSelect.value;
      kwField.hidden = tm !== "keyword";
      introField.hidden = tm !== "intro";
      toolField.hidden = tm !== "tool";
      toolsSection.hidden = jm !== "llm";
      rulesSection.hidden = jm !== "rules";
    };
    triggerSelect.addEventListener("change", refreshVisibility);
    judgeSelect.addEventListener("change", refreshVisibility);
    refreshVisibility();

    return card;
  }

  function renderTools(entry, i) {
    const rows = el("div");
    (entry.tools || []).forEach((tool, ti) => {
      const name = toolInput(tool.tool_name || "");
      const desc = el("input", { class: "tb-input tb-tool-desc", placeholder: "描述（该工具做什么）" });
      desc.value = tool.description || "";
      const cond = el("input", { class: "tb-input tb-tool-cond", placeholder: "什么情况选它" });
      cond.value = tool.condition || "";
      rows.appendChild(el("div", { class: "tb-tool-row" }, [
        name, desc, cond,
        el("button", { class: "tb-mini-btn", type: "button", "data-action": "remove-tool", "data-i": String(i), "data-ti": String(ti), text: "✕", title: "移除工具" }),
      ]));
    });
    const section = el("div", { class: "tb-section tb-tools-section" }, [
      el("div", { class: "tb-section-title", text: "成员工具（LLM 判断时从这里选）" }),
      rows,
      el("button", { class: "tb-add", type: "button", "data-action": "add-tool", "data-i": String(i), text: "＋ 添加工具" }),
    ]);
    return section;
  }

  function renderRules(entry, i) {
    const rows = el("div");
    (entry.rules || []).forEach((rule, ri) => {
      const kw = el("input", { class: "tb-input tb-rule-kw", placeholder: "触发词" });
      kw.value = rule.keyword || "";
      const tool = toolInput(rule.tool || "");
      rows.appendChild(el("div", { class: "tb-rule-row" }, [
        kw, tool,
        el("button", { class: "tb-mini-btn", type: "button", "data-action": "remove-rule", "data-i": String(i), "data-ri": String(ri), text: "✕", title: "移除规则" }),
      ]));
    });
    const defaultInput = toolInput(entry.default_tool || "");
    defaultInput.classList.add("tb-rule-default");
    const section = el("div", { class: "tb-section tb-rules-section" }, [
      el("div", { class: "tb-section-title", text: "规则 if/else（从上到下第一个命中生效）" }),
      rows,
      el("button", { class: "tb-add", type: "button", "data-action": "add-rule", "data-i": String(i), text: "＋ 添加规则" }),
      el("div", { class: "tb-field", style: "margin-top: 10px;" }, [
        el("span", { text: "默认工具（都没命中时使用）" }),
        defaultInput,
      ]),
    ]);
    return section;
  }

  // ---------- 从 DOM 收集 ----------
  function syncFromDom() {
    const cards = Array.from(document.querySelectorAll(".tb-entry"));
    const entries = cards.map((card) => {
      const i = Number(card.dataset.i);
      const entry = state.entries[i] || {};

      const tools = Array.from(card.querySelectorAll(".tb-tool-row")).map((row) => ({
        tool_name: row.querySelector("input[list]")?.value || "",
        description: row.querySelector(".tb-tool-desc")?.value || "",
        condition: row.querySelector(".tb-tool-cond")?.value || "",
      }));

      const rules = Array.from(card.querySelectorAll(".tb-rule-row")).map((row) => ({
        keyword: row.querySelector(".tb-rule-kw")?.value || "",
        tool: row.querySelector("input[list]")?.value || "",
      }));

      return {
        id: entry.id || newId("entry"),
        name: card.querySelector(".tb-name")?.value || "",
        enabled: card.querySelector(".tb-enabled")?.checked ?? true,
        trigger_mode: card.querySelector(".tb-trigger-mode")?.value || "keyword",
        trigger_keywords: (card.querySelector(".tb-kw")?.value || "")
          .split("\n").map((s) => s.trim()).filter(Boolean),
        trigger_intro: card.querySelector(".tb-intro")?.value || "",
        trigger_tool: card.querySelector(".tb-trigger-tool-name")?.value || "",
        judge_mode: card.querySelector(".tb-judge-mode")?.value || "llm",
        rules,
        default_tool: card.querySelector(".tb-rule-default")?.value || "",
        tools,
      };
    });
    state.entries = entries;
    state.show_tool_used = document.getElementById("showToolUsed").checked;
  }

  function mutateEntry(i, fn) {
    syncFromDom();
    if (state.entries[i]) fn(state.entries[i]);
    render();
  }

  // ---------- 事件 ----------
  async function load() {
    const data = await endpoint("GET", "state");
    state.entries = data.entries || [];
    state.available_tools = data.available_tools || [];
    state.show_tool_used = !!data.show_tool_used;
    render();
  }

  async function save() {
    syncFromDom();
    try {
      await endpoint("POST", "state", {
        show_tool_used: state.show_tool_used,
        entries: state.entries,
      });
      toast("已保存");
    } catch (err) {
      toast(err.message || "保存失败", true);
    }
  }

  document.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.dataset.action;
    const i = Number(btn.dataset.i);

    if (action === "add-entry") {
      syncFromDom();
      state.entries.push({
        id: newId("entry"), name: "", enabled: true,
        trigger_mode: "keyword", trigger_keywords: [], trigger_intro: "", trigger_tool: "",
        judge_mode: "llm", rules: [], default_tool: "", tools: [],
      });
      render();
    } else if (action === "remove-entry") {
      mutateEntry(i, () => { state.entries.splice(i, 1); });
    } else if (action === "add-tool") {
      mutateEntry(i, (entry) => {
        entry.tools = entry.tools || [];
        entry.tools.push({ tool_name: "", description: "", condition: "" });
      });
    } else if (action === "remove-tool") {
      mutateEntry(i, (entry) => {
        entry.tools.splice(Number(btn.dataset.ti), 1);
      });
    } else if (action === "add-rule") {
      mutateEntry(i, (entry) => {
        entry.rules = entry.rules || [];
        entry.rules.push({ keyword: "", tool: "" });
      });
    } else if (action === "remove-rule") {
      mutateEntry(i, (entry) => {
        entry.rules.splice(Number(btn.dataset.ri), 1);
      });
    }
  });

  document.getElementById("save").addEventListener("click", save);
  document.getElementById("addEntry").addEventListener("click", () => {
    document.querySelector("[data-action='add-entry']")?.click();
  });

  // 启动
  load().catch((err) => toast(err.message || "加载失败", true));
})();
