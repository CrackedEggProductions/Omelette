const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { createReplyManagerService } = require('../src/backend/reply-manager-service');

async function withReplyManager(graphClient, fn) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'omelette-reply-manager-'));
  const service = createReplyManagerService({
    dataDir,
    getSchedulerState: () => ({
      settings: {
        pages: [{ id: 'page-1', name: 'Page One' }],
        graphVersion: 'v22.0',
        theme: 'light'
      }
    }),
    getPageAccessToken: (pageId) => (pageId === 'page-1' ? 'page-token' : ''),
    graphClient,
    logAction: () => {}
  });
  try {
    return await fn(service);
  } finally {
    service.stop();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

test('reply manager keeps page comments when one post comments lookup fails', async () => {
  const graphClient = {
    fetchPagePosts: async ({ graphVersion }) => {
      assert.equal(graphVersion, 'v22.0');
      return {
      data: [
        { id: 'post-1', message: 'Accessible post', created_time: '2026-04-15T00:00:00Z' },
        { id: 'post-2', message: 'Restricted post', created_time: '2026-04-15T00:01:00Z' }
      ]
      };
    },
    lookupObject: async ({ objectId, graphVersion }) => {
      assert.equal(graphVersion, 'v22.0');
      if (objectId === 'post-2/comments') {
        throw new Error('Meta rejected comments for this post.');
      }
      if (objectId !== 'post-1/comments') {
        return { data: [] };
      }
      return {
        data: [
          {
            id: 'comment-1',
            message: 'Visible comment',
            created_time: '2026-04-15T00:02:00Z',
            from: { id: 'user-1', name: 'Reader' },
            permalink_url: 'https://example.test/comment-1'
          }
        ]
      };
    }
  };

  await withReplyManager(graphClient, async (service) => {
    const state = await service.refreshNow();

    assert.equal(state.items.length, 1);
    assert.equal(state.items[0].commentId, 'comment-1');
    assert.equal(state.pageStatus['page-1'].ok, true);
    assert.equal(state.pageStatus['page-1'].commentCount, 1);
    assert.equal(state.pageStatus['page-1'].skippedPostCount, 1);
    assert.match(state.pageStatus['page-1'].error, /Skipped 1 recent post/);
  });
});

test('reply manager marks page failed when every post comments lookup fails', async () => {
  const graphClient = {
    fetchPagePosts: async ({ graphVersion }) => {
      assert.equal(graphVersion, 'v22.0');
      return {
      data: [
        { id: 'post-1', message: 'Restricted post', created_time: '2026-04-15T00:00:00Z' }
      ]
      };
    },
    lookupObject: async ({ graphVersion }) => {
      assert.equal(graphVersion, 'v22.0');
      throw new Error('Meta rejected all comments.');
    }
  };

  await withReplyManager(graphClient, async (service) => {
    const state = await service.refreshNow();

    assert.equal(state.items.length, 0);
    assert.equal(state.pageStatus['page-1'].ok, false);
    assert.equal(state.pageStatus['page-1'].commentCount, 0);
    assert.match(state.pageStatus['page-1'].error, /Meta rejected all comments/);
  });
});

test('reply manager removes resolved comments from the active store', async () => {
  const graphClient = {
    fetchPagePosts: async () => ({
      data: [{ id: 'post-1', message: 'Post', created_time: '2026-04-15T00:00:00Z' }]
    }),
    lookupObject: async () => ({
      data: [
        { id: 'new-comment', message: 'New', created_time: '2026-04-15T00:01:00Z', from: { id: 'user-1', name: 'Reader 1' } },
        { id: 'error-comment', message: 'Error', created_time: '2026-04-15T00:02:00Z', from: { id: 'user-2', name: 'Reader 2' } },
        { id: 'replied-comment', message: 'Replied', created_time: '2026-04-15T00:03:00Z', from: { id: 'user-3', name: 'Reader 3' } },
        { id: 'dismissed-comment', message: 'Dismissed', created_time: '2026-04-15T00:04:00Z', from: { id: 'user-4', name: 'Reader 4' } }
      ]
    })
  };

  await withReplyManager(graphClient, async (service) => {
    await service.refreshNow();
    await service.updateItemStatus('error-comment', 'error');
    await service.updateItemStatus('replied-comment', 'replied');
    await service.updateItemStatus('dismissed-comment', 'dismissed');

    const state = await service.dismissAllOpenItems();

    assert.equal(state.dismissedCount, 2);
    assert.equal(state.items.length, 0);

    const refreshed = await service.refreshNow();
    assert.equal(refreshed.items.length, 0);
  });
});

test('reply manager hides comments through Meta and removes them from the active store', async () => {
  const calls = [];
  const graphClient = {
    fetchPagePosts: async () => ({
      data: [{ id: 'post-1', message: 'Post', created_time: '2026-04-15T00:00:00Z' }]
    }),
    lookupObject: async () => ({
      data: [
        { id: 'comment-1', message: 'Bad comment', created_time: '2026-04-15T00:01:00Z', from: { id: 'user-1', name: 'Reader' } }
      ]
    }),
    setCommentHidden: async (payload) => {
      calls.push(['hide', payload]);
      return { success: true };
    }
  };

  await withReplyManager(graphClient, async (service) => {
    await service.refreshNow();
    const state = await service.moderateComment('comment-1', 'hide');

    assert.equal(calls.length, 1);
    assert.equal(calls[0][1].commentId, 'comment-1');
    assert.equal(calls[0][1].isHidden, true);
    assert.equal(state.items.length, 0);
  });
});

test('reply manager can delete a comment and block its author', async () => {
  const calls = [];
  const graphClient = {
    fetchPagePosts: async () => ({
      data: [{ id: 'post-1', message: 'Post', created_time: '2026-04-15T00:00:00Z' }]
    }),
    lookupObject: async () => ({
      data: [
        { id: 'comment-1', message: 'Bad comment', created_time: '2026-04-15T00:01:00Z', from: { id: 'user-1', name: 'Reader' } }
      ]
    }),
    deleteComment: async (payload) => {
      calls.push(['delete', payload]);
      return { success: true };
    },
    blockPageUser: async (payload) => {
      calls.push(['block', payload]);
      return { success: true };
    }
  };

  await withReplyManager(graphClient, async (service) => {
    await service.refreshNow();
    const state = await service.moderateComment('comment-1', 'delete-block');

    assert.deepEqual(calls.map(([name]) => name), ['delete', 'block']);
    assert.equal(calls[1][1].pageId, 'page-1');
    assert.equal(calls[1][1].userId, 'user-1');
    assert.equal(state.items.length, 0);
  });
});

test('reply manager can react to a comment without removing it', async () => {
  const calls = [];
  const graphClient = {
    fetchPagePosts: async () => ({
      data: [{ id: 'post-1', message: 'Post', created_time: '2026-04-15T00:00:00Z' }]
    }),
    lookupObject: async () => ({
      data: [
        { id: 'comment-1', message: 'Good comment', created_time: '2026-04-15T00:01:00Z', from: { id: 'user-1', name: 'Reader' } }
      ]
    }),
    createReaction: async (payload) => {
      calls.push(payload);
      return { success: true };
    }
  };

  await withReplyManager(graphClient, async (service) => {
    await service.refreshNow();
    const state = await service.moderateComment('comment-1', 'react', { reactionType: 'LOVE' });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].objectId, 'comment-1');
    assert.equal(calls[0].type, 'LOVE');
    assert.equal(state.items.length, 1);
    assert.equal(state.items[0].reactionType, 'LOVE');
  });
});

test('reply manager records fetched comment IDs so they are never re-queued', async () => {
  const graphClient = {
    fetchPagePosts: async () => ({
      data: [{ id: 'post-1', message: 'Post', created_time: '2026-04-15T00:00:00Z' }]
    }),
    lookupObject: async () => ({
      data: [
        { id: 'comment-1', message: 'First sighting', created_time: '2026-04-15T00:01:00Z', from: { id: 'user-1', name: 'Reader' } }
      ]
    })
  };

  await withReplyManager(graphClient, async (service) => {
    const first = await service.refreshNow();
    assert.equal(first.items.length, 1);

    const second = await service.refreshNow();
    assert.equal(second.items.length, 1);

    await service.updateItemStatus('comment-1', 'dismissed');
    const third = await service.refreshNow();
    assert.equal(third.items.length, 0);
  });
});

test('reply manager fetches nested replies even when parent comment is already seen', async () => {
  let includeReply = false;
  const graphClient = {
    fetchPagePosts: async () => ({
      data: [{ id: 'post-1', message: 'Post', created_time: '2026-04-15T00:00:00Z' }]
    }),
    lookupObject: async ({ objectId }) => {
      if (objectId === 'post-1/comments') {
        return {
          data: [
            {
              id: 'parent-comment',
              message: 'Parent',
              created_time: '2026-04-15T00:01:00Z',
              from: { id: 'user-1', name: 'Reader' },
              comment_count: includeReply ? 1 : 0
            }
          ]
        };
      }
      if (objectId === 'parent-comment/comments') {
        return {
          data: [
            {
              id: 'reply-comment',
              message: 'Nested reply',
              created_time: '2026-04-15T00:02:00Z',
              from: { id: 'user-2', name: 'Reader 2' },
              parent: { id: 'parent-comment', from: { id: 'user-1', name: 'Reader' } }
            }
          ]
        };
      }
      return { data: [] };
    }
  };

  await withReplyManager(graphClient, async (service) => {
    const first = await service.refreshNow();
    assert.equal(first.items.length, 1);
    await service.updateItemStatus('parent-comment', 'dismissed');

    includeReply = true;
    const second = await service.refreshNow();

    assert.equal(second.items.length, 1);
    assert.equal(second.items[0].commentId, 'reply-comment');
    assert.equal(second.items[0].parentCommentId, 'parent-comment');
    assert.equal(second.items[0].threadCategory, 'reply_to_other');
  });
});
