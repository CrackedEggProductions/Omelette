const ui = {
  syncStatus: document.querySelector("#sync-status"),
  refreshButton: document.querySelector("#refresh-comments-button"),
  dismissAllButton: document.querySelector("#dismiss-all-comments-button"),
  pollIntervalSelect: document.querySelector("#poll-interval-select"),
  pageStatusStrip: document.querySelector("#page-status-strip"),
  statusFilterGroup: document.querySelector("#status-filter-group"),
  threadFilterSelect: document.querySelector("#thread-filter-select"),
  pageFilterSelect: document.querySelector("#page-filter-select"),
  searchInput: document.querySelector("#search-comments-input"),
  queueCount: document.querySelector("#queue-count"),
  queueList: document.querySelector("#queue-list"),
  emptyState: document.querySelector("#empty-state"),
  commentDetail: document.querySelector("#comment-detail"),
  detailPageName: document.querySelector("#detail-page-name"),
  detailAuthorName: document.querySelector("#detail-author-name"),
  detailStatusBadge: document.querySelector("#detail-status-badge"),
  detailCreatedAt: document.querySelector("#detail-created-at"),
  detailCommentMessage: document.querySelector("#detail-comment-message"),
  detailPostMessage: document.querySelector("#detail-post-message"),
  detailPostLink: document.querySelector("#detail-post-link"),
  detailCommentLink: document.querySelector("#detail-comment-link"),
  replyTextInput: document.querySelector("#reply-text-input"),
  replyStatus: document.querySelector("#reply-status"),
  moderationStatus: document.querySelector("#moderation-status"),
  sendReplyButton: document.querySelector("#send-reply-button"),
  dismissCommentButton: document.querySelector("#dismiss-comment-button"),
  reopenCommentButton: document.querySelector("#reopen-comment-button"),
  moderationButtons: [...document.querySelectorAll("[data-moderation-action]")],
  reactionButtons: [...document.querySelectorAll("[data-reaction-type]")]
};

const state = {
  data: null,
  selectedCommentId: "",
  statusFilter: "open",
  threadFilter: "all",
  pageFilter: "all",
  searchQuery: "",
  refreshTimerId: null,
  replyDraftEdits: {}
};

applyInitialTheme();

async function bootstrap() {
  bindEvents();
  await loadState();
  await refreshNow();
  startAutoRefresh();
}

function applyInitialTheme() {
  const storedTheme = (() => {
    try {
      const value = window.localStorage.getItem("omelette-theme");
      return value === "dark" || value === "light" ? value : "";
    } catch {
      return "";
    }
  })();
  applyThemeValue(storedTheme || "light");
}

function bindEvents() {
  ui.refreshButton.addEventListener("click", () => refreshNow());
  ui.dismissAllButton.addEventListener("click", () => dismissAllOpenComments());
  ui.pollIntervalSelect.addEventListener("change", () => saveSettings());
  ui.pageFilterSelect.addEventListener("change", () => {
    state.pageFilter = ui.pageFilterSelect.value;
    render();
  });
  ui.threadFilterSelect.addEventListener("change", () => {
    state.threadFilter = ui.threadFilterSelect.value;
    render();
  });
  ui.searchInput.addEventListener("input", () => {
    state.searchQuery = ui.searchInput.value.trim().toLowerCase();
    render();
  });
  ui.replyTextInput.addEventListener("input", () => {
    const item = findSelectedItem();
    if (!item) {
      return;
    }
    state.replyDraftEdits[item.commentId] = ui.replyTextInput.value;
  });
  ui.statusFilterGroup.querySelectorAll("[data-status-filter]").forEach((button) => {
    button.addEventListener("click", () => {
      state.statusFilter = button.dataset.statusFilter;
      render();
    });
  });
  ui.sendReplyButton.addEventListener("click", () => sendReply());
  ui.dismissCommentButton.addEventListener("click", () => updateCommentStatus("dismissed"));
  ui.reopenCommentButton.addEventListener("click", () => updateCommentStatus("new"));
  ui.moderationButtons.forEach((button) => {
    button.addEventListener("click", () => moderateSelectedComment(button.dataset.moderationAction));
  });
  ui.reactionButtons.forEach((button) => {
    button.addEventListener("click", () => reactToSelectedComment(button.dataset.reactionType));
  });
}

async function loadState() {
  state.data = await window.schedulerApi.getCommentsState();
  if (!state.selectedCommentId || !findSelectedItem()) {
    state.selectedCommentId = filteredItems()[0]?.commentId || "";
  }
  render();
}

async function refreshNow() {
  setSyncStatus("Refreshing Reply Manager...");
  try {
    state.data = await window.schedulerApi.refreshCommentsNow();
    if (!findSelectedItem()) {
      state.selectedCommentId = filteredItems()[0]?.commentId || "";
    }
    render();
  } catch (error) {
    setSyncStatus(error?.message || "Comments refresh failed.");
  }
}

async function saveSettings() {
  state.data = await window.schedulerApi.saveCommentsSettings({
    pollIntervalMinutes: Number(ui.pollIntervalSelect.value) || 2
  });
  render();
}

async function sendReply() {
  const item = findSelectedItem();
  if (!item) {
    return;
  }
  const message = ui.replyTextInput.value.trim();
  if (!message) {
    setReplyStatus("Reply text is required.");
    return;
  }
  setReplyStatus("Sending reply...");
  disableReplyActions(true);
  try {
    state.data = await window.schedulerApi.sendCommentReply(item.commentId, message);
    delete state.replyDraftEdits[item.commentId];
    advanceSelectionAfterAction(item.commentId);
    render();
    setReplyStatus("Reply sent.");
  } catch (error) {
    setReplyStatus(error?.message || "Unable to send reply.");
  } finally {
    disableReplyActions(false);
  }
}

async function updateCommentStatus(status) {
  const item = findSelectedItem();
  if (!item) {
    return;
  }
  state.data = await window.schedulerApi.updateCommentStatus(item.commentId, status);
  if (status === "dismissed" || status === "replied") {
    advanceSelectionAfterAction(item.commentId);
  }
  render();
}

async function dismissAllOpenComments() {
  const count = openItems().length;
  if (!count) {
    setSyncStatus("No open comments to dismiss.");
    return;
  }
  const confirmed = window.confirm(`Dismiss ${count} open comment${count === 1 ? "" : "s"} from Omelette?`);
  if (!confirmed) {
    return;
  }
  ui.dismissAllButton.disabled = true;
  setSyncStatus("Dismissing open comments...");
  try {
    state.data = await window.schedulerApi.dismissAllOpenComments();
    state.selectedCommentId = filteredItems()[0]?.commentId || "";
    render();
    const dismissedCount = Number(state.data?.dismissedCount) || count;
    setSyncStatus(`Dismissed ${dismissedCount} open comment${dismissedCount === 1 ? "" : "s"}.`);
  } catch (error) {
    setSyncStatus(error?.message || "Unable to dismiss open comments.");
  } finally {
    ui.dismissAllButton.disabled = openItems().length === 0;
  }
}

async function reactToSelectedComment(reactionType) {
  const item = findSelectedItem();
  if (!item) {
    return;
  }
  setModerationStatus(`Sending ${formatReactionType(reactionType)}...`);
  disableModerationActions(true);
  try {
    state.data = await window.schedulerApi.moderateComment(item.commentId, "react", { reactionType });
    render();
    setModerationStatus(`${formatReactionType(reactionType)} sent.`);
  } catch (error) {
    setModerationStatus(error?.message || "Unable to react to this comment.");
  } finally {
    disableModerationActions(false);
  }
}

async function moderateSelectedComment(action) {
  const item = findSelectedItem();
  if (!item) {
    return;
  }
  const label = labelForModerationAction(action);
  const confirmed = window.confirm(`${label}?\n\n${truncate(item.message, 180)}`);
  if (!confirmed) {
    return;
  }
  setModerationStatus(`${label}...`);
  disableModerationActions(true);
  try {
    state.data = await window.schedulerApi.moderateComment(item.commentId, action, {});
    advanceSelectionAfterAction(item.commentId);
    render();
    setModerationStatus(`${label} complete.`);
  } catch (error) {
    setModerationStatus(error?.message || `${label} failed.`);
  } finally {
    disableModerationActions(false);
  }
}

function render() {
  applyTheme();
  renderStatusFilters();
  renderThreadFilter();
  renderPageFilterOptions();
  renderPageStatus();
  renderQueueList();
  renderSelectedDetail();
  renderSyncStatus();
  ui.pollIntervalSelect.value = String(state.data?.settings?.pollIntervalMinutes || 2);
  ui.dismissAllButton.disabled = openItems().length === 0;
}

function applyTheme() {
  const theme = state.data?.theme === "dark" ? "dark" : "light";
  applyThemeValue(theme);
}

function applyThemeValue(theme) {
  document.body.classList.toggle("theme-dark", theme === "dark");
  document.documentElement.classList.toggle("theme-dark", theme === "dark");
  document.body.dataset.theme = theme;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

function renderStatusFilters() {
  ui.statusFilterGroup.querySelectorAll("[data-status-filter]").forEach((button) => {
    button.classList.toggle("is-active", button.dataset.statusFilter === state.statusFilter);
  });
}

function renderThreadFilter() {
  ui.threadFilterSelect.value = state.threadFilter;
}

function renderPageFilterOptions() {
  const previous = state.pageFilter;
  ui.pageFilterSelect.innerHTML = `<option value="all">All Pages</option>`;
  for (const page of state.data?.pages || []) {
    const option = document.createElement("option");
    option.value = page.id;
    option.textContent = page.name || page.id;
    ui.pageFilterSelect.appendChild(option);
  }
  ui.pageFilterSelect.value = [...ui.pageFilterSelect.options].some((option) => option.value === previous) ? previous : "all";
  state.pageFilter = ui.pageFilterSelect.value;
}

function renderPageStatus() {
  const pageStatusEntries = Object.entries(state.data?.pageStatus || {});
  if (pageStatusEntries.length === 0) {
    ui.pageStatusStrip.innerHTML = `<span class="muted">No Page sync status available yet.</span>`;
    return;
  }
  const openCountByPage = openItems().reduce((counts, item) => {
    const pageId = String(item.pageId || "").trim();
    if (pageId) {
      counts.set(pageId, (counts.get(pageId) || 0) + 1);
    }
    return counts;
  }, new Map());
  ui.pageStatusStrip.innerHTML = pageStatusEntries.map(([pageId, entry]) => {
    const chipClass = entry.ok ? "page-status-chip" : "page-status-chip is-error";
    const dotClass = entry.ok ? "connection-dot" : "connection-dot is-error";
    const openCount = openCountByPage.get(pageId) || 0;
    const label = entry.ok
      ? `${escapeHtml(entry.pageName)}: ${openCount} open`
      : `${escapeHtml(entry.pageName)}: sync issue, ${openCount} open`;
    const title = entry.ok
      ? label
      : `${entry.pageName}: ${entry.error || "Sync failed"}`;
    return `<span class="${chipClass}" title="${escapeHtml(title)}"><span class="${dotClass}" aria-hidden="true"></span>${label}</span>`;
  }).join("");
}

function renderSyncStatus() {
  if (!state.data) {
    setSyncStatus("Loading Reply Manager...");
    return;
  }
  if (state.data.lastSyncError) {
    setSyncStatus(state.data.lastSyncError);
    return;
  }
  if (state.data.lastSyncAt) {
    setSyncStatus(`Last refreshed ${formatDateTime(state.data.lastSyncAt)}`);
    return;
  }
  setSyncStatus("Reply Manager ready.");
}

function renderQueueList() {
  const items = filteredItems();
  ui.queueCount.textContent = `${items.length} comment${items.length === 1 ? "" : "s"}`;

  if (items.length === 0) {
    ui.queueList.innerHTML = `<div class="muted">No comments match the current filters.</div>`;
    return;
  }

  ui.queueList.innerHTML = items.map((item) => `
    <button class="queue-card ${item.commentId === state.selectedCommentId ? "is-selected" : ""}" type="button" data-comment-id="${escapeHtml(item.commentId)}">
      <div class="queue-card-head">
        <div>
          <strong>${escapeHtml(item.authorName || "Facebook User")}</strong>
          <p class="muted">${escapeHtml(item.pageName || item.pageId)}</p>
        </div>
        <span class="status-badge ${escapeHtml(item.status)}">${escapeHtml(labelForStatus(item.status))}</span>
      </div>
      <p>${escapeHtml(truncate(item.message, 140))}</p>
      <div class="status-row">
        <span class="muted">${escapeHtml(formatThreadCategory(item.threadCategory))}</span>
        <span class="muted">${escapeHtml(formatDateTime(item.createdAt || item.fetchedAt))}</span>
      </div>
    </button>
  `).join("");

  ui.queueList.querySelectorAll("[data-comment-id]").forEach((button) => {
    button.addEventListener("click", () => {
      state.selectedCommentId = button.dataset.commentId;
      renderQueueList();
      renderSelectedDetail();
    });
  });
}

function renderSelectedDetail() {
  const item = findSelectedItem();
  ui.emptyState.classList.toggle("hidden", Boolean(item));
  ui.commentDetail.classList.toggle("hidden", !item);
  if (!item) {
    return;
  }

  ui.detailPageName.textContent = item.pageName || item.pageId;
  ui.detailAuthorName.textContent = item.authorName || "Facebook User";
  ui.detailStatusBadge.textContent = labelForStatus(item.status);
  ui.detailStatusBadge.className = `status-badge ${item.status}`;
  ui.detailCreatedAt.textContent = `${formatThreadCategory(item.threadCategory)} | ${formatDateTime(item.createdAt || item.fetchedAt)}`;
  ui.detailCommentMessage.textContent = item.message || "";
  ui.detailPostMessage.textContent = item.postMessage || "No post text available.";
  setLink(ui.detailPostLink, item.postPermalink);
  setLink(ui.detailCommentLink, item.permalink);
  ui.replyTextInput.value = Object.prototype.hasOwnProperty.call(state.replyDraftEdits, item.commentId)
    ? state.replyDraftEdits[item.commentId]
    : (item.replyText || "");
  if (item.reactionType) {
    setModerationStatus(`${formatReactionType(item.reactionType)} sent ${formatDateTime(item.reactedAt)}.`);
  } else {
    setModerationStatus("");
  }
}

function filteredItems() {
  const items = Array.isArray(state.data?.items) ? state.data.items : [];
  return items.filter((item) => {
    if (state.statusFilter === "open" && ["replied", "dismissed"].includes(item.status)) {
      return false;
    }
    if (state.statusFilter !== "all" && state.statusFilter !== "open" && item.status !== state.statusFilter) {
      return false;
    }
    if (state.threadFilter !== "all" && item.threadCategory !== state.threadFilter) {
      return false;
    }
    if (state.pageFilter !== "all" && item.pageId !== state.pageFilter) {
      return false;
    }
    if (!state.searchQuery) {
      return true;
    }
    const haystack = [
      item.authorName,
      item.message,
      item.postMessage,
      item.pageName
    ].join(" ").toLowerCase();
    return haystack.includes(state.searchQuery);
  });
}

function openItems() {
  return (Array.isArray(state.data?.items) ? state.data.items : [])
    .filter((item) => !["replied", "dismissed"].includes(item.status));
}

function advanceSelectionAfterAction(previousCommentId) {
  const visible = filteredItems();
  const next = visible.find((item) => item.commentId !== previousCommentId) || visible[0] || null;
  state.selectedCommentId = next?.commentId || "";
}

function findSelectedItem() {
  const items = filteredItems();
  return items.find((item) => item.commentId === state.selectedCommentId) || null;
}

function disableReplyActions(isDisabled) {
  ui.sendReplyButton.disabled = isDisabled;
  ui.dismissCommentButton.disabled = isDisabled;
  ui.reopenCommentButton.disabled = isDisabled;
}

function disableModerationActions(isDisabled) {
  [...ui.moderationButtons, ...ui.reactionButtons].forEach((button) => {
    button.disabled = isDisabled;
  });
}

function setSyncStatus(message) {
  ui.syncStatus.textContent = message;
}

function setReplyStatus(message) {
  ui.replyStatus.textContent = message;
}

function setModerationStatus(message) {
  ui.moderationStatus.textContent = message;
}

function setLink(node, url) {
  const normalized = safeExternalUrl(url);
  node.href = normalized || "#";
  node.classList.toggle("hidden", !normalized);
}

function startAutoRefresh() {
  if (state.refreshTimerId) {
    clearInterval(state.refreshTimerId);
  }
  state.refreshTimerId = window.setInterval(() => {
    loadState().catch(() => {});
  }, 60_000);
}

function labelForStatus(status) {
  return {
    new: "New",
    replied: "Replied",
    dismissed: "Dismissed",
    error: "Error"
  }[status] || "New";
}

function labelForModerationAction(action) {
  return {
    hide: "Hide comment",
    delete: "Delete comment",
    "hide-block": "Hide comment and block author",
    "delete-block": "Delete comment and block author"
  }[action] || "Moderate comment";
}

function formatReactionType(value) {
  return {
    LIKE: "Like",
    LOVE: "Love",
    HAHA: "Laugh",
    WOW: "Wow",
    SAD: "Sad",
    ANGRY: "Angry"
  }[String(value || "").toUpperCase()] || "Reaction";
}

function formatThreadCategory(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (normalized === "reply_to_page") {
    return "Reply to Page";
  }
  if (normalized === "reply_to_other") {
    return "Reply to Other";
  }
  return "Top Level";
}

function formatDateTime(value) {
  if (!value) {
    return "Unknown time";
  }
  return new Date(value).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  });
}

function truncate(value, maxLength) {
  const text = String(value || "").trim().replace(/\s+/g, " ");
  if (text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, maxLength - 3)}...`;
}

function compactError(value) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (!text) {
    return "Sync failed";
  }
  return truncate(text, 110);
}

function escapeHtml(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeExternalUrl(value) {
  try {
    const parsed = new URL(String(value || "").trim());
    return parsed.protocol === "https:" ? parsed.toString() : "";
  } catch {
    return "";
  }
}

bootstrap().catch((error) => {
  setSyncStatus(error?.message || "Unable to load Reply Manager.");
});
