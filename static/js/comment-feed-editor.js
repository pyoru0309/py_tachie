// =============================================================================
// comment-feed-editor.js
//
// ビジュアライザ PARAMS の `type: "comment_feed"` 用エディタ (シーン設定ダイアログ内)。
// 視聴者名 / コメント群 / 切り替え表 を編集し、値は JSON を hidden input
// (`data-param-key` / `data-param-type="comment_feed"`) に持つ。編集のたびに hidden
// input から bubbling の "input" を投げるので、ダイアログ既存の event delegation
// (applySceneFieldsFromDialog) がそのまま state に書き戻す。保存・プレビュー・履歴は
// ダイアログを閉じたときに 1 回 (commitSceneFromDialog)。
//
// 仕様: dev_docs/plans/comment-feed.md §3 / §4 / §8.1
// =============================================================================

import { state } from "./state.js";
import { buttonMarkup } from "./utils.js";
import { parseTimeSec, formatTimeSec, normalizeOrder } from "./visualizers/comment-feed-core.js";

const ORDER_LABELS = {
  random: "ランダム",
  loop: "入力順 (くり返す)",
  once: "入力順に 1 回だけ",
};

function cloneFeed(value) {
  const raw = value && typeof value === "object" ? value : {};
  return {
    names: String(raw.names ?? ""),
    groups: (Array.isArray(raw.groups) ? raw.groups : [])
      .filter((g) => g && typeof g === "object")
      .map((g, i) => ({
        id: String(g.id || `g${i + 1}`),
        name: String(g.name ?? ""),
        rate: Number.isFinite(Number(g.rate)) ? Number(g.rate) : 30,
        order: normalizeOrder(g.order),
        comments: String(g.comments ?? ""),
      })),
    schedule: (Array.isArray(raw.schedule) ? raw.schedule : [])
      .filter((r) => r && typeof r === "object")
      .map((r) => ({ at: String(r.at ?? ""), groupId: String(r.groupId ?? "") })),
  };
}

function sortSchedule(rows) {
  // 解釈できる時刻は昇順、解釈できない行は末尾 (入力途中を消さない)。
  return rows
    .map((row, i) => ({ row, i, sec: parseTimeSec(row.at) }))
    .sort((a, b) => {
      if (a.sec == null && b.sec == null) return a.i - b.i;
      if (a.sec == null) return 1;
      if (b.sec == null) return -1;
      return a.sec - b.sec || a.i - b.i;
    })
    .map((x) => x.row);
}

function newGroupId(groups) {
  const used = new Set(groups.map((g) => g.id));
  let n = groups.length + 1;
  while (used.has(`g${n}`)) n += 1;
  return `g${n}`;
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "className") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k === "html") node.innerHTML = v;
    else node.setAttribute(k, v);
  }
  for (const child of children) if (child) node.append(child);
  return node;
}

/**
 * @param {string} paramKey PARAMS の key (通常 "feed")
 * @param {object} value 現在値 (params.feed)
 * @returns {HTMLElement} エディタのルート (hidden input を含む)
 */
export function buildCommentFeedEditor(paramKey, value) {
  const feed = cloneFeed(value);
  const root = el("div", { className: "comment-feed-editor" });
  const hidden = el("input", { type: "hidden" });
  hidden.dataset.paramKey = paramKey;
  hidden.dataset.paramType = "comment_feed";
  root.append(hidden);

  const emit = () => {
    hidden.value = JSON.stringify(feed);
    hidden.dispatchEvent(new Event("input", { bubbles: true }));
  };
  hidden.value = JSON.stringify(feed);

  // ---- 視聴者名 ----
  const namesArea = el("textarea", { rows: "5", spellcheck: "false" });
  namesArea.value = feed.names;
  namesArea.addEventListener("input", () => {
    feed.names = namesArea.value;
    emit();
  });
  root.append(el("section", { className: "comment-feed-section" }, [
    el("div", { className: "comment-feed-heading", text: "視聴者名" }),
    el("p", {
      className: "asset-hint",
      text: "1 行に 1 人。「名前 | 🐱」で絵文字アイコン、「名前 | fox.png」で assets/comment_icons/ の画像アイコン。指定なしは頭文字の丸",
    }),
    namesArea,
  ]));

  // ---- コメント群 ----
  const groupsWrap = el("div", { className: "comment-feed-groups" });
  const groupsSection = el("section", { className: "comment-feed-section" }, [
    el("div", { className: "comment-feed-heading", text: "コメント群" }),
    el("p", {
      className: "asset-hint",
      text: "1 行に 1 件。「名前 | 本文」でその人の発言に固定、本文中の \\n で改行。勢いは 1 分あたりの件数",
    }),
    groupsWrap,
  ]);
  const addGroupButton = el("button", { type: "button", className: "compact-action-button", html: buttonMarkup("add", "コメント群を追加") });
  groupsSection.append(addGroupButton);
  root.append(groupsSection);

  // ---- 切り替え表 ----
  const scheduleWrap = el("div", { className: "comment-feed-schedule" });
  const addRowButton = el("button", { type: "button", className: "compact-action-button", html: buttonMarkup("add", "行を追加") });
  const addAtPlayheadButton = el("button", {
    type: "button", className: "compact-action-button", html: buttonMarkup("schedule", "再生ヘッドの位置で追加"),
  });
  root.append(el("section", { className: "comment-feed-section" }, [
    el("div", { className: "comment-feed-heading", text: "切り替え (タイムラインの時刻 → 流すコメント群)" }),
    el("p", {
      className: "asset-hint",
      text: "時刻はタイムライン上の表示と同じ (例 1:30)。最初の行より前は最初の行の群。「(止める)」の区間は新しいコメントが来ない",
    }),
    scheduleWrap,
    el("div", { className: "comment-feed-actions" }, [addRowButton, addAtPlayheadButton]),
  ]));

  function renderSchedule() {
    scheduleWrap.innerHTML = "";
    if (feed.schedule.length === 0) {
      scheduleWrap.append(el("div", { className: "asset-hint", text: "行がないときは最初のコメント群を全区間で流します" }));
    }
    feed.schedule.forEach((row, index) => {
      const timeInput = el("input", { type: "text", placeholder: "0:00", inputmode: "decimal" });
      timeInput.value = row.at;
      timeInput.classList.toggle("is-invalid", parseTimeSec(row.at) == null);
      timeInput.addEventListener("input", () => {
        row.at = timeInput.value;
        timeInput.classList.toggle("is-invalid", parseTimeSec(row.at) == null);
        emit();
      });
      // 確定 (フォーカスが外れた) ときに時刻順へ並べ替える。打鍵中は並べ替えない。
      timeInput.addEventListener("change", () => {
        const sec = parseTimeSec(row.at);
        if (sec != null) row.at = formatTimeSec(sec);
        feed.schedule = sortSchedule(feed.schedule);
        renderSchedule();
        emit();
      });
      const groupSelect = el("select");
      for (const g of feed.groups) {
        const opt = el("option", { value: g.id, text: g.name || g.id });
        groupSelect.append(opt);
      }
      groupSelect.append(el("option", { value: "", text: "(止める)" }));
      groupSelect.value = feed.groups.some((g) => g.id === row.groupId) ? row.groupId : "";
      groupSelect.addEventListener("change", () => {
        row.groupId = groupSelect.value;
        emit();
      });
      const removeButton = el("button", { type: "button", className: "compact-action-button", html: buttonMarkup("delete", "削除") });
      removeButton.addEventListener("click", () => {
        feed.schedule.splice(index, 1);
        renderSchedule();
        emit();
      });
      scheduleWrap.append(el("div", { className: "comment-feed-schedule-row" }, [timeInput, groupSelect, removeButton]));
    });
  }

  function addScheduleRow(sec) {
    const lastGroup = feed.groups[0]?.id || "";
    feed.schedule.push({ at: formatTimeSec(sec), groupId: lastGroup });
    feed.schedule = sortSchedule(feed.schedule);
    renderSchedule();
    emit();
  }
  addRowButton.addEventListener("click", () => {
    const secs = feed.schedule.map((r) => parseTimeSec(r.at)).filter((v) => v != null);
    addScheduleRow(secs.length ? Math.max(...secs) + 30 : 0);
  });
  addAtPlayheadButton.addEventListener("click", () => {
    addScheduleRow(Math.max(0, Number(state.timeline?.currentSec) || 0));
  });

  function renderGroups() {
    groupsWrap.innerHTML = "";
    feed.groups.forEach((group, index) => {
      const nameInput = el("input", { type: "text", placeholder: `群 ${index + 1}` });
      nameInput.value = group.name;
      nameInput.addEventListener("input", () => {
        group.name = nameInput.value;
        emit();
      });
      // 群の名前は切り替え表の選択肢にも出るので、確定時に表を描き直す。
      nameInput.addEventListener("change", renderSchedule);
      const rateInput = el("input", { type: "number", min: "1", max: "600", step: "1" });
      rateInput.value = String(group.rate);
      rateInput.addEventListener("input", () => {
        const n = Number(rateInput.value);
        group.rate = Number.isFinite(n) ? Math.max(1, Math.min(600, n)) : 30;
        emit();
      });
      const orderSelect = el("select");
      for (const [value, text] of Object.entries(ORDER_LABELS)) orderSelect.append(el("option", { value, text }));
      orderSelect.value = group.order;
      orderSelect.title = "ランダム: 全件を一巡するまで同じコメントを出さない / 入力順: 上の行から順に出す"
        + " (この群に戻ってきたら続きから) / 1 回だけ: 出し切ったら、この群の区間は新しいコメントが来ない";
      orderSelect.addEventListener("change", () => {
        group.order = normalizeOrder(orderSelect.value);
        emit();
      });
      const removeButton = el("button", { type: "button", className: "compact-action-button", html: buttonMarkup("delete", "削除") });
      removeButton.addEventListener("click", () => {
        const [removed] = feed.groups.splice(index, 1);
        // この群を指していた切り替え行は「止める」に倒す (勝手に別の群へは振らない)。
        for (const row of feed.schedule) if (row.groupId === removed?.id) row.groupId = "";
        renderGroups();
        renderSchedule();
        emit();
      });
      const commentsArea = el("textarea", { rows: "6", spellcheck: "false" });
      commentsArea.value = group.comments;
      const countOf = () => String(group.comments || "").split(/\r?\n/).filter((l) => l.trim()).length;
      const title = el("strong", { text: `コメント群 #${index + 1} (${countOf()} 件)` });
      commentsArea.addEventListener("input", () => {
        group.comments = commentsArea.value;
        title.textContent = `コメント群 #${index + 1} (${countOf()} 件)`;
        emit();
      });
      const fileInput = el("input", { type: "file", accept: ".txt,text/plain" });
      fileInput.hidden = true;
      const loadButton = el("button", { type: "button", className: "compact-action-button", html: buttonMarkup("upload_file", "テキストから読み込む") });
      loadButton.addEventListener("click", () => fileInput.click());
      fileInput.addEventListener("change", async () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        const text = (await file.text()).replace(/^﻿/, "");
        group.comments = text;
        commentsArea.value = text;
        title.textContent = `コメント群 #${index + 1} (${countOf()} 件)`;
        fileInput.value = "";
        emit();
      });
      groupsWrap.append(el("div", { className: "telop-card comment-feed-group" }, [
        el("div", { className: "telop-card-header" }, [
          title,
          loadButton,
          removeButton,
          fileInput,
        ]),
        el("div", { className: "comment-feed-group-fields" }, [
          el("label", {}, [el("span", { text: "名前" }), nameInput]),
          el("label", {}, [el("span", { text: "勢い (件/分)" }), rateInput]),
          el("label", {}, [el("span", { text: "出す順番" }), orderSelect]),
        ]),
        commentsArea,
      ]));
    });
  }
  addGroupButton.addEventListener("click", () => {
    feed.groups.push({ id: newGroupId(feed.groups), name: `群 ${feed.groups.length + 1}`, rate: 30, order: "random", comments: "" });
    renderGroups();
    renderSchedule();
    emit();
  });

  renderGroups();
  renderSchedule();
  return root;
}
