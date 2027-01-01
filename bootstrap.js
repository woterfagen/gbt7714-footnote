/* global Zotero, Services */

var PLUGIN_ID = "gbt7714-footnote@zotero.local";
var STYLE_FILE = "gb-t-7714-2025-note-zh.csl";
var STYLE_ID = "https://zotero.local/styles/gb-t-7714-2025-note-zh";
var STYLE_TITLE = "GB/T 7714—2025（注释，双语·纸本优先）";
var STYLE_LOCALE = "zh-CN";
var TITLE = "GB/T 7714-2025 脚注";

var XHTML_NS = "http://www.w3.org/1999/xhtml";

var rootURI = "";
var windowListener = null;
var mainWindowCleanups = new WeakMap();
var dialogCleanups = new WeakMap();

var ITEM_MENU_ID = "gbt7714-footnote-itemmenu";
var ITEM_MENU_VARIANTS_ID = "gbt7714-footnote-itemmenu-variants";
var TOOLS_MENU_ID = "gbt7714-footnote-toolsmenu";
var TOOLS_MENU_VARIANTS_ID = "gbt7714-footnote-toolsmenu-variants";
var DIALOG_BOX_ID = "gbt7714-footnote-box";
var DIALOG_CHECK_ID = "gbt7714-footnote-per-item";
var DIALOG_BUTTON_ID = "gbt7714-footnote-copy-button";
var DIALOG_VARIANTS_BUTTON_ID = "gbt7714-footnote-variants-button";
var VARIANT_OVERLAY_ID = "gbt7714-footnote-variants-overlay";

function log(msg) {
  try {
    Zotero.debug(`[${TITLE}] ${msg}`);
  } catch (e) {
    // ignore
  }
}

function logError(e) {
  try {
    Zotero.logError(e);
  } catch (err) {
    log(e && (e.stack || e));
  }
}

/* -------------------------------------------------------------------------- */
/* Lifecycle                                                                  */
/* -------------------------------------------------------------------------- */

async function startup({ id, version, rootURI: uri }) {
  rootURI = uri;
  try {
    await Zotero.initializationPromise;
    try {
      await Zotero.uiReadyPromise;
    } catch (e) {
      // ignore
    }
    installWindowListener();
    for (let win of Zotero.getMainWindows()) {
      onMainWindowLoad({ window: win });
    }
    try {
      let enumerator = Services.wm.getEnumerator(null);
      while (enumerator.hasMoreElements()) {
        let win = enumerator.getNext();
        if (isBibliographyWindow(win)) {
          injectBibliographyWindow(win).catch(logError);
        }
      }
    } catch (e) {
      logError(e);
    }
    try {
      await getNoteStyle();
    } catch (e) {
      logError(e);
    }
  } catch (e) {
    logError(e);
  }
}

function shutdown() {
  uninstallWindowListener();
  try {
    for (let win of Zotero.getMainWindows()) {
      removeMainWindowUI(win);
    }
  } catch (e) {
    logError(e);
  }
  try {
    let enumerator = Services.wm.getEnumerator(null);
    while (enumerator.hasMoreElements()) {
      let win = enumerator.getNext();
      let cleanup = dialogCleanups.get(win);
      if (cleanup) {
        dialogCleanups.delete(win);
        try {
          cleanup();
        } catch (e) {
          logError(e);
        }
      }
    }
  } catch (e) {
    logError(e);
  }
  mainWindowCleanups = new WeakMap();
  dialogCleanups = new WeakMap();
}

function onMainWindowLoad({ window: win }) {
  try {
    injectMainWindowUI(win);
  } catch (e) {
    logError(e);
  }
}

function onMainWindowUnload({ window: win }) {
  try {
    removeMainWindowUI(win);
  } catch (e) {
    logError(e);
  }
}

/* -------------------------------------------------------------------------- */
/* Style                                                                      */
/* -------------------------------------------------------------------------- */

function findOurStyle() {
  let style = Zotero.Styles.get(STYLE_ID);
  if (style) return style;
  try {
    return Zotero.Styles.getVisible().find(
      (s) => s.styleID === STYLE_ID || s.title === STYLE_TITLE
    );
  } catch (e) {
    return null;
  }
}

async function getNoteStyle() {
  await Zotero.Styles.init();

  // 每次启动都覆盖安装插件自带的样式，确保插件升级后 CSL 也跟着更新。
  let csl = await Zotero.File.getResourceAsync(rootURI + STYLE_FILE);
  if (!csl) {
    throw new Error("找不到插件内置的 CSL 样式文件：" + STYLE_FILE);
  }
  try {
    await Zotero.Styles.install({ string: csl }, STYLE_TITLE, true, { replace: true });
  } catch (e) {
    // 安装失败时仍尝试使用已安装的旧版，至少让复制功能可用。
    logError(e);
  }

  let style = findOurStyle();
  if (!style) {
    // 最后兜底：任何 GB/T 7714 注释样式
    style = Zotero.Styles.getVisible().find(
      (s) => s.class === "note" && /GB\/T\s*7714/.test(s.title || "")
    );
  }
  if (!style) {
    throw new Error("无法安装 GB/T 7714-2025 注释样式");
  }
  return style;
}

/* -------------------------------------------------------------------------- */
/* Items / formatting                                                         */
/* -------------------------------------------------------------------------- */

function isRegularItem(item) {
  try {
    return !!item && typeof item.isRegularItem === "function" && item.isRegularItem();
  } catch (e) {
    return false;
  }
}

/**
 * 附件、笔记（子条目）自动替换为其父条目；独立附件/笔记忽略。
 */
function resolveRegularItems(rawItems) {
  let out = [];
  let seen = new Set();
  for (let item of rawItems || []) {
    if (!item) continue;
    let target = item;
    try {
      if (!item.isRegularItem()) {
        if (item.parentItem) {
          target = item.parentItem;
        } else if (item.parentID) {
          target = Zotero.Items.get(item.parentID);
        } else {
          continue;
        }
        if (!isRegularItem(target) && target && item.parentID) {
          target = Zotero.Items.get(item.parentID);
        }
      }
    } catch (e) {
      continue;
    }
    if (!isRegularItem(target)) continue;
    if (seen.has(target.id)) continue;
    seen.add(target.id);
    out.push(target);
  }
  return out;
}

function syntheticCitation(ids) {
  return {
    citationItems: ids.map((id) => ({ id })),
    properties: {},
  };
}

async function buildFootnotes(style, items, perItem) {
  let csl = style.getCiteProc(STYLE_LOCALE, "text");
  try {
    csl.updateItems(items.map((item) => item.id));
    let make = (ids) => csl.previewCitationCluster(syntheticCitation(ids), [], [], "text");
    let raw;
    if (perItem) {
      raw = items.map((item) => make([item.id]));
    } else {
      raw = [make(items.map((item) => item.id))];
    }
    let result = raw.map((s) => (s || "").trim()).filter(Boolean);
    if (!result.length) {
      throw new Error("所选文献缺少可用于生成脚注的题录信息。");
    }
    return result;
  } finally {
    try {
      csl.free();
    } catch (e) {
      // ignore
    }
  }
}

async function copyFootnotes(win, items, { perItem = true, style = null } = {}) {
  items = resolveRegularItems(items);
  if (!items.length) {
    throw new Error("没有选中可引用的文献条目。");
  }
  let useStyle = style || (await getNoteStyle());
  let footnotes = await buildFootnotes(useStyle, items, perItem);
  Zotero.Utilities.Internal.copyTextToClipboard(footnotes.join("\n"));
  return footnotes;
}

/* -------------------------------------------------------------------------- */
/* All standard-compliant variants                                            */
/* -------------------------------------------------------------------------- */

var itemToCSLSystem = null;

function itemToCSL(item) {
  if (!itemToCSLSystem) {
    itemToCSLSystem = new Zotero.Cite.System({});
  }
  let csl = itemToCSLSystem.retrieveItem(item);
  if (!csl) {
    throw new Error("无法把条目转换为 CSL 数据。");
  }
  return csl;
}

function isElectronicItemType(type) {
  return [
    "article",
    "post",
    "post-weblog",
    "webpage",
    "dataset",
    "software",
  ].includes(type);
}

function isElectronicCarrier(medium) {
  return /^(MT|DK|CD|OL|MM)$/i.test(String(medium || "").trim());
}

function isFirstEdition(edition) {
  let s = String(edition || "").trim().toLowerCase().replace(/\s+/g, "");
  s = s.replace(/[.。]/g, "");
  s = s.replace(/^第/, "").replace(/版$/, "");
  s = s.replace(/^一/, "1");
  s = s.replace(/^first/, "1st");
  return /^(0*1|1st)(edition|ed)?$/.test(s);
}

function openVariantField(csl, key) {
  if (key === "translator") {
    return Array.isArray(csl.translator) && csl.translator.length > 0;
  }
  if (key === "edition") {
    return !!csl.edition && isFirstEdition(csl.edition);
  }
  if (key === "medium") {
    return !!csl.medium && !isElectronicItemType(csl.type) && !isElectronicCarrier(csl.medium);
  }
  if (key === "URL") {
    return (
      !!csl.URL &&
      !isElectronicItemType(csl.type) &&
      !isElectronicCarrier(csl.medium) &&
      !!csl.medium
    );
  }
  if (key === "DOI") {
    return !!csl.DOI && (isElectronicItemType(csl.type) || !!csl.medium);
  }
  return false;
}

function getVariantGroups(csl) {
  let groups = [];
  if (openVariantField(csl, "translator")) {
    groups.push({ key: "translator", label: "其他责任者（译者）" });
  }
  if (openVariantField(csl, "edition")) {
    groups.push({ key: "edition", label: "第1版" });
  }
  if (openVariantField(csl, "medium")) {
    groups.push({ key: "medium", label: "载体/开本" });
  }
  if (openVariantField(csl, "URL")) {
    groups.push({ key: "URL", label: "URL" });
  }
  if (openVariantField(csl, "DOI")) {
    groups.push({ key: "DOI", label: "DOI" });
  }
  return groups;
}

function removeVariantField(csl, key) {
  if (key === "translator") delete csl.translator;
  else if (key === "edition") delete csl.edition;
  else if (key === "medium") delete csl.medium;
  else if (key === "URL") delete csl.URL;
  else if (key === "DOI") delete csl.DOI;
}

function countSetBits(n) {
  let count = 0;
  while (n) {
    count += n & 1;
    n >>>= 1;
  }
  return count;
}

/**
 * 枚举所有“标准允许省略”的组合。这里只做内存中的 CSL-JSON 复制，
 * 不修改 Zotero 中的条目。
 */
function enumerateVariantCSL(csl) {
  let groups = getVariantGroups(csl);
  let variants = [];
  let n = groups.length;
  for (let removedCount = 0; removedCount <= n; removedCount++) {
    for (let mask = 0; mask < 1 << n; mask++) {
      if (countSetBits(mask) !== removedCount) continue;
      let clone = JSON.parse(JSON.stringify(csl));
      let removed = [];
      for (let i = 0; i < n; i++) {
        if (mask & (1 << i)) {
          removeVariantField(clone, groups[i].key);
          removed.push(groups[i].label);
        }
      }
      variants.push({ csl: clone, removed });
    }
  }
  return { groups, variants };
}

async function buildVariantGroups(style, items) {
  let cslMap = Object.create(null);
  let all = [];
  let plans = [];
  let counter = 0;

  for (let item of items) {
    let base = itemToCSL(item);
    let plan = enumerateVariantCSL(base);
    let descriptors = [];
    for (let entry of plan.variants) {
      let variant = entry.csl;
      let id = "v" + ++counter;
      variant.id = id;
      cslMap[id] = variant;
      let descriptor = { id, removed: entry.removed };
      descriptors.push(descriptor);
      all.push(descriptor);
    }
    plans.push({
      title: base.title || "（无题名）",
      descriptors,
    });
  }

  if (!all.length) return [];

  let localeXml = Zotero.Cite.Locale.get(STYLE_LOCALE);
  if (!localeXml) {
    throw new Error("无法读取 CSL 本地化文件：" + STYLE_LOCALE);
  }
  let xml = style.getXML();
  try {
    if (style._eventToEventTitle) {
      xml = style._eventToEventTitle(xml) || xml;
    }
  } catch (e) {
    logError(e);
  }

  let sys = {
    retrieveItem: (id) => cslMap[String(id)],
    retrieveLocale: () => localeXml,
  };
  let engine = new Zotero.CiteProc.CSL.Engine(sys, xml, STYLE_LOCALE, false);
  try {
    engine.setOutputFormat("text");
    if (engine.opt && engine.opt.development_extensions) {
      engine.opt.development_extensions.wrap_url_and_doi = true;
      engine.opt.development_extensions.parse_names = false;
    }
    engine.updateItems(all.map((d) => d.id));
    for (let descriptor of all) {
      let raw = engine.previewCitationCluster(
        { citationItems: [{ id: descriptor.id }], properties: {} },
        [],
        [],
        "text"
      );
      descriptor.text = (raw || "").trim();
    }
  } finally {
    try {
      if (engine.free) engine.free();
    } catch (e) {
      // ignore
    }
  }

  let result = [];
  for (let plan of plans) {
    let seen = new Set();
    let variants = [];
    for (let descriptor of plan.descriptors) {
      let text = (descriptor.text || "").trim();
      if (!text || seen.has(text)) continue;
      seen.add(text);
      variants.push({
        text,
        removed: descriptor.removed,
        full: descriptor.removed.length === 0,
      });
    }
    if (variants.length) {
      result.push({ title: plan.title, variants });
    }
  }
  return result;
}

function htmlElement(doc, tag, style, text) {
  let node = doc.createElementNS(XHTML_NS, tag);
  if (style) node.setAttribute("style", style);
  if (text != null) node.textContent = text;
  return node;
}

function flashCopyButton(win, button, text) {
  let original = button.textContent;
  button.textContent = text;
  button.disabled = true;
  win.setTimeout(() => {
    try {
      button.textContent = original;
      button.disabled = false;
    } catch (e) {
      // ignore
    }
  }, 1500);
}

function closeVariantPicker(win) {
  try {
    let overlay = win && win.document
      ? win.document.getElementById(VARIANT_OVERLAY_ID)
      : null;
    if (overlay) overlay.remove();
  } catch (e) {
    // ignore
  }
}

function showVariantPicker(win, groups) {
  let doc = win.document;
  closeVariantPicker(win);

  let overlay = htmlElement(
    doc,
    "div",
    "position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.48);"
      + "display:flex;align-items:center;justify-content:center;padding:24px;"
      + "box-sizing:border-box;"
  );
  overlay.id = VARIANT_OVERLAY_ID;

  let panel = htmlElement(
    doc,
    "div",
    "width:min(840px,100%);max-height:88vh;display:flex;flex-direction:column;"
      + "background:#ffffff;color:#202124;border-radius:10px;"
      + "box-shadow:0 18px 60px rgba(0,0,0,.35);"
      + "font-family:system-ui,-apple-system,'Segoe UI','Microsoft YaHei',sans-serif;"
      + "font-size:14px;line-height:1.55;overflow:hidden;"
  );

  let header = htmlElement(
    doc,
    "div",
    "padding:16px 20px 10px;border-bottom:1px solid #e6e8eb;"
  );
  header.appendChild(
    htmlElement(doc, "div", "font-size:18px;font-weight:700;", `${TITLE} · 所有可选写法`)
  );
  header.appendChild(
    htmlElement(
      doc,
      "div",
      "margin-top:4px;color:#5f6368;font-size:12px;",
      "每个条目从完整到精简排列；只省略标准允许省去的项目。点击“复制”即可逐条使用。"
    )
  );
  panel.appendChild(header);

  let body = htmlElement(doc, "div", "padding:14px 20px 18px;overflow:auto;");
  let itemNumber = 0;
  for (let group of groups) {
    itemNumber++;
    let heading = htmlElement(
      doc,
      "div",
      "display:flex;align-items:center;justify-content:space-between;gap:12px;"
        + "margin:16px 0 8px;"
    );
    heading.appendChild(
      htmlElement(
        doc,
        "div",
        "font-weight:700;word-break:break-word;",
        `${itemNumber}. ${group.title}`
      )
    );

    let copyAllButton = htmlElement(
      doc,
      "button",
      "flex:0 0 auto;padding:4px 10px;border:1px solid #c9cdd2;border-radius:5px;"
        + "background:#ffffff;color:#202124;cursor:pointer;font-size:12px;",
      "复制本条全部"
    );
    copyAllButton.type = "button";
    copyAllButton.addEventListener("click", () => {
      try {
        Zotero.Utilities.Internal.copyTextToClipboard(
          group.variants.map((variant) => variant.text).join("\n")
        );
        flashCopyButton(win, copyAllButton, "已复制 √");
      } catch (e) {
        handleError(win, e);
      }
    });
    heading.appendChild(copyAllButton);
    body.appendChild(heading);

    let variantNumber = 0;
    for (let variant of group.variants) {
      variantNumber++;
      let card = htmlElement(
        doc,
        "div",
        "border:1px solid #e4e6e8;border-radius:8px;padding:10px 12px;"
          + "margin:8px 0;background:#fafbfc;"
      );
      let cardHeader = htmlElement(
        doc,
        "div",
        "display:flex;align-items:center;justify-content:space-between;gap:12px;"
      );
      let label = variant.removed.length
        ? `变体 ${variantNumber} · 省略：${variant.removed.join("、")}`
        : `变体 ${variantNumber} · 完整格式`;
      cardHeader.appendChild(
        htmlElement(doc, "div", "font-size:12px;color:#5f6368;", label)
      );

      let copyButton = htmlElement(
        doc,
        "button",
        "flex:0 0 auto;padding:4px 12px;border:1px solid #1a73e8;border-radius:5px;"
          + "background:#1a73e8;color:#ffffff;cursor:pointer;font-size:12px;",
        "复制"
      );
      copyButton.type = "button";
      copyButton.addEventListener("click", () => {
        try {
          Zotero.Utilities.Internal.copyTextToClipboard(variant.text);
          flashCopyButton(win, copyButton, "已复制 √");
        } catch (e) {
          handleError(win, e);
        }
      });
      cardHeader.appendChild(copyButton);
      card.appendChild(cardHeader);

      card.appendChild(
        htmlElement(
          doc,
          "div",
          "margin-top:7px;font-family:ui-monospace,'Cascadia Mono',Consolas,monospace;"
            + "font-size:13px;line-height:1.65;white-space:pre-wrap;"
            + "word-break:break-word;overflow-wrap:anywhere;",
          variant.text
        )
      );
      body.appendChild(card);
    }
  }
  panel.appendChild(body);

  let footer = htmlElement(
    doc,
    "div",
    "padding:12px 20px;border-top:1px solid #e6e8eb;display:flex;"
      + "align-items:center;justify-content:space-between;gap:12px;background:#fafbfc;"
  );
  footer.appendChild(
    htmlElement(
      doc,
      "div",
      "color:#5f6368;font-size:12px;line-height:1.5;",
      "作者、题名、出版项、年份等必备项不会省略。第1版、其他责任者、载体/开本、非电子资源的 URL、电子资源的 DOI 可按需省略。"
    )
  );

  let closeButton = htmlElement(
    doc,
    "button",
    "flex:0 0 auto;padding:7px 18px;border:1px solid #c9cdd2;border-radius:6px;"
      + "background:#ffffff;color:#202124;cursor:pointer;font-size:14px;",
    "关闭"
  );
  closeButton.type = "button";
  footer.appendChild(closeButton);
  panel.appendChild(footer);
  overlay.appendChild(panel);

  let closed = false;
  function cleanup() {
    if (closed) return;
    closed = true;
    try {
      doc.removeEventListener("keydown", onKey, true);
    } catch (e) {
      // ignore
    }
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
  }
  function onKey(event) {
    if (event.key === "Escape") {
      event.preventDefault();
      cleanup();
    }
  }
  closeButton.addEventListener("click", cleanup);
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) cleanup();
  });
  doc.addEventListener("keydown", onKey, true);
  doc.documentElement.appendChild(overlay);
  try {
    closeButton.focus();
  } catch (e) {
    // ignore
  }
}

async function openVariantPickerForSelection(win) {
  let items = await getSelectedLibraryItems();
  if (!items.length) {
    Services.prompt.alert(
      win,
      TITLE,
      "没有选中可用于生成脚注的文献条目。\n请在主窗口选中文献，或选中一个包含文献的集合。"
    );
    return;
  }
  let style = await getNoteStyle();
  let groups = await buildVariantGroups(style, items);
  if (!groups.length) {
    throw new Error("所选文献缺少可用于生成脚注的题录信息。");
  }
  showVariantPicker(win, groups);
}

/* -------------------------------------------------------------------------- */
/* Main window UI                                                             */
/* -------------------------------------------------------------------------- */

function hasCopyableSelection(win) {
  try {
    let zp = win.ZoteroPane;
    if (!zp || !zp.getSelectedItems) return false;
    return resolveRegularItems(zp.getSelectedItems()).length > 0;
  } catch (e) {
    return false;
  }
}

async function getSelectedLibraryItems() {
  let zp = Zotero.getActiveZoteroPane();
  if (!zp) return [];
  let raw = [];
  try {
    raw = zp.getSelectedItems ? zp.getSelectedItems() : [];
  } catch (e) {
    raw = [];
  }
  if (!raw || !raw.length) {
    let hasCollection = false;
    try {
      hasCollection =
        ((zp.getSelectedCollections && zp.getSelectedCollections().length) || 0) > 0 ||
        ((zp.getSelectedSavedSearches && zp.getSelectedSavedSearches().length) || 0) > 0;
    } catch (e) {
      hasCollection = false;
    }
    if (hasCollection && zp.getUnfilteredItems) {
      try {
        raw = await zp.getUnfilteredItems();
      } catch (e) {
        raw = [];
      }
    }
  }
  return resolveRegularItems(raw);
}

function showStatus(win, text) {
  try {
    let pw = new Zotero.ProgressWindow({ closeOnClick: true });
    pw.changeHeadline(text);
    pw.show();
    pw.startCloseTimer(2500);
  } catch (e) {
    log("提示窗口创建失败：" + (e && e.message || e));
  }
}

function handleError(win, e) {
  logError(e);
  let msg = e && e.message ? e.message : String(e);
  try {
    Services.prompt.alert(win, TITLE, "操作失败：" + msg);
  } catch (err) {
    // ignore
  }
}

function injectMainWindowUI(win) {
  if (!win || !win.document) return;
  if (mainWindowCleanups.has(win)) return;
  let doc = win.document;
  let cleanupFns = [];

  // 条目右键菜单：追加到末尾（避免打乱 Zotero 自身的菜单项下标）
  let itemMenu = doc.getElementById("zotero-itemmenu");
  if (itemMenu && !doc.getElementById(ITEM_MENU_ID)) {
    let mi = doc.createXULElement("menuitem");
    mi.id = ITEM_MENU_ID;
    mi.setAttribute("label", `复制 ${TITLE}`);
    let onCommand = () => {
      copySelectedFromMenus(win).catch((e) => handleError(win, e));
    };
    let onShowing = () => {
      mi.hidden = !hasCopyableSelection(win);
    };
    mi.addEventListener("command", onCommand);
    itemMenu.addEventListener("popupshowing", onShowing);
    itemMenu.appendChild(mi);
    cleanupFns.push(() => {
      try {
        mi.removeEventListener("command", onCommand);
      } catch (e) {
        // ignore
      }
      try {
        itemMenu.removeEventListener("popupshowing", onShowing);
      } catch (e) {
        // ignore
      }
      try {
        mi.remove();
      } catch (e) {
        // ignore
      }
    });
  }

  // 条目右键菜单：查看所有可选写法
  if (itemMenu && !doc.getElementById(ITEM_MENU_VARIANTS_ID)) {
    let mi = doc.createXULElement("menuitem");
    mi.id = ITEM_MENU_VARIANTS_ID;
    mi.setAttribute("label", `查看所有 ${TITLE} 写法…`);
    let onCommand = () => {
      openVariantPickerForSelection(win).catch((e) => handleError(win, e));
    };
    let onShowing = () => {
      mi.hidden = !hasCopyableSelection(win);
    };
    mi.addEventListener("command", onCommand);
    itemMenu.addEventListener("popupshowing", onShowing);
    itemMenu.appendChild(mi);
    cleanupFns.push(() => {
      try {
        mi.removeEventListener("command", onCommand);
      } catch (e) {
        // ignore
      }
      try {
        itemMenu.removeEventListener("popupshowing", onShowing);
      } catch (e) {
        // ignore
      }
      try {
        mi.remove();
      } catch (e) {
        // ignore
      }
    });
  }

  // 工具菜单：追加到末尾
  let toolsPopup = doc.getElementById("menu_ToolsPopup");
  if (toolsPopup && !doc.getElementById(TOOLS_MENU_ID)) {
    let mi = doc.createXULElement("menuitem");
    mi.id = TOOLS_MENU_ID;
    mi.setAttribute("label", `复制 ${TITLE}`);
    let onCommand = () => {
      copySelectedFromMenus(win).catch((e) => handleError(win, e));
    };
    mi.addEventListener("command", onCommand);
    toolsPopup.appendChild(mi);
    cleanupFns.push(() => {
      try {
        mi.removeEventListener("command", onCommand);
      } catch (e) {
        // ignore
      }
      try {
        mi.remove();
      } catch (e) {
        // ignore
      }
    });
  }

  if (toolsPopup && !doc.getElementById(TOOLS_MENU_VARIANTS_ID)) {
    let mi = doc.createXULElement("menuitem");
    mi.id = TOOLS_MENU_VARIANTS_ID;
    mi.setAttribute("label", `查看所有 ${TITLE} 写法…`);
    let onCommand = () => {
      openVariantPickerForSelection(win).catch((e) => handleError(win, e));
    };
    mi.addEventListener("command", onCommand);
    toolsPopup.appendChild(mi);
    cleanupFns.push(() => {
      try {
        mi.removeEventListener("command", onCommand);
      } catch (e) {
        // ignore
      }
      try {
        mi.remove();
      } catch (e) {
        // ignore
      }
    });
  }

  if (cleanupFns.length) {
    mainWindowCleanups.set(win, () => {
      for (let fn of cleanupFns) {
        try {
          fn();
        } catch (e) {
          logError(e);
        }
      }
    });
  }
}

function removeMainWindowUI(win) {
  closeVariantPicker(win);
  let cleanup = mainWindowCleanups.get(win);
  if (!cleanup) return;
  mainWindowCleanups.delete(win);
  try {
    cleanup();
  } catch (e) {
    logError(e);
  }
}

async function copySelectedFromMenus(win) {
  let items = await getSelectedLibraryItems();
  if (!items.length) {
    Services.prompt.alert(
      win,
      TITLE,
      "没有选中可用于生成脚注的文献条目。\n请在主窗口选中文献，或选中一个包含文献的集合。"
    );
    return;
  }
  let style = await getNoteStyle();
  let footnotes = await copyFootnotes(win, items, { perItem: true, style });
  showStatus(win, `已复制 ${footnotes.length} 条 ${TITLE}`);
}

/* -------------------------------------------------------------------------- */
/* Bibliography dialog                                                        */
/* -------------------------------------------------------------------------- */

function isBibliographyWindow(win) {
  try {
    let href = (win.location && win.location.href) || "";
    return href.startsWith("chrome://zotero/content/bibliography.xhtml");
  } catch (e) {
    return false;
  }
}

function installWindowListener() {
  if (windowListener) return;
  windowListener = {
    onOpenWindow(xulWindow) {
      try {
        let win = xulWindow.docShell.domWindow;
        if (!win) return;
        let check = () => {
          try {
            if (isBibliographyWindow(win)) {
              injectBibliographyWindow(win).catch(logError);
            }
          } catch (e) {
            logError(e);
          }
        };
        win.addEventListener("load", function onLoad() {
          try {
            win.removeEventListener("load", onLoad);
          } catch (e) {
            // ignore
          }
          check();
        });
        if (win.document && win.document.readyState === "complete") {
          check();
        }
      } catch (e) {
        logError(e);
      }
    },
    onCloseWindow() {},
    onWindowTitleChange() {},
  };
  Services.wm.addListener(windowListener);
}

function uninstallWindowListener() {
  if (!windowListener) return;
  try {
    Services.wm.removeListener(windowListener);
  } catch (e) {
    // ignore
  }
  windowListener = null;
}

async function syncDialogStyle(win, style) {
  let doc = win.document;
  let cfg = doc.getElementById("style-configurator");
  if (!cfg) return;
  try {
    let ids = [];
    try {
      ids = Array.from(cfg.styles || []);
    } catch (e) {
      ids = [];
    }
    if (!ids.includes(style.styleID)) return;
    cfg.style = style.styleID;
    cfg.locale = STYLE_LOCALE;
    try {
      cfg.displayAs = "footnotes";
    } catch (e) {
      // ignore
    }
    let ev = new win.CustomEvent("select", {
      detail: { type: "style" },
      bubbles: true,
      cancelable: true,
    });
    cfg.dispatchEvent(ev);
  } catch (e) {
    log("同步对话框样式失败：" + (e && e.message || e));
  }
}

function flashButton(button, text) {
  try {
    let old = button.getAttribute("label");
    button.setAttribute("label", text || "已复制 √");
    button.disabled = true;
    button.ownerDocument.defaultView.setTimeout(() => {
      try {
        button.setAttribute("label", old);
        button.disabled = false;
      } catch (e) {
        // ignore
      }
    }, 1800);
  } catch (e) {
    // ignore
  }
}

async function onDialogCopy(win, button, checkbox) {
  try {
    let items = await getSelectedLibraryItems();
    if (!items.length) {
      Services.prompt.alert(
        win,
        TITLE,
        "没有选中可用于生成脚注的文献条目。\n请关闭对话框，在主窗口选中文献（或选中包含文献的集合）后再试。"
      );
      return;
    }
    let style = await getNoteStyle();
    await syncDialogStyle(win, style);
    let perItem = checkbox.checked;
    await copyFootnotes(win, items, { perItem, style });
    flashButton(button, perItem ? "已复制 √" : "已复制（合并）√");
  } catch (e) {
    handleError(win, e);
  }
}

async function injectBibliographyWindow(win) {
  let doc;
  try {
    doc = win.document;
    if (!doc) return;
    if (win.isLoadedPromise) {
      try {
        await win.isLoadedPromise;
      } catch (e) {
        // ignore
      }
    }
    if (!doc || doc.getElementById(DIALOG_BOX_ID)) return;
    let container = doc.getElementById("zotero-bibliography-container");
    if (!container) return;

    let box = doc.createXULElement("groupbox");
    box.id = DIALOG_BOX_ID;
    box.className = "radio-col";
    box.style.marginTop = "10px";

    let label = doc.createElementNS(XHTML_NS, "label");
    label.textContent = `${TITLE}（按文献条目信息，直接复制到剪贴板）`;
    label.style.fontWeight = "600";
    box.appendChild(label);

    let checkbox = doc.createXULElement("checkbox");
    checkbox.id = DIALOG_CHECK_ID;
    checkbox.setAttribute("label", "每条文献单独输出一条脚注（取消勾选则合并为一条）");
    checkbox.checked = true;
    box.appendChild(checkbox);

    let hint = doc.createElementNS(XHTML_NS, "label");
    hint.textContent =
      "使用内置《GB/T 7714—2025（注释，双语·纸本优先）》样式：图书等纸本默认不再因网址追加 /OL；仅网站、网页、数据集、预印本等自动按电子资源处理。电子图书/期刊需在条目的“其他 / Extra”中加一行 Medium: OL 才会输出 /OL。输出为纯文本，每条脚注不带编号，直接粘贴到 Word 脚注即可。需要省略第1版、载体/开本、URL、DOI、译者等可选项时，点“查看所有写法”。";
    hint.style.fontSize = "12px";
    hint.style.opacity = "0.8";
    hint.style.whiteSpace = "normal";
    hint.style.marginTop = "4px";
    box.appendChild(hint);

    let buttonRow = doc.createXULElement("hbox");
    buttonRow.setAttribute("align", "center");
    buttonRow.style.marginTop = "6px";

    let button = doc.createXULElement("button");
    button.id = DIALOG_BUTTON_ID;
    button.setAttribute("label", "复制 GB/T 7714-2025 脚注");
    button.addEventListener("command", () => {
      onDialogCopy(win, button, checkbox).catch((e) => handleError(win, e));
    });
    buttonRow.appendChild(button);

    let variantsButton = doc.createXULElement("button");
    variantsButton.id = DIALOG_VARIANTS_BUTTON_ID;
    variantsButton.setAttribute("label", "查看所有写法 / 变体…");
    variantsButton.style.marginLeft = "8px";
    variantsButton.addEventListener("command", () => {
      openVariantPickerForSelection(win).catch((e) => handleError(win, e));
    });
    buttonRow.appendChild(variantsButton);
    box.appendChild(buttonRow);

    container.appendChild(box);

    // 让对话框高度适应新增区域
    try {
      let fl = win.Zotero_File_Interface_Bibliography;
      if (fl && fl.updateWindowSize) {
        win.setTimeout(() => {
          try {
            fl.updateWindowSize();
          } catch (e) {
            // ignore
          }
        }, 0);
      } else if (win.sizeToContent) {
        win.sizeToContent();
      }
    } catch (e) {
      // ignore
    }

    let onUnload = () => {
      try {
        box.remove();
      } catch (e) {
        // ignore
      }
      dialogCleanups.delete(win);
    };
    win.addEventListener("unload", onUnload, { once: true });
    dialogCleanups.set(win, () => {
      try {
        win.removeEventListener("unload", onUnload);
      } catch (e) {
        // ignore
      }
      try {
        box.remove();
      } catch (e) {
        // ignore
      }
    });
  } catch (e) {
    logError(e);
  }
}
