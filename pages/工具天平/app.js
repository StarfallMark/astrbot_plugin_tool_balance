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

  function toolInput(value, onInput) {
    const input = el("input", { class: "tb-input", list: "tbToolNames", placeholder: "工具名（可输入或选择）" });
    input.value = value || "";
    input.addEventListener("input", () => onInput(input.value));
    return input;
  }

  // ---------- 状态变更：所有结构性修改统一经由此处 ----------
  function commit(mutate) {
    mutate();
    render();
  }

  function addEntry() {
    commit(() => state.entries.push({
      id: newId("entry"), name: "", enabled: true,
      trigger_mode: "keyword", trigger_keywords: [], trigger_intro: "", trigger_tool: "",
      judge_mode: "llm", rules: [], default_tool: "", tools: [],
    }));
  }

  // ---------- 渲染：state 为唯一真相源，控件直接写回对应对象 ----------
  function render() {
    const container = document.getElementById("entries");
    container.replaceChildren(toolDatalist(), ...state.entries.map(renderEntry));

    document.getElementById("empty").hidden = state.entries.length > 0;
    document.getElementById("showToolUsed").checked = state.show_tool_used;
  }

  function renderEntry(entry) {
    const card = el("fieldset", { class: "tb-entry" });

    // 头部：名称 + 启用 + 删除
    const nameInput = el("input", { class: "tb-name", placeholder: "条目名称（如：生图）" });
    nameInput.value = entry.name || "";
    nameInput.addEventListener("input", () => { entry.name = nameInput.value; });

    const enabledCheck = el("input", { type: "checkbox", class: "tb-enabled" });
    enabledCheck.checked = !!entry.enabled;
    enabledCheck.addEventListener("change", () => { entry.enabled = enabledCheck.checked; });

    const head = el("div", { class: "tb-entry-head" }, [
      nameInput,
      el("label", { class: "tb-check" }, [enabledCheck, el("span", { text: "启用" })]),
      el("button", { class: "tb-btn tb-btn-danger", type: "button", text: "删除" }),
    ]);
    head.querySelector("button").addEventListener("click", () => {
      commit(() => state.entries.splice(state.entries.indexOf(entry), 1));
    });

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
    const kwArea = el("textarea", { class: "tb-textarea tb-kw", placeholder: "画图\n生成图片\n生图" });
    kwArea.value = (entry.trigger_keywords || []).join("\n");
    kwArea.addEventListener("input", () => {
      entry.trigger_keywords = kwArea.value.split("\n").map((s) => s.trim()).filter(Boolean);
    });
    const kwField = el("div", { class: "tb-section tb-trigger-keywords" }, [
      el("div", { class: "tb-section-title", text: "触发词（每行一个）" }),
      kwArea,
    ]);

    const introArea = el("textarea", { class: "tb-textarea tb-intro", placeholder: "当用户需要生成图片时进入本条目……" });
    introArea.value = entry.trigger_intro || "";
    introArea.addEventListener("input", () => { entry.trigger_intro = introArea.value; });
    const introField = el("div", { class: "tb-section tb-trigger-intro" }, [
      el("div", { class: "tb-section-title", text: "简介（注入上下文，让 LLM 判断是否进入该条目）" }),
      introArea,
    ]);

    const toolField = el("div", { class: "tb-section tb-trigger-tool" }, [
      el("div", { class: "tb-section-title", text: "触发工具（bot 准备调用它时触发天平）" }),
      toolInput(entry.trigger_tool, (value) => { entry.trigger_tool = value; }),
    ]);
    toolField.querySelector("input").classList.add("tb-trigger-tool-name");

    const toolsSection = renderTools(entry);
    const rulesSection = renderRules(entry);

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
    triggerSelect.addEventListener("change", () => {
      entry.trigger_mode = triggerSelect.value;
      refreshVisibility();
    });
    judgeSelect.addEventListener("change", () => {
      entry.judge_mode = judgeSelect.value;
      refreshVisibility();
    });
    refreshVisibility();

    return card;
  }

  function renderTools(entry) {
    const rows = el("div");
    (entry.tools || []).forEach((tool) => {
      const name = toolInput(tool.tool_name, (value) => { tool.tool_name = value; });
      const desc = el("input", { class: "tb-input tb-tool-desc", placeholder: "描述（该工具做什么）" });
      desc.value = tool.description || "";
      desc.addEventListener("input", () => { tool.description = desc.value; });
      const cond = el("input", { class: "tb-input tb-tool-cond", placeholder: "什么情况选它" });
      cond.value = tool.condition || "";
      cond.addEventListener("input", () => { tool.condition = cond.value; });
      const removeBtn = el("button", { class: "tb-mini-btn", type: "button", text: "✕", title: "移除工具" });
      removeBtn.addEventListener("click", () => {
        commit(() => entry.tools.splice(entry.tools.indexOf(tool), 1));
      });
      rows.appendChild(el("div", { class: "tb-tool-row" }, [name, desc, cond, removeBtn]));
    });
    const addBtn = el("button", { class: "tb-add", type: "button", text: "＋ 添加工具" });
    addBtn.addEventListener("click", () => {
      commit(() => {
        entry.tools = entry.tools || [];
        entry.tools.push({ tool_name: "", description: "", condition: "" });
      });
    });
    return el("div", { class: "tb-section tb-tools-section" }, [
      el("div", { class: "tb-section-title", text: "成员工具（LLM 判断时从这里选）" }),
      rows,
      addBtn,
    ]);
  }

  function renderRules(entry) {
    const rows = el("div");
    (entry.rules || []).forEach((rule) => {
      const kw = el("input", { class: "tb-input tb-rule-kw", placeholder: "触发词" });
      kw.value = rule.keyword || "";
      kw.addEventListener("input", () => { rule.keyword = kw.value; });
      const tool = toolInput(rule.tool, (value) => { rule.tool = value; });
      const removeBtn = el("button", { class: "tb-mini-btn", type: "button", text: "✕", title: "移除规则" });
      removeBtn.addEventListener("click", () => {
        commit(() => entry.rules.splice(entry.rules.indexOf(rule), 1));
      });
      rows.appendChild(el("div", { class: "tb-rule-row" }, [kw, tool, removeBtn]));
    });
    const addBtn = el("button", { class: "tb-add", type: "button", text: "＋ 添加规则" });
    addBtn.addEventListener("click", () => {
      commit(() => {
        entry.rules = entry.rules || [];
        entry.rules.push({ keyword: "", tool: "" });
      });
    });
    const defaultInput = toolInput(entry.default_tool, (value) => { entry.default_tool = value; });
    defaultInput.classList.add("tb-rule-default");
    return el("div", { class: "tb-section tb-rules-section" }, [
      el("div", { class: "tb-section-title", text: "规则 if/else（从上到下第一个命中生效）" }),
      rows,
      addBtn,
      el("div", { class: "tb-field", style: "margin-top: 10px;" }, [
        el("span", { text: "默认工具（都没命中时使用）" }),
        defaultInput,
      ]),
    ]);
  }

  // ---------- 事件与启动 ----------
  async function load() {
    const data = await endpoint("GET", "state");
    state.entries = data.entries || [];
    state.available_tools = data.available_tools || [];
    state.show_tool_used = !!data.show_tool_used;
    render();
  }

  async function save() {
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

  document.getElementById("showToolUsed").addEventListener("change", (event) => {
    state.show_tool_used = event.target.checked;
  });
  document.getElementById("save").addEventListener("click", save);
  document.getElementById("addEntry").addEventListener("click", addEntry);

  load().catch((err) => toast(err.message || "加载失败", true));
})();
