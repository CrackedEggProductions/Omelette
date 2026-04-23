const fs = require('fs');
const path = require('path');

const DEFAULT_POLL_INTERVAL_MINUTES = 2;
const MIN_POLL_INTERVAL_MINUTES = 1;
const MAX_POLL_INTERVAL_MINUTES = 15;
const MAX_POSTS_PER_PAGE = 8;
const MAX_COMMENTS_PER_POST = 40;
const MAX_REPLIES_PER_COMMENT = 40;
const MAX_ITEMS = 500;
const MAX_IGNORED_COMMENT_IDS = 2000;
const REACTION_TYPES = new Set(['LIKE', 'LOVE', 'HAHA', 'WOW', 'SAD', 'ANGRY']);

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function buildDefaultReplyState() {
  return {
    settings: {
      pollIntervalMinutes: DEFAULT_POLL_INTERVAL_MINUTES
    },
    items: [],
    ignoredCommentIds: [],
    pageStatus: {},
    lastSyncAt: '',
    lastSyncError: ''
  };
}

function normalizeReplyState(data) {
  const settings = data?.settings && typeof data.settings === 'object' ? data.settings : {};
  const normalizedItems = Array.isArray(data?.items) ? data.items.map(normalizeReplyItem) : [];
  const resolvedIds = normalizedItems
    .filter((item) => ['replied', 'dismissed'].includes(item.status))
    .map((item) => item.commentId);
  return {
    settings: {
      pollIntervalMinutes: Math.min(
        MAX_POLL_INTERVAL_MINUTES,
        Math.max(MIN_POLL_INTERVAL_MINUTES, Number(settings.pollIntervalMinutes) || DEFAULT_POLL_INTERVAL_MINUTES)
      )
    },
    items: normalizedItems.filter((item) => !['replied', 'dismissed'].includes(item.status)),
    ignoredCommentIds: mergeIgnoredCommentIds(data?.ignoredCommentIds, resolvedIds),
    pageStatus: data?.pageStatus && typeof data.pageStatus === 'object' ? cloneJson(data.pageStatus) : {},
    lastSyncAt: String(data?.lastSyncAt || '').trim(),
    lastSyncError: String(data?.lastSyncError || '').trim()
  };
}

function normalizeIgnoredCommentIds(value) {
  return [...new Set((Array.isArray(value) ? value : [])
    .map((id) => String(id || '').trim())
    .filter(Boolean))]
    .slice(-MAX_IGNORED_COMMENT_IDS);
}

function mergeIgnoredCommentIds(existing = [], nextIds = []) {
  return normalizeIgnoredCommentIds([
    ...normalizeIgnoredCommentIds(existing),
    ...(Array.isArray(nextIds) ? nextIds : [nextIds])
  ]);
}

function normalizeReplyItem(item) {
  return {
    commentId: String(item?.commentId || '').trim(),
    pageId: String(item?.pageId || '').trim(),
    pageName: String(item?.pageName || '').trim(),
    postId: String(item?.postId || '').trim(),
    postMessage: String(item?.postMessage || '').trim(),
    postPermalink: String(item?.postPermalink || '').trim(),
    parentCommentId: String(item?.parentCommentId || '').trim(),
    parentAuthorId: String(item?.parentAuthorId || '').trim(),
    threadCategory: normalizeThreadCategory(item?.threadCategory),
    authorId: String(item?.authorId || '').trim(),
    authorName: String(item?.authorName || '').trim(),
    message: String(item?.message || '').trim(),
    permalink: String(item?.permalink || '').trim(),
    createdAt: String(item?.createdAt || '').trim(),
    fetchedAt: String(item?.fetchedAt || '').trim(),
    status: normalizeItemStatus(item?.status),
    isHidden: Boolean(item?.isHidden),
    reactionType: String(item?.reactionType || '').trim().toUpperCase(),
    reactedAt: String(item?.reactedAt || '').trim(),
    replyText: String(item?.replyText || '').trim(),
    replyId: String(item?.replyId || '').trim(),
    repliedAt: String(item?.repliedAt || '').trim(),
    dismissedAt: String(item?.dismissedAt || '').trim(),
    lastError: String(item?.lastError || '').trim()
  };
}

function normalizeItemStatus(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return ['new', 'replied', 'dismissed', 'error'].includes(normalized) ? normalized : 'new';
}

function normalizeThreadCategory(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return ['top_level', 'reply_to_page', 'reply_to_other'].includes(normalized) ? normalized : 'top_level';
}

function classifyThreadCategory(parentCommentId, parentAuthorId, pageId) {
  if (!parentCommentId) {
    return 'top_level';
  }
  if (parentAuthorId && pageId && parentAuthorId === pageId) {
    return 'reply_to_page';
  }
  return 'reply_to_other';
}

function describeSkippedPostComments(skippedPostCount, firstError = '') {
  if (!skippedPostCount) {
    return '';
  }
  const postLabel = skippedPostCount === 1 ? 'post' : 'posts';
  const suffix = firstError ? ` First error: ${firstError}` : '';
  return `Skipped ${skippedPostCount} recent ${postLabel} because Meta would not return comments for them.${suffix}`;
}

function createReplyManagerService(options) {
  const {
    dataDir,
    getSchedulerState,
    getPageAccessToken,
    graphClient,
    logAction = () => {}
  } = options;

  const storePath = path.join(dataDir, 'reply-manager-data.json');
  let pollTimer = null;
  let syncInFlight = null;

  async function ensureStore() {
    await fs.promises.mkdir(path.dirname(storePath), { recursive: true });
    try {
      await fs.promises.access(storePath, fs.constants.F_OK);
    } catch {
      await fs.promises.writeFile(storePath, JSON.stringify(buildDefaultReplyState(), null, 2), 'utf8');
    }
  }

  async function readState() {
    await ensureStore();
    try {
      return normalizeReplyState(JSON.parse(await fs.promises.readFile(storePath, 'utf8')));
    } catch {
      const fallback = buildDefaultReplyState();
      await writeState(fallback);
      return normalizeReplyState(fallback);
    }
  }

  async function writeState(nextState) {
    await ensureStore();
    const normalized = normalizeReplyState(nextState);
    await fs.promises.writeFile(storePath, JSON.stringify(normalized, null, 2), 'utf8');
    return normalized;
  }

  async function buildRendererState() {
    const replyState = await readState();
    const { ignoredCommentIds: _ignoredCommentIds, ...rendererReplyState } = replyState;
    const schedulerState = getSchedulerState();
    const pages = Array.isArray(schedulerState?.settings?.pages)
      ? schedulerState.settings.pages.map((page) => ({
          id: String(page?.id || '').trim(),
          name: String(page?.name || '').trim(),
          isEnabled: page?.isEnabled !== false,
          hasAccessToken: Boolean(getPageAccessToken(String(page?.id || '').trim()))
        }))
      : [];
    return {
      ...rendererReplyState,
      theme: schedulerState?.settings?.theme === 'dark' ? 'dark' : 'light',
      pages
    };
  }

  async function saveSettings(patch = {}) {
    const current = await readState();
    const next = await writeState({
      ...current,
      settings: {
        ...current.settings,
        ...(patch && typeof patch === 'object' ? patch : {})
      }
    });
    restartPolling().catch(() => {});
    return { ...(await buildRendererState()), settings: next.settings };
  }

  async function updateItemStatus(commentId, status) {
    const current = await readState();
    const normalizedStatus = normalizeItemStatus(status);
    const ignoredCommentIds = ['dismissed', 'replied'].includes(normalizedStatus)
      ? mergeIgnoredCommentIds(current.ignoredCommentIds, commentId)
      : current.ignoredCommentIds;
    await writeState({
      ...current,
      ignoredCommentIds,
      items: normalizedStatus === 'dismissed' || normalizedStatus === 'replied'
        ? current.items.filter((item) => item.commentId !== commentId)
        : current.items.map((item) => item.commentId === commentId
          ? {
              ...item,
              status: normalizedStatus,
              lastError: normalizedStatus === 'error' ? item.lastError : ''
            }
          : item)
    });
    return buildRendererState();
  }

  async function dismissAllOpenItems() {
    const current = await readState();
    const openItems = current.items.filter((item) => !['replied', 'dismissed'].includes(item.status));
    const dismissedCount = openItems.length;
    await writeState({
      ...current,
      ignoredCommentIds: mergeIgnoredCommentIds(current.ignoredCommentIds, openItems.map((item) => item.commentId)),
      items: []
    });
    logAction('replyManager.comments.dismissedAllOpen', { dismissedCount });
    return {
      ...(await buildRendererState()),
      dismissedCount
    };
  }

  async function sendReply(commentId, message) {
    const trimmedMessage = String(message || '').trim();
    if (!trimmedMessage) {
      throw new Error('Reply message is required.');
    }
    const current = await readState();
    const item = current.items.find((entry) => entry.commentId === commentId);
    if (!item) {
      throw new Error('Comment not found.');
    }
    const token = getPageAccessToken(item.pageId);
    if (!token) {
      throw new Error(`Missing Page access for ${item.pageName || item.pageId}.`);
    }
    const response = await graphClient.createComment({
      objectId: item.commentId,
      accessToken: token,
      message: trimmedMessage
    });
    await writeState({
      ...current,
      ignoredCommentIds: mergeIgnoredCommentIds(current.ignoredCommentIds, commentId),
      items: current.items.filter((entry) => entry.commentId !== commentId)
    });
    logAction('replyManager.reply.sent', { commentId, pageId: item.pageId, replyId: response?.id || '' });
    return buildRendererState();
  }

  async function moderateComment(commentId, action, options = {}) {
    const normalizedAction = String(action || '').trim().toLowerCase();
    const current = await readState();
    const item = current.items.find((entry) => entry.commentId === commentId);
    if (!item) {
      throw new Error('Comment not found.');
    }
    const token = getPageAccessToken(item.pageId);
    if (!token) {
      throw new Error(`Missing Page access for ${item.pageName || item.pageId}.`);
    }
    const graphVersion = getSchedulerState()?.settings?.graphVersion || '';

    if (normalizedAction === 'react') {
      const reactionType = String(options?.reactionType || '').trim().toUpperCase();
      if (!REACTION_TYPES.has(reactionType)) {
        throw new Error('Choose a supported reaction: Like, Love, Haha, Wow, Sad, or Angry.');
      }
      await graphClient.createReaction({
        objectId: item.commentId,
        accessToken: token,
        type: reactionType,
        graphVersion
      });
      await writeState({
        ...current,
        items: current.items.map((entry) => entry.commentId === item.commentId
          ? {
              ...entry,
              reactionType,
              reactedAt: new Date().toISOString(),
              lastError: ''
            }
          : entry)
      });
      logAction('replyManager.comment.react', { commentId, pageId: item.pageId, reactionType });
      return {
        ...(await buildRendererState()),
        moderationResult: { action: normalizedAction, reactionType }
      };
    }

    if (['hide', 'hide-block'].includes(normalizedAction)) {
      await graphClient.setCommentHidden({
        commentId: item.commentId,
        accessToken: token,
        isHidden: true,
        graphVersion
      });
    } else if (['delete', 'delete-block'].includes(normalizedAction)) {
      await graphClient.deleteComment({
        commentId: item.commentId,
        accessToken: token,
        graphVersion
      });
    } else {
      throw new Error('Unsupported moderation action.');
    }

    if (['hide-block', 'delete-block'].includes(normalizedAction)) {
      await blockCommentAuthor({ item, token, graphVersion });
    }

    await writeState({
      ...current,
      ignoredCommentIds: mergeIgnoredCommentIds(current.ignoredCommentIds, item.commentId),
      items: current.items.filter((entry) => entry.commentId !== item.commentId)
    });
    logAction('replyManager.comment.moderated', { commentId, pageId: item.pageId, action: normalizedAction });
    return {
      ...(await buildRendererState()),
      moderationResult: { action: normalizedAction }
    };
  }

  async function blockCommentAuthor({ item, token, graphVersion }) {
    if (!item.authorId) {
      throw new Error('Meta did not return an author ID for this comment, so Omelette cannot block this author.');
    }
    if (item.authorId === item.pageId) {
      throw new Error('This comment was authored by the Page, so Omelette will not block the Page from itself.');
    }
    await graphClient.blockPageUser({
      pageId: item.pageId,
      userId: item.authorId,
      accessToken: token,
      graphVersion
    });
  }

  async function refreshNow() {
    if (syncInFlight) {
      return syncInFlight;
    }
    syncInFlight = refreshInternal().finally(() => {
      syncInFlight = null;
    });
    return syncInFlight;
  }

  async function refreshInternal() {
    const current = await readState();
    const schedulerState = getSchedulerState();
    const pages = Array.isArray(schedulerState?.settings?.pages)
      ? schedulerState.settings.pages.filter((page) => page?.isEnabled !== false && String(page?.id || '').trim())
      : [];
    const nextItemsById = new Map(current.items.map((item) => [item.commentId, item]));
    const ignoredCommentIds = new Set(current.ignoredCommentIds || []);
    const seenCommentIds = new Set(current.ignoredCommentIds || []);
    const nextPageStatus = {};

    for (const page of pages) {
      const pageId = String(page.id || '').trim();
      try {
        const fetched = await fetchRecentCommentsForPage(page);
        nextPageStatus[pageId] = {
          ok: true,
          pageName: String(page.name || pageId).trim(),
          fetchedAt: new Date().toISOString(),
          error: fetched.warning || '',
          skippedPostCount: fetched.skippedPostCount,
          commentCount: fetched.comments.length
        };
        for (const incoming of fetched.comments) {
          if (incoming.commentId) {
            seenCommentIds.add(incoming.commentId);
          }
          if (ignoredCommentIds.has(incoming.commentId)) {
            continue;
          }
          const existing = nextItemsById.get(incoming.commentId);
          nextItemsById.set(incoming.commentId, {
            ...normalizeReplyItem(incoming),
            ...(existing ? {
              status: existing.status,
              replyText: existing.replyText,
              replyId: existing.replyId,
              repliedAt: existing.repliedAt,
              dismissedAt: existing.dismissedAt,
              lastError: existing.lastError
            } : {})
          });
        }
      } catch (error) {
        nextPageStatus[pageId] = {
          ok: false,
          pageName: String(page.name || pageId).trim(),
          fetchedAt: new Date().toISOString(),
          error: error?.message || String(error),
          commentCount: 0
        };
      }
    }

    const items = [...nextItemsById.values()]
      .sort((left, right) => (Date.parse(right.createdAt || right.fetchedAt || '') || 0) - (Date.parse(left.createdAt || left.fetchedAt || '') || 0))
      .slice(0, MAX_ITEMS);
    await writeState({
      ...current,
      items,
      ignoredCommentIds: normalizeIgnoredCommentIds([...seenCommentIds]),
      pageStatus: nextPageStatus,
      lastSyncAt: new Date().toISOString(),
      lastSyncError: ''
    });
    logAction('replyManager.refresh.completed', { pageCount: pages.length, itemCount: items.length });
    return buildRendererState();
  }

  async function fetchRecentCommentsForPage(page) {
    const pageId = String(page?.id || '').trim();
    const token = getPageAccessToken(pageId);
    if (!pageId || !token) {
      throw new Error('Missing Page ID or access token.');
    }
    const graphVersion = getSchedulerState()?.settings?.graphVersion || '';
    const pagePosts = await graphClient.fetchPagePosts({
      pageId,
      accessToken: token,
      fields: 'id,message,created_time,permalink_url',
      limit: MAX_POSTS_PER_PAGE,
      graphVersion
    });
    const posts = Array.isArray(pagePosts?.data) ? pagePosts.data : [];
    const comments = [];
    let skippedPostCount = 0;
    let firstPostError = '';
    for (const post of posts) {
      let payload;
      try {
        payload = await graphClient.lookupObject({
          objectId: `${post.id}/comments`,
          accessToken: token,
          graphVersion,
          fields: 'id,message,created_time,from{id,name},parent{id,from{id,name}},permalink_url,comment_count,is_hidden',
          extraParams: {
            limit: String(MAX_COMMENTS_PER_POST)
          }
        });
      } catch (error) {
        skippedPostCount += 1;
        if (!firstPostError) {
          firstPostError = error?.message || String(error);
        }
        continue;
      }
      for (const comment of Array.isArray(payload?.data) ? payload.data : []) {
        const normalizedComment = normalizeFetchedComment({ comment, page, post, pageId });
        if (normalizedComment) {
          comments.push(normalizedComment);
        }
        const replyPayload = await fetchRepliesForComment({ comment, page, post, pageId, token, graphVersion });
        comments.push(...replyPayload);
      }
    }
    if (posts.length > 0 && skippedPostCount === posts.length) {
      throw new Error(firstPostError || 'Meta rejected comment lookup for every recent post on this Page.');
    }
    return {
      comments,
      skippedPostCount,
      warning: describeSkippedPostComments(skippedPostCount, firstPostError)
    };
  }

  function normalizeFetchedComment({ comment, page, post, pageId }) {
    const commentId = String(comment?.id || '').trim();
    const message = String(comment?.message || '').trim();
    const authorId = String(comment?.from?.id || '').trim();
    const parentCommentId = String(comment?.parent?.id || '').trim();
    const parentAuthorId = String(comment?.parent?.from?.id || '').trim();
    if (!commentId || !message || (authorId && authorId === pageId)) {
      return null;
    }
    return {
      commentId,
      pageId,
      pageName: String(page?.name || pageId).trim(),
      postId: String(post?.id || '').trim(),
      postMessage: String(post?.message || '').trim(),
      postPermalink: String(post?.permalink_url || '').trim(),
      parentCommentId,
      parentAuthorId,
      threadCategory: classifyThreadCategory(parentCommentId, parentAuthorId, pageId),
      authorId,
      authorName: String(comment?.from?.name || 'Facebook User').trim(),
      message,
      permalink: String(comment?.permalink_url || '').trim(),
      createdAt: String(comment?.created_time || '').trim(),
      fetchedAt: new Date().toISOString(),
      status: 'new',
      isHidden: Boolean(comment?.is_hidden),
      reactionType: '',
      reactedAt: '',
      replyText: '',
      replyId: '',
      repliedAt: '',
      dismissedAt: '',
      lastError: ''
    };
  }

  async function fetchRepliesForComment({ comment, page, post, pageId, token, graphVersion }) {
    const commentId = String(comment?.id || '').trim();
    if (!commentId || Number(comment?.comment_count) <= 0) {
      return [];
    }
    const parentAuthorId = String(comment?.from?.id || '').trim();
    const payload = await graphClient.lookupObject({
      objectId: `${commentId}/comments`,
      accessToken: token,
      graphVersion,
      fields: 'id,message,created_time,from{id,name},parent{id,from{id,name}},permalink_url,comment_count,is_hidden',
      extraParams: {
        limit: String(MAX_REPLIES_PER_COMMENT)
      }
    }).catch(() => ({ data: [] }));
    return (Array.isArray(payload?.data) ? payload.data : [])
      .map((reply) => normalizeFetchedComment({
        comment: {
          ...reply,
          parent: reply?.parent || {
            id: commentId,
            from: comment?.from || {}
          }
        },
        page,
        post,
        pageId
      }))
      .filter(Boolean)
      .map((reply) => ({
        ...reply,
        parentCommentId: reply.parentCommentId || commentId,
        parentAuthorId: reply.parentAuthorId || parentAuthorId,
        threadCategory: classifyThreadCategory(reply.parentCommentId || commentId, reply.parentAuthorId || parentAuthorId, pageId)
      }));
  }

  async function start() {
    await restartPolling();
    refreshNow().catch(() => {});
  }

  function stop() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function restartPolling() {
    stop();
    const state = await readState();
    const intervalMs = Math.max(MIN_POLL_INTERVAL_MINUTES, state.settings.pollIntervalMinutes || DEFAULT_POLL_INTERVAL_MINUTES) * 60_000;
    pollTimer = setInterval(() => {
      refreshNow().catch(() => {});
    }, intervalMs);
    if (typeof pollTimer.unref === 'function') {
      pollTimer.unref();
    }
  }

  return {
    buildRendererState,
    readState,
    refreshNow,
    saveSettings,
    sendReply,
    start,
    stop,
    dismissAllOpenItems,
    moderateComment,
    updateItemStatus
  };
}

module.exports = {
  createReplyManagerService
};
