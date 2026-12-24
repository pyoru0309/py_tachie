// ===========================================================================
// 右パネルの区切り (アコーディオン) の開閉
// ===========================================================================
//
// index.html の `<details class="panel-fold" data-fold-id="...">` が 1 区切り。
// 開閉は <details> 標準の動きに任せ、ここでは
//   - 開閉状態を localStorage に保存し、次回起動時に戻す
//   - 各タブ先頭の「すべて開く / すべて閉じる」(data-fold-all) を配線する
// だけを行う。閉じた区切りの中身も DOM に残っているので、入力欄の値は
// 保存・再生・プレビュー・書き出しから従来どおり読まれる。
//
// 保存形式: { [data-fold-id]: true (開) / false (閉) }。保存の無い区切りは
// HTML の open 属性 (= 初期状態) のまま。

export const PANEL_FOLDS_STORAGE_KEY = "splite_anime_panel_folds";

function readStoredFolds() {
  try {
    const raw = localStorage.getItem(PANEL_FOLDS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    return {};
  }
}

function writeStoredFolds(map) {
  try {
    localStorage.setItem(PANEL_FOLDS_STORAGE_KEY, JSON.stringify(map));
  } catch (error) {
    /* ストレージが使えない環境では保存しない (開閉自体は動く) */
  }
}

function allFolds(root = document) {
  return root.querySelectorAll("details.panel-fold[data-fold-id]");
}

/** el を含む区切りが閉じていれば開く (コードから欄へフォーカス / スクロールする前に呼ぶ)。 */
export function revealFold(el) {
  const fold = el?.closest?.("details.panel-fold");
  if (fold && !fold.open) fold.open = true;
}

export function initPanelFolds() {
  const stored = readStoredFolds();
  for (const fold of allFolds()) {
    const saved = stored[fold.dataset.foldId];
    if (typeof saved === "boolean") fold.open = saved;
    // toggle は open が実際に変わったときだけ (非同期に) 飛ぶ。
    // 「すべて開く」でまとめて変えたときも 1 件ずつここを通る。
    fold.addEventListener("toggle", () => {
      const map = readStoredFolds();
      map[fold.dataset.foldId] = fold.open;
      writeStoredFolds(map);
    });
  }
  for (const button of document.querySelectorAll("[data-fold-all]")) {
    button.addEventListener("click", () => {
      const pane = button.closest("[data-control-pane]");
      const open = button.dataset.foldAll === "open";
      for (const fold of allFolds(pane || document)) fold.open = open;
    });
  }
}
