const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const serviceModulePath = path.resolve(__dirname, '../src/backend/service.js');
const stateStoreModulePath = path.resolve(__dirname, '../src/backend/state-store.js');
const oauthClientModulePath = path.resolve(__dirname, '../modules/onboarding/oauth-client.js');

function clearModules() {
  delete require.cache[require.resolve(serviceModulePath)];
  delete require.cache[require.resolve(stateStoreModulePath)];
  delete require.cache[require.resolve(oauthClientModulePath)];
}

async function withService(fn) {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'omelette-scheduler-service-'));
  process.env.OMELETTE_CONFIG_DIR = path.join(tempRoot, 'config');
  delete process.env.OMELETTE_STATE_FILE;
  delete process.env.OMELETTE_BACKUP_DIR;
  clearModules();
  let service = null;
  try {
    const BackendService = require(serviceModulePath);
    service = new BackendService({ startPublisherLoop: false });
    await service.ensureReady();
    return await fn(service);
  } finally {
    service?.stopPublisherLoop?.();
    clearModules();
    delete process.env.OMELETTE_CONFIG_DIR;
    delete process.env.OMELETTE_STATE_FILE;
    delete process.env.OMELETTE_BACKUP_DIR;
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}

test('scheduler fails due slots until live onboarding provides a Page token', async () => {
  await withService(async (service) => {
    const now = Date.now();
    await service.saveState({
      settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
      categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
      queueItems: [
        {
          id: 'item-due',
          pageId: 'page-1',
          categoryId: 'cat-1',
          type: 'text',
          text: 'Due post',
          firstComment: 'Promo comment',
          status: 'queued',
          createdAt: new Date(now - 60_000).toISOString(),
          order: 1
        },
        {
          id: 'item-future',
          pageId: 'page-1',
          categoryId: 'cat-1',
          type: 'text',
          text: 'Future post',
          status: 'queued',
          createdAt: new Date(now).toISOString(),
          order: 2
        }
      ],
      scheduleSlots: [
        {
          id: 'slot-due',
          pageId: 'page-1',
          categoryId: 'cat-1',
          scheduledAt: new Date(now - 60_000).toISOString(),
          publishAt: new Date(now - 60_000).toISOString(),
          status: 'scheduled'
        },
        {
          id: 'slot-future',
          pageId: 'page-1',
          categoryId: 'cat-1',
          scheduledAt: new Date(now + 60 * 60_000).toISOString(),
          publishAt: new Date(now + 60 * 60_000).toISOString(),
          status: 'scheduled'
        }
      ]
    });

    const result = await service.runPublisherNow();
    const state = await service.loadState();
    const dueItem = state.queueItems.find((item) => item.id === 'item-due');
    const futureItem = state.queueItems.find((item) => item.id === 'item-future');
    const dueSlot = state.scheduleSlots.find((slot) => slot.id === 'slot-due');

    assert.equal(result.failed, 1);
    assert.equal(dueItem.status, 'failed');
    assert.match(dueItem.errorMessage, /Run Meta onboarding/);
    assert.equal(dueSlot.status, 'failed');
    assert.equal(futureItem.status, 'queued');
  });
});

test('scheduler prunes due slots that never had queued content', async () => {
  await withService(async (service) => {
    const now = Date.now();
    await service.saveState({
      settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
      categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
      queueItems: [],
      scheduleSlots: [
        {
          id: 'slot-due-empty',
          pageId: 'page-1',
          categoryId: 'cat-1',
          scheduledAt: new Date(now - 60_000).toISOString(),
          publishAt: new Date(now - 60_000).toISOString(),
          status: 'scheduled'
        },
        {
          id: 'slot-future-empty',
          pageId: 'page-1',
          categoryId: 'cat-1',
          scheduledAt: new Date(now + 60 * 60_000).toISOString(),
          publishAt: new Date(now + 60 * 60_000).toISOString(),
          status: 'scheduled'
        }
      ]
    });

    const result = await service.runPublisherNow();
    const state = await service.loadState();
    const dueSlot = state.scheduleSlots.find((slot) => slot.id === 'slot-due-empty');
    const futureSlot = state.scheduleSlots.find((slot) => slot.id === 'slot-future-empty');

    assert.equal(result.failed, 0);
    assert.equal(result.skippedNoContent, 0);
    assert.equal(dueSlot, undefined);
    assert.equal(futureSlot?.status, 'scheduled');
  });
});

test('loadState prunes stale no-content failures and overdue empty scheduled slots', async () => {
  await withService(async (service) => {
    const now = Date.now();
    const stateStore = require(stateStoreModulePath);
    await stateStore.saveRendererState({
      settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
      categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
      queueItems: [],
      scheduleSlots: [
        {
          id: 'slot-failed-empty',
          pageId: 'page-1',
          categoryId: 'cat-1',
          scheduledAt: new Date(now - 120_000).toISOString(),
          publishAt: new Date(now - 120_000).toISOString(),
          status: 'failed',
          errorMessage: 'This slot came due with no queued content.'
        },
        {
          id: 'slot-overdue-empty',
          pageId: 'page-1',
          categoryId: 'cat-1',
          scheduledAt: new Date(now - 60_000).toISOString(),
          publishAt: new Date(now - 60_000).toISOString(),
          status: 'scheduled'
        },
        {
          id: 'slot-future-empty',
          pageId: 'page-1',
          categoryId: 'cat-1',
          scheduledAt: new Date(now + 60 * 60_000).toISOString(),
          publishAt: new Date(now + 60 * 60_000).toISOString(),
          status: 'scheduled'
        }
      ]
    });

    const state = await service.loadState();
    assert.equal(state.scheduleSlots.some((slot) => slot.id === 'slot-failed-empty'), false);
    assert.equal(state.scheduleSlots.some((slot) => slot.id === 'slot-overdue-empty'), false);
    assert.equal(state.scheduleSlots.some((slot) => slot.id === 'slot-future-empty'), true);
  });
});

test('renderer saves cannot erase backend scheduled Facebook records', async () => {
  await withService(async (service) => {
    await service.saveState({
      settings: {},
      categories: [],
      queueItems: [
        {
          id: 'scheduled-item',
          pageId: 'page-1',
          categoryId: 'cat-1',
          type: 'text',
          text: 'Scheduled',
          status: 'scheduled',
          facebookScheduledObjectId: 'fb-object-1',
          facebookScheduledPostId: 'fb-post-1'
        }
      ],
      scheduleSlots: [
        {
          id: 'scheduled-slot',
          pageId: 'page-1',
          categoryId: 'cat-1',
          status: 'facebook-scheduled',
          assignedQueueItemId: 'scheduled-item',
          facebookScheduledObjectId: 'fb-object-1',
          facebookScheduledPostId: 'fb-post-1'
        }
      ]
    });

    await service.saveState({
      settings: {},
      categories: [],
      queueItems: [],
      scheduleSlots: []
    });

    const state = await service.loadState();
    assert.equal(state.queueItems.length, 1);
    assert.equal(state.queueItems[0].facebookScheduledPostId, 'fb-post-1');
    assert.equal(state.scheduleSlots.length, 1);
    assert.equal(state.scheduleSlots[0].status, 'facebook-scheduled');
  });
});

test('renderer explicit delete markers can remove backend scheduled Facebook records', async () => {
  await withService(async (service) => {
    await service.saveState({
      settings: {},
      categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Test' }],
      queueItems: [
        {
          id: 'scheduled-item',
          pageId: 'page-1',
          categoryId: 'cat-1',
          type: 'text',
          text: 'Scheduled',
          status: 'scheduled',
          facebookScheduledObjectId: 'fb-object-1',
          facebookScheduledPostId: 'fb-post-1'
        }
      ],
      scheduleSlots: [
        {
          id: 'scheduled-slot',
          pageId: 'page-1',
          categoryId: 'cat-1',
          status: 'facebook-scheduled',
          assignedQueueItemId: 'scheduled-item',
          facebookScheduledObjectId: 'fb-object-1',
          facebookScheduledPostId: 'fb-post-1'
        }
      ]
    });

    await service.saveState({
      settings: {},
      categories: [],
      queueItems: [],
      scheduleSlots: [],
      __deleteQueueItemIds: ['scheduled-item'],
      __deleteScheduleSlotIds: ['scheduled-slot'],
      __deleteCategoryIds: ['cat-1']
    });

    const state = await service.loadState();
    assert.equal(state.categories.length, 0);
    assert.equal(state.queueItems.length, 0);
    assert.equal(state.scheduleSlots.length, 0);
  });
});

test('publisher run removes stale duplicate slots when a published sibling exists', async () => {
  await withService(async (service) => {
    const now = Date.now();
    const scheduledAt = new Date(now - 60_000).toISOString();
    await service.saveState({
      settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
      categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
      queueItems: [],
      scheduleSlots: [
        {
          id: 'slot-published',
          pageId: 'page-1',
          categoryId: 'cat-1',
          scheduledAt,
          publishAt: scheduledAt,
          status: 'published',
          publishedObjectId: 'obj-1',
          publishedPostId: 'post-1'
        },
        {
          id: 'slot-duplicate',
          pageId: 'page-1',
          categoryId: 'cat-1',
          scheduledAt,
          publishAt: scheduledAt,
          status: 'scheduled'
        }
      ]
    });

    const result = await service.runPublisherNow();
    const state = await service.loadState();

    assert.equal(result.failed, 0);
    assert.equal(state.scheduleSlots.length, 1);
    assert.equal(state.scheduleSlots[0].id, 'slot-published');
    assert.equal(state.scheduleSlots[0].status, 'published');
  });
});

test('publisher preserves slot linkage when renderer state is saved during Facebook scheduling', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalScheduleFeed = oauthClient.scheduleFeed;
    const originalRefreshPageTokens = service._refreshPageTokens;
    const now = Date.now();
    service.pageTokens.set('page-1', 'page-token');
    try {
      service._refreshPageTokens = async () => [{ id: 'page-1', access_token: 'page-token', name: 'Page 1' }];
      oauthClient.scheduleFeed = async () => {
        const snapshot = await service.loadState();
        await service.saveState({
          settings: snapshot.settings,
          categories: snapshot.categories,
          queueItems: snapshot.queueItems,
          scheduleSlots: snapshot.scheduleSlots
        });
        return {
          id: 'fb-object-1',
          post_id: 'fb-post-1'
        };
      };

      await service.saveState({
        settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
        categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
        queueItems: [
          {
            id: 'item-1',
            pageId: 'page-1',
            categoryId: 'cat-1',
            type: 'text',
            text: 'Keep slot linkage intact',
            status: 'queued',
            createdAt: new Date(now - 60_000).toISOString(),
            order: 1
          }
        ],
        scheduleSlots: [
          {
            id: 'slot-1',
            pageId: 'page-1',
            categoryId: 'cat-1',
            scheduledAt: new Date(now + 60 * 60_000).toISOString(),
            publishAt: new Date(now + 60 * 60_000).toISOString(),
            status: 'scheduled'
          }
        ]
      });

      const result = await service.runPublisherNow();
      const state = await service.loadState();
      const slot = state.scheduleSlots.find((entry) => entry.id === 'slot-1');
      const item = state.queueItems.find((entry) => entry.id === 'item-1');

      assert.equal(result.facebookScheduled, 1);
      assert.equal(item?.status, 'scheduled');
      assert.equal(item?.facebookScheduledPostId, 'fb-post-1');
      assert.equal(slot?.status, 'facebook-scheduled');
      assert.equal(slot?.assignedQueueItemId, 'item-1');
      assert.equal(slot?.facebookScheduledPostId, 'fb-post-1');
    } finally {
      service._refreshPageTokens = originalRefreshPageTokens;
      oauthClient.scheduleFeed = originalScheduleFeed;
    }
  });
});

test('future image slots stay local until they are due', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalSchedulePhoto = oauthClient.schedulePhoto;
    const originalRefreshPageTokens = service._refreshPageTokens;
    const now = Date.now();
    let scheduleCalls = 0;
    service.pageTokens.set('page-1', 'page-token');
    try {
      service._refreshPageTokens = async () => [{ id: 'page-1', access_token: 'page-token', name: 'Page 1' }];
      oauthClient.schedulePhoto = async () => {
        scheduleCalls += 1;
        return { id: 'fb-photo-1' };
      };

      await service.saveState({
        settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
        categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
        queueItems: [
          {
            id: 'item-1',
            pageId: 'page-1',
            categoryId: 'cat-1',
            type: 'image',
            text: 'Keep this local until due',
            mediaPaths: ['C:\\Archive\\one.png'],
            finalMediaPaths: ['C:\\Archive\\one.png'],
            status: 'queued',
            createdAt: new Date(now - 60_000).toISOString(),
            order: 1
          }
        ],
        scheduleSlots: [
          {
            id: 'slot-1',
            pageId: 'page-1',
            categoryId: 'cat-1',
            scheduledAt: new Date(now + 60 * 60_000).toISOString(),
            publishAt: new Date(now + 60 * 60_000).toISOString(),
            status: 'scheduled'
          }
        ]
      });

      const result = await service.runPublisherNow();
      const state = await service.loadState();
      const slot = state.scheduleSlots.find((entry) => entry.id === 'slot-1');
      const item = state.queueItems.find((entry) => entry.id === 'item-1');

      assert.equal(result.facebookScheduled, 0);
      assert.equal(result.published, 0);
      assert.equal(scheduleCalls, 0);
      assert.equal(slot?.status, 'scheduled');
      assert.equal(item?.status, 'queued');
    } finally {
      service._refreshPageTokens = originalRefreshPageTokens;
      oauthClient.schedulePhoto = originalSchedulePhoto;
    }
  });
});

test('publisher synthesizes a Facebook post id for scheduled image posts', async () => {
  await withService(async (service) => {
    const queueItem = {
      id: 'item-1',
      pageId: 'page-1',
      categoryId: 'cat-1',
      type: 'image',
      text: 'Schedule this image',
      status: 'queued'
    };
    const slot = {
      id: 'slot-1',
      pageId: 'page-1',
      categoryId: 'cat-1',
      status: 'scheduled'
    };

    service._applyFacebookScheduledResult(
      queueItem,
      slot,
      { id: 'fb-photo-1' },
      Date.parse('2026-05-30T00:00:00.000Z'),
      '2026-05-29T10:00:00.000Z'
    );

    assert.equal(queueItem.facebookScheduledObjectId, 'fb-photo-1');
    assert.equal(queueItem.facebookScheduledPostId, 'page-1_fb-photo-1');
    assert.equal(slot.facebookScheduledPostId, 'page-1_fb-photo-1');
  });
});

test('due image slots publish live instead of scheduling on Facebook', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalPublishPhoto = oauthClient.publishPhoto;
    const originalSchedulePhoto = oauthClient.schedulePhoto;
    const originalRefreshPageTokens = service._refreshPageTokens;
    const now = Date.now();
    let scheduleCalls = 0;
    service.pageTokens.set('page-1', 'page-token');
    try {
      service._refreshPageTokens = async () => [{ id: 'page-1', access_token: 'page-token', name: 'Page 1' }];
      oauthClient.schedulePhoto = async () => {
        scheduleCalls += 1;
        return { id: 'fb-photo-1' };
      };
      oauthClient.publishPhoto = async ({ filePath, caption }) => ({
        id: 'live-photo-1',
        post_id: 'page-1_live-photo-1',
        filePath,
        caption
      });

      await service.saveState({
        settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
        categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
        queueItems: [
          {
            id: 'item-1',
            pageId: 'page-1',
            categoryId: 'cat-1',
            type: 'image',
            text: 'Publish at due time',
            mediaPaths: ['C:\\Archive\\due.png'],
            finalMediaPaths: ['C:\\Archive\\due.png'],
            status: 'queued',
            createdAt: new Date(now - 60_000).toISOString(),
            order: 1
          }
        ],
        scheduleSlots: [
          {
            id: 'slot-1',
            pageId: 'page-1',
            categoryId: 'cat-1',
            scheduledAt: new Date(now - 60_000).toISOString(),
            publishAt: new Date(now - 60_000).toISOString(),
            status: 'scheduled'
          }
        ]
      });

      const result = await service.runPublisherNow();
      const state = await service.loadState();
      const slot = state.scheduleSlots.find((entry) => entry.id === 'slot-1');
      const item = state.queueItems.find((entry) => entry.id === 'item-1');

      assert.equal(result.facebookScheduled, 0);
      assert.equal(result.published, 1);
      assert.equal(scheduleCalls, 0);
      assert.equal(item?.status, 'published');
      assert.equal(item?.publishedPostId, 'page-1_live-photo-1');
      assert.equal(slot?.status, 'published');
      assert.equal(slot?.publishedPostId, 'page-1_live-photo-1');
    } finally {
      service._refreshPageTokens = originalRefreshPageTokens;
      oauthClient.publishPhoto = originalPublishPhoto;
      oauthClient.schedulePhoto = originalSchedulePhoto;
    }
  });
});

test('loadState repairs Facebook-scheduled slot linkage from the queue item publish time', async () => {
  await withService(async (service) => {
    const now = Date.now();
    const publishAt = new Date(now + 60 * 60_000).toISOString();
    const scheduledPublishTime = String(Math.floor(Date.parse(publishAt) / 1000));
    await service.saveState({
      settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
      categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
      queueItems: [
        {
          id: 'item-1',
          pageId: 'page-1',
          categoryId: 'cat-1',
          type: 'text',
          text: 'Recover slot linkage',
          status: 'scheduled',
          createdAt: new Date(now - 60_000).toISOString(),
          facebookScheduledAt: new Date(now - 30_000).toISOString(),
          facebookScheduledObjectId: 'fb-object-1',
          facebookScheduledPostId: 'fb-post-1',
          facebookScheduledPublishTime: scheduledPublishTime,
          order: 1
        }
      ],
      scheduleSlots: [
        {
          id: 'slot-1',
          pageId: 'page-1',
          categoryId: 'cat-1',
          scheduledAt: publishAt,
          publishAt,
          status: 'scheduled',
          assignedQueueItemId: ''
        }
      ]
    });

    const state = await service.loadState();
    const slot = state.scheduleSlots.find((entry) => entry.id === 'slot-1');

    assert.equal(slot?.status, 'facebook-scheduled');
    assert.equal(slot?.assignedQueueItemId, 'item-1');
    assert.equal(slot?.facebookScheduledPostId, 'fb-post-1');
    assert.equal(slot?.facebookScheduledObjectId, 'fb-object-1');
  });
});

test('publisher reports hidden Facebook scheduled posts explicitly', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalLookupObject = oauthClient.lookupObject;
    const originalFetchPagePosts = oauthClient.fetchPagePosts;
    const originalRefreshPageTokens = service._refreshPageTokens;
    const now = Date.now();
    const lookedUpObjectIds = [];
    service.pageTokens.set('page-1', 'page-token');
    try {
      service._refreshPageTokens = async () => [{ id: 'page-1', access_token: 'page-token', name: 'Page 1' }];
      oauthClient.lookupObject = async ({ objectId }) => {
        lookedUpObjectIds.push(objectId);
        if (objectId === 'page-1_fb-photo-1') {
          return {
            id: objectId,
            is_hidden: true,
            message: 'Still hidden on Facebook'
          };
        }
        return null;
      };
      oauthClient.fetchPagePosts = async () => ({ data: [] });

      await service.saveState({
        settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
        categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
        queueItems: [
          {
            id: 'item-1',
            pageId: 'page-1',
            categoryId: 'cat-1',
            type: 'image',
            text: 'Still hidden on Facebook',
            status: 'scheduled',
            createdAt: new Date(now - 2 * 60 * 60_000).toISOString(),
            facebookScheduledObjectId: 'fb-photo-1',
            facebookScheduledPublishTime: String(Math.floor((now - 60_000) / 1000)),
            order: 1
          }
        ],
        scheduleSlots: [
          {
            id: 'slot-1',
            pageId: 'page-1',
            categoryId: 'cat-1',
            scheduledAt: new Date(now - 60_000).toISOString(),
            publishAt: new Date(now - 60_000).toISOString(),
            status: 'facebook-scheduled',
            assignedQueueItemId: 'item-1',
            facebookScheduledObjectId: 'fb-photo-1'
          }
        ]
      });

      const result = await service.runPublisherNow();
      const state = await service.loadState();
      const slot = state.scheduleSlots.find((entry) => entry.id === 'slot-1');
      const item = state.queueItems.find((entry) => entry.id === 'item-1');

      assert.equal(result.waiting, 1);
      assert.match(slot?.errorMessage || '', /still hidden on the Page timeline/i);
      assert.match(item?.errorMessage || '', /still hidden on the Page timeline/i);
      assert.ok(lookedUpObjectIds.includes('page-1_fb-photo-1'));
    } finally {
      service._refreshPageTokens = originalRefreshPageTokens;
      oauthClient.lookupObject = originalLookupObject;
      oauthClient.fetchPagePosts = originalFetchPagePosts;
    }
  });
});

test('publisher defers queue items added mid-pass until the next run', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalScheduleFeed = oauthClient.scheduleFeed;
    const originalRefreshPageTokens = service._refreshPageTokens;
    const now = Date.now();
    let callCount = 0;
    service.pageTokens.set('page-1', 'page-token');
    try {
      service._refreshPageTokens = async () => [{ id: 'page-1', access_token: 'page-token', name: 'Page 1' }];
      oauthClient.scheduleFeed = async () => {
        callCount += 1;
        if (callCount === 1) {
          const snapshot = await service.loadState();
          await service.saveState({
            settings: snapshot.settings,
            categories: snapshot.categories,
            queueItems: [
              ...snapshot.queueItems,
              {
                id: 'item-2',
                pageId: 'page-1',
                categoryId: 'cat-1',
                type: 'text',
                text: 'Added during the publisher pass',
                status: 'queued',
                createdAt: new Date(now + 1_000).toISOString(),
                order: 2
              }
            ],
            scheduleSlots: snapshot.scheduleSlots
          });
        }
        return {
          id: `fb-object-${callCount}`,
          post_id: `fb-post-${callCount}`
        };
      };

      await service.saveState({
        settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
        categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
        queueItems: [
          {
            id: 'item-1',
            pageId: 'page-1',
            categoryId: 'cat-1',
            type: 'text',
            text: 'Original queue item',
            status: 'queued',
            createdAt: new Date(now - 60_000).toISOString(),
            order: 1
          }
        ],
        scheduleSlots: [
          {
            id: 'slot-1',
            pageId: 'page-1',
            categoryId: 'cat-1',
            scheduledAt: new Date(now + 60 * 60_000).toISOString(),
            publishAt: new Date(now + 60 * 60_000).toISOString(),
            status: 'scheduled'
          },
          {
            id: 'slot-2',
            pageId: 'page-1',
            categoryId: 'cat-1',
            scheduledAt: new Date(now + 2 * 60 * 60_000).toISOString(),
            publishAt: new Date(now + 2 * 60 * 60_000).toISOString(),
            status: 'scheduled'
          }
        ]
      });

      const firstResult = await service.runPublisherNow();
      const firstState = await service.loadState();
      const firstPassItemTwo = firstState.queueItems.find((entry) => entry.id === 'item-2');
      const firstPassSlotTwo = firstState.scheduleSlots.find((entry) => entry.id === 'slot-2');

      assert.equal(firstResult.facebookScheduled, 1);
      assert.equal(firstPassItemTwo?.status, 'queued');
      assert.equal(firstPassSlotTwo?.status, 'scheduled');
      assert.equal(firstPassSlotTwo?.assignedQueueItemId, '');

      const secondResult = await service.runPublisherNow();
      const secondState = await service.loadState();
      const secondPassItemTwo = secondState.queueItems.find((entry) => entry.id === 'item-2');
      const secondPassSlotTwo = secondState.scheduleSlots.find((entry) => entry.id === 'slot-2');

      assert.equal(secondResult.facebookScheduled, 1);
      assert.equal(secondPassItemTwo?.status, 'scheduled');
      assert.equal(secondPassSlotTwo?.status, 'facebook-scheduled');
      assert.equal(secondPassSlotTwo?.assignedQueueItemId, 'item-2');
    } finally {
      service._refreshPageTokens = originalRefreshPageTokens;
      oauthClient.scheduleFeed = originalScheduleFeed;
    }
  });
});

test('saveState and loadState preserve multi-image queue item paths', async () => {
  await withService(async (service) => {
    await service.saveState({
      settings: {},
      categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Gallery' }],
      queueItems: [
        {
          id: 'multi-image-item',
          pageId: 'page-1',
          categoryId: 'cat-1',
          type: 'image',
          text: 'Gallery post',
          mediaPaths: ['C:\\Archive\\image-1.png', 'C:\\Archive\\image-2.png'],
          finalMediaPaths: ['C:\\Archive\\image-1.png', 'C:\\Archive\\image-2.png'],
          status: 'queued'
        }
      ],
      scheduleSlots: []
    });

    const state = await service.loadState();
    const item = state.queueItems.find((entry) => entry.id === 'multi-image-item');

    assert.deepEqual(item.mediaPaths, ['C:\\Archive\\image-1.png', 'C:\\Archive\\image-2.png']);
    assert.deepEqual(item.finalMediaPaths, ['C:\\Archive\\image-1.png', 'C:\\Archive\\image-2.png']);
    assert.equal(item.mediaPath, 'C:\\Archive\\image-1.png');
    assert.equal(item.finalMediaPath, 'C:\\Archive\\image-1.png');
  });
});

test('scheduler uses the multi-photo flow when scheduling a multi-image queue item', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalUploadPhotoAttachment = oauthClient.uploadPhotoAttachment;
    const originalScheduleMultiPhotoFeed = oauthClient.scheduleMultiPhotoFeed;
    service.pageTokens.set('page-1', 'page-token');
    try {
      const uploadedFilePaths = [];
      oauthClient.uploadPhotoAttachment = async ({ filePath }) => {
        uploadedFilePaths.push(filePath);
        return { id: `photo-${uploadedFilePaths.length}` };
      };
      oauthClient.scheduleMultiPhotoFeed = async ({ photoIds, message, scheduledPublishTime }) => ({
        id: 'scheduled-feed-1',
        photoIds,
        message,
        scheduledPublishTime
      });

      const result = await service._scheduleQueueItemOnFacebook(
        {
          id: 'queue-item-1',
          pageId: 'page-1',
          categoryId: 'cat-1',
          type: 'image',
          text: 'Two photos',
          mediaPaths: ['C:\\Archive\\a.png', 'C:\\Archive\\b.png'],
          finalMediaPaths: ['C:\\Archive\\a.png', 'C:\\Archive\\b.png']
        },
        {
          id: 'slot-1',
          pageId: 'page-1',
          categoryId: 'cat-1',
          scheduledAt: '2026-04-28T19:30:00.000Z',
          publishAt: '2026-04-28T19:30:00.000Z',
          status: 'scheduled'
        }
      );

      assert.deepEqual(uploadedFilePaths, ['C:\\Archive\\a.png', 'C:\\Archive\\b.png']);
      assert.deepEqual(result.photoIds, ['photo-1', 'photo-2']);
      assert.equal(result.message, 'Two photos');
      assert.equal(result.scheduledPublishTime, Math.floor(Date.parse('2026-04-28T19:30:00.000Z') / 1000));
    } finally {
      oauthClient.uploadPhotoAttachment = originalUploadPhotoAttachment;
      oauthClient.scheduleMultiPhotoFeed = originalScheduleMultiPhotoFeed;
    }
  });
});

test('live publish uses the multi-photo flow when a queue item has multiple images', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalUploadPhotoAttachment = oauthClient.uploadPhotoAttachment;
    const originalPublishMultiPhotoFeed = oauthClient.publishMultiPhotoFeed;
    service.pageTokens.set('page-1', 'page-token');
    try {
      const uploadedFilePaths = [];
      oauthClient.uploadPhotoAttachment = async ({ filePath }) => {
        uploadedFilePaths.push(filePath);
        return { id: `live-photo-${uploadedFilePaths.length}` };
      };
      oauthClient.publishMultiPhotoFeed = async ({ photoIds, message }) => ({
        id: 'live-feed-1',
        photoIds,
        message
      });

      const result = await service._publishQueueItemLive({
        id: 'queue-item-live',
        pageId: 'page-1',
        categoryId: 'cat-1',
        type: 'image',
        text: 'Publish these now',
        mediaPaths: ['C:\\Archive\\1.png', 'C:\\Archive\\2.png'],
        finalMediaPaths: ['C:\\Archive\\1.png', 'C:\\Archive\\2.png']
      });

      assert.deepEqual(uploadedFilePaths, ['C:\\Archive\\1.png', 'C:\\Archive\\2.png']);
      assert.deepEqual(result.photoIds, ['live-photo-1', 'live-photo-2']);
      assert.equal(result.message, 'Publish these now');
    } finally {
      oauthClient.uploadPhotoAttachment = originalUploadPhotoAttachment;
      oauthClient.publishMultiPhotoFeed = originalPublishMultiPhotoFeed;
    }
  });
});

test('manual publish also publishes a Story when enabled', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalPublishPhoto = oauthClient.publishPhoto;
    const originalUploadPhotoAttachment = oauthClient.uploadPhotoAttachment;
    const originalPublishPhotoStory = oauthClient.publishPhotoStory;
    service.pageTokens.set('page-1', 'page-token');
    service._refreshPageTokens = async () => [];
    try {
      const storyUploads = [];
      oauthClient.publishPhoto = async ({ filePath, caption }) => ({
        id: 'feed-post-1',
        post_id: 'page-1_feed-post-1',
        filePath,
        caption
      });
      oauthClient.uploadPhotoAttachment = async ({ filePath }) => {
        storyUploads.push(filePath);
        return { id: 'story-photo-1' };
      };
      oauthClient.publishPhotoStory = async ({ photoId }) => ({
        id: 'story-post-1',
        post_id: `story-${photoId}`
      });

      await service.saveState({
        settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
        categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
        queueItems: [
          {
            id: 'story-item',
            pageId: 'page-1',
            categoryId: 'cat-1',
            type: 'image',
            text: 'Share this everywhere',
            mediaPaths: ['C:\\Archive\\story.png'],
            finalMediaPaths: ['C:\\Archive\\story.png'],
            publishToStory: true,
            status: 'queued',
            createdAt: new Date().toISOString(),
            order: 1
          }
        ],
        scheduleSlots: []
      });

      const result = await service.publishQueueItemNow('story-item');
      const state = await service.loadState();
      const item = state.queueItems.find((entry) => entry.id === 'story-item');

      assert.equal(result.ok, true);
      assert.equal(item?.status, 'published');
      assert.equal(item?.storyStatus, 'published');
      assert.equal(item?.storyPostId, 'story-story-photo-1');
      assert.deepEqual(storyUploads, ['C:\\Archive\\story.png']);
    } finally {
      oauthClient.publishPhoto = originalPublishPhoto;
      oauthClient.uploadPhotoAttachment = originalUploadPhotoAttachment;
      oauthClient.publishPhotoStory = originalPublishPhotoStory;
    }
  });
});

test('story publishing treats Meta application request limits as retryable', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalUploadPhotoAttachment = oauthClient.uploadPhotoAttachment;
    const originalPublishPhotoStory = oauthClient.publishPhotoStory;
    service.pageTokens.set('page-1', 'page-token');
    service._refreshPageTokens = async () => [];
    try {
      oauthClient.uploadPhotoAttachment = async () => ({ id: 'story-photo-1' });
      oauthClient.publishPhotoStory = async () => {
        throw new Error('(#4) Application request limit reached');
      };

      await service.saveState({
        settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
        categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
        queueItems: [
          {
            id: 'published-item',
            pageId: 'page-1',
            categoryId: 'cat-1',
            type: 'image',
            text: 'Published already',
            mediaPaths: ['C:\\Archive\\story.png'],
            finalMediaPaths: ['C:\\Archive\\story.png'],
            publishToStory: true,
            status: 'published',
            publishedAt: new Date().toISOString(),
            publishedPostId: 'page-1_feed-post-1',
            storyStatus: 'pending',
            createdAt: new Date().toISOString(),
            order: 1
          }
        ],
        scheduleSlots: []
      });

      const firstPass = await service.runPublisherNow();
      const state = await service.loadState();
      const item = state.queueItems.find((entry) => entry.id === 'published-item');

      assert.equal(firstPass.storyRetried, 1);
      assert.equal(item?.storyStatus, 'retrying');
      assert.match(item?.storyLastError || '', /Application request limit reached/);
      assert.ok(item?.nextStoryRetryAt);
    } finally {
      oauthClient.uploadPhotoAttachment = originalUploadPhotoAttachment;
      oauthClient.publishPhotoStory = originalPublishPhotoStory;
    }
  });
});

test('story publishing retries after a retryable failure', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalUploadPhotoAttachment = oauthClient.uploadPhotoAttachment;
    const originalPublishPhotoStory = oauthClient.publishPhotoStory;
    service.pageTokens.set('page-1', 'page-token');
    service._refreshPageTokens = async () => [];
    try {
      let attempts = 0;
      oauthClient.uploadPhotoAttachment = async () => ({ id: 'story-photo-1' });
      oauthClient.publishPhotoStory = async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('Network timeout while publishing Story.');
        }
        return { id: 'story-post-1', post_id: 'story-post-1' };
      };

      await service.saveState({
        settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
        categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
        queueItems: [
          {
            id: 'published-item',
            pageId: 'page-1',
            categoryId: 'cat-1',
            type: 'image',
            text: 'Published already',
            mediaPaths: ['C:\\Archive\\story.png'],
            finalMediaPaths: ['C:\\Archive\\story.png'],
            publishToStory: true,
            status: 'published',
            publishedAt: new Date().toISOString(),
            publishedPostId: 'page-1_feed-post-1',
            storyStatus: 'pending',
            createdAt: new Date().toISOString(),
            order: 1
          }
        ],
        scheduleSlots: []
      });

      const firstPass = await service.runPublisherNow();
      let state = await service.loadState();
      let item = state.queueItems.find((entry) => entry.id === 'published-item');

      assert.equal(firstPass.storyRetried, 1);
      assert.equal(item?.storyStatus, 'retrying');
      assert.match(item?.storyLastError || '', /Network timeout/);
      assert.ok(item?.nextStoryRetryAt);

      item.nextStoryRetryAt = new Date(Date.now() - 1_000).toISOString();
      await service.saveState(state);

      const secondPass = await service.runPublisherNow();
      state = await service.loadState();
      item = state.queueItems.find((entry) => entry.id === 'published-item');

      assert.equal(secondPass.storyRetried, 1);
      assert.equal(item?.storyStatus, 'published');
      assert.equal(item?.storyPostId, 'story-post-1');
      assert.equal(item?.storyLastError, '');
    } finally {
      oauthClient.uploadPhotoAttachment = originalUploadPhotoAttachment;
      oauthClient.publishPhotoStory = originalPublishPhotoStory;
    }
  });
});

test('failed Story items do not retry forever on every publisher pass', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalUploadPhotoAttachment = oauthClient.uploadPhotoAttachment;
    service.pageTokens.set('page-1', 'page-token');
    service._refreshPageTokens = async () => [];
    try {
      let uploadAttempts = 0;
      oauthClient.uploadPhotoAttachment = async () => {
        uploadAttempts += 1;
        return { id: 'story-photo-1' };
      };

      await service.saveState({
        settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
        categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
        queueItems: [
          {
            id: 'failed-story-item',
            pageId: 'page-1',
            categoryId: 'cat-1',
            type: 'image',
            text: 'Do not hammer retries',
            mediaPaths: ['C:\\Archive\\story.png'],
            finalMediaPaths: ['C:\\Archive\\story.png'],
            publishToStory: true,
            status: 'published',
            publishedAt: new Date().toISOString(),
            publishedPostId: 'page-1_feed-post-1',
            storyStatus: 'failed',
            storyRetryCount: 6,
            storyLastError: 'Permanent failure',
            createdAt: new Date().toISOString(),
            order: 1
          }
        ],
        scheduleSlots: []
      });

      const result = await service.runPublisherNow();
      const state = await service.loadState();
      const item = state.queueItems.find((entry) => entry.id === 'failed-story-item');

      assert.equal(result.storyRetried, 0);
      assert.equal(uploadAttempts, 0);
      assert.equal(item?.storyStatus, 'failed');
      assert.equal(item?.storyLastError, 'Permanent failure');
    } finally {
      oauthClient.uploadPhotoAttachment = originalUploadPhotoAttachment;
    }
  });
});
