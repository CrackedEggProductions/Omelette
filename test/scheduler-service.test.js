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

async function withService(fn, options = {}) {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'omelette-scheduler-service-'));
  process.env.OMELETTE_CONFIG_DIR = path.join(tempRoot, 'config');
  delete process.env.OMELETTE_STATE_FILE;
  delete process.env.OMELETTE_BACKUP_DIR;
  clearModules();
  let service = null;
  try {
    const BackendService = require(serviceModulePath);
    service = new BackendService({ startPublisherLoop: false, ...options });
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

test('Page token refreshes are cached between publisher passes', async () => {
  await withService(async (service) => {
    let fetchCount = 0;
    service.onboarding.fetchPageList = async () => {
      fetchCount += 1;
      return [{ id: 'page-1', name: 'Page 1', access_token: 'page-token' }];
    };
    service.nextPageTokenRefreshAt = 0;
    service.cachedPages = [];

    await service._refreshPageTokens({ force: true });
    await service._refreshPageTokens();

    assert.equal(fetchCount, 1);
    assert.equal(service.pageTokens.get('page-1'), 'page-token');
  });
});

test('onboarding status checks preserve every Page returned by hosted handoff', async () => {
  await withService(async (service) => {
    const pages = [
      { id: 'page-1', name: 'Page 1', access_token: 'token-1' },
      { id: 'page-2', name: 'Page 2', access_token: 'token-2' },
      { id: 'page-3', name: 'Page 3', access_token: 'token-3' },
      { id: 'page-4', name: 'Page 4', access_token: 'token-4' },
      { id: 'page-5', name: 'Page 5', access_token: 'token-5' }
    ];
    service.onboarding.startWizard = async () => ({ ok: true, pages });
    let checkedPages = null;
    service.testAllConnections = async (options) => {
      checkedPages = options.pages;
      return { pages: options.pages, results: [] };
    };

    const result = await service.startOnboardingWizard({});

    assert.deepEqual(result.pages, pages);
    assert.deepEqual(checkedPages, pages);
  });
});

test('saving Page selection does not replace the selected set with a fresh account list', async () => {
  await withService(async (service) => {
    const selectedPages = [
      { id: 'page-2', name: 'Page 2', access_token: 'token-2' },
      { id: 'page-5', name: 'Page 5', access_token: 'token-5' }
    ];
    service.onboarding.selectPages = async () => ({ ok: true, pages: selectedPages });
    let checkedPages = null;
    service.testAllConnections = async (options) => {
      checkedPages = options.pages;
      return { pages: options.pages, results: [] };
    };

    const result = await service.saveOnboardingPageSelection({ pageIds: ['page-2', 'page-5'] });

    assert.deepEqual(result.pages, selectedPages);
    assert.deepEqual(checkedPages, selectedPages);
  });
});

test('Page connection checks classify startup network failures as transient', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalFetchJson = oauthClient.fetchJson;
    try {
      oauthClient.fetchJson = async () => {
        const error = new Error('getaddrinfo ENOTFOUND graph.facebook.com');
        error.code = 'ENOTFOUND';
        throw error;
      };

      const result = await service._testPage({
        id: 'page-1',
        name: 'Page 1',
        access_token: 'page-token'
      });

      assert.equal(result.ok, false);
      assert.equal(result.transient, true);
      assert.equal(result.reconnectRequired, false);
      assert.match(result.message, /retry/i);
    } finally {
      oauthClient.fetchJson = originalFetchJson;
    }
  });
});

test('Page connection checks reserve reconnect-required status for Meta token rejection', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalFetchJson = oauthClient.fetchJson;
    try {
      oauthClient.fetchJson = async () => {
        const error = new Error('Invalid OAuth access token.');
        error.payload = { error: { code: 190, message: 'Invalid OAuth access token.' } };
        throw error;
      };

      const result = await service._testPage({
        id: 'page-1',
        name: 'Page 1',
        access_token: 'page-token'
      });

      assert.equal(result.ok, false);
      assert.equal(result.transient, false);
      assert.equal(result.reconnectRequired, true);
      assert.match(result.message, /Reconnect Meta/i);
    } finally {
      oauthClient.fetchJson = originalFetchJson;
    }
  });
});

test('syncing an unchanged Page list does not rewrite renderer state', async () => {
  await withService(async (service) => {
    const stateStore = require(stateStoreModulePath);
    const originalSaveRendererState = stateStore.saveRendererState;
    service.rendererState.settings.pages = [{ id: 'page-1', name: 'Page 1' }];
    service.rendererState.settings.defaultPageId = 'page-1';
    let saveCount = 0;
    stateStore.saveRendererState = async (state) => {
      saveCount += 1;
      return originalSaveRendererState(state);
    };
    try {
      const pages = await service._syncRendererPages([{ id: 'page-1', name: 'Page 1', access_token: 'secret' }]);

      assert.deepEqual(pages, [{ id: 'page-1', name: 'Page 1' }]);
      assert.equal(saveCount, 0);
    } finally {
      stateStore.saveRendererState = originalSaveRendererState;
    }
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

test('loadState realigns active slot publish times to the scheduled time', async () => {
  await withService(async (service) => {
    const now = Date.now();
    const stateStore = require(stateStoreModulePath);
    const scheduledAt = new Date(now + 60 * 60_000).toISOString();
    const jitteredPublishAt = new Date(now + 64 * 60_000 + 12_750).toISOString();

    await stateStore.saveRendererState({
      settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
      categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
      queueItems: [],
      scheduleSlots: [
        {
          id: 'slot-jittered',
          pageId: 'page-1',
          categoryId: 'cat-1',
          scheduledAt,
          publishAt: jitteredPublishAt,
          status: 'scheduled'
        }
      ]
    });

    const state = await service.loadState();
    const slot = state.scheduleSlots.find((entry) => entry.id === 'slot-jittered');

    assert.equal(slot?.scheduledAt, scheduledAt);
    assert.equal(slot?.publishAt, scheduledAt);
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

test('renderer explicit delete markers cannot hide backend scheduled Facebook records', async () => {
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

    await assert.rejects(service.saveState({
      settings: {},
      categories: [],
      queueItems: [],
      scheduleSlots: [],
      __deleteQueueItemIds: ['scheduled-item'],
      __deleteScheduleSlotIds: ['scheduled-slot'],
      __deleteCategoryIds: ['cat-1']
    }), /cancel.*remote|remote.*cancel/i);

    const state = await service.loadState();
    assert.equal(state.categories.length, 1);
    assert.equal(state.queueItems.length, 1);
    assert.equal(state.scheduleSlots.length, 1);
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
    let concurrentSave;
    service.pageTokens.set('page-1', 'page-token');
    try {
      service._refreshPageTokens = async () => [{ id: 'page-1', access_token: 'page-token', name: 'Page 1' }];
      oauthClient.scheduleFeed = async () => {
        const snapshot = await service.loadState();
        concurrentSave = service.saveState({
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
      await concurrentSave;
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

test('publisher preserves a scheduled photo object without inventing a post id', async () => {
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
    assert.equal(queueItem.facebookScheduledPostId, '');
    assert.equal(slot.facebookScheduledPostId, '');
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
    const originalLookupPost = oauthClient.lookupPost;
    const originalFetchPagePosts = oauthClient.fetchPagePosts;
    const originalFetchScheduledPosts = oauthClient.fetchScheduledPosts;
    const originalFetchPublishedPosts = oauthClient.fetchPublishedPosts;
    const originalRefreshPageTokens = service._refreshPageTokens;
    const now = Date.now();
    const lookedUpObjectIds = [];
    service.pageTokens.set('page-1', 'page-token');
    try {
      service._refreshPageTokens = async () => [{ id: 'page-1', access_token: 'page-token', name: 'Page 1' }];
      oauthClient.lookupPost = async ({ objectId }) => {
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
      oauthClient.fetchScheduledPosts = async () => ({ data: [] });
      oauthClient.fetchPublishedPosts = async () => ({ data: [] });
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
      oauthClient.lookupPost = originalLookupPost;
      oauthClient.fetchScheduledPosts = originalFetchScheduledPosts;
      oauthClient.fetchPublishedPosts = originalFetchPublishedPosts;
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
    let concurrentSave;
    let callCount = 0;
    service.pageTokens.set('page-1', 'page-token');
    try {
      service._refreshPageTokens = async () => [{ id: 'page-1', access_token: 'page-token', name: 'Page 1' }];
      oauthClient.scheduleFeed = async () => {
        callCount += 1;
        if (callCount === 1) {
          const snapshot = await service.loadState();
          concurrentSave = service.saveState({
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
      await concurrentSave;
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

test('publisher does not consume an explicitly assigned future queue item for an older overdue slot', async () => {
  await withService(async (service) => {
    const now = Date.now();
    await service.saveState({
      settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
      categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
      queueItems: [
        {
          id: 'future-item',
          pageId: 'page-1',
          categoryId: 'cat-1',
          type: 'image',
          text: 'Reserved for tomorrow',
          mediaPaths: ['C:\\Archive\\reserved.png'],
          finalMediaPaths: ['C:\\Archive\\reserved.png'],
          assignedSlotId: 'slot-future',
          assignedScheduledAt: new Date(now + 24 * 60 * 60_000).toISOString(),
          scheduleLog: [{
            action: 'assigned',
            slotId: 'slot-future',
            scheduledAt: new Date(now + 24 * 60 * 60_000).toISOString()
          }],
          status: 'queued',
          createdAt: new Date(now - 60_000).toISOString(),
          order: 1
        }
      ],
      scheduleSlots: [
        {
          id: 'slot-overdue',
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
          scheduledAt: new Date(now + 24 * 60 * 60_000).toISOString(),
          publishAt: new Date(now + 24 * 60 * 60_000).toISOString(),
          status: 'scheduled'
        }
      ]
    });

    const result = await service.runPublisherNow();
    const state = await service.loadState();
    const overdueSlot = state.scheduleSlots.find((slot) => slot.id === 'slot-overdue');
    const futureSlot = state.scheduleSlots.find((slot) => slot.id === 'slot-future');
    const futureItem = state.queueItems.find((item) => item.id === 'future-item');

    assert.equal(result.skippedNoContent, 1);
    assert.equal(overdueSlot?.status, 'no-content');
    assert.equal(futureSlot?.assignedQueueItemId, 'future-item');
    assert.equal(futureItem?.status, 'queued');
  });
});

test('transient live publish failures retry five minutes later', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalPublishPhoto = oauthClient.publishPhoto;
    const originalNow = Date.now;
    const baseNow = Date.parse('2026-09-01T13:00:00.000Z');
    Date.now = () => baseNow;
    service.pageTokens.set('page-1', 'page-token');
    service._refreshPageTokens = async () => [];
    try {
      oauthClient.publishPhoto = async () => {
        const error = new Error('network timeout while publishing');
        error.code = 'ETIMEDOUT';
        throw error;
      };
      await service.saveState({
        settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
        categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
        queueItems: [
          {
            id: 'retry-item',
            pageId: 'page-1',
            categoryId: 'cat-1',
            type: 'image',
            text: 'Retry me',
            mediaPaths: ['C:\\Archive\\retry.png'],
            finalMediaPaths: ['C:\\Archive\\retry.png'],
            assignedSlotId: 'slot-retry',
            assignedScheduledAt: new Date(baseNow - 60_000).toISOString(),
            status: 'queued',
            createdAt: new Date(baseNow - 120_000).toISOString(),
            order: 1
          }
        ],
        scheduleSlots: [
          {
            id: 'slot-retry',
            pageId: 'page-1',
            categoryId: 'cat-1',
            scheduledAt: new Date(baseNow - 60_000).toISOString(),
            publishAt: new Date(baseNow - 60_000).toISOString(),
            status: 'scheduled'
          }
        ]
      });

      const result = await service.runPublisherNow();
      const state = await service.loadState();
      const slot = state.scheduleSlots.find((entry) => entry.id === 'slot-retry');
      const item = state.queueItems.find((entry) => entry.id === 'retry-item');

      assert.equal(result.waiting, 1);
      assert.equal(slot?.status, 'retrying');
      assert.equal(item?.status, 'retrying');
      assert.equal(slot?.retryCount, 1);
      assert.equal(item?.retryCount, 1);
      assert.equal(slot?.nextRetryAt, new Date(baseNow + 5 * 60_000).toISOString());
      assert.equal(item?.nextRetryAt, new Date(baseNow + 5 * 60_000).toISOString());
    } finally {
      Date.now = originalNow;
      oauthClient.publishPhoto = originalPublishPhoto;
    }
  });
});

test('raw offline socket errors use the five-minute retry policy', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalPublishPhoto = oauthClient.publishPhoto;
    const originalNow = Date.now;
    const baseNow = Date.parse('2026-09-01T13:00:00.000Z');
    Date.now = () => baseNow;
    service.pageTokens.set('page-1', 'page-token');
    service._refreshPageTokens = async () => [];
    try {
      oauthClient.publishPhoto = async () => {
        const error = new Error('getaddrinfo ENOTFOUND graph.facebook.com');
        error.code = 'ENOTFOUND';
        throw error;
      };
      await service.saveState({
        settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
        categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
        queueItems: [{
          id: 'offline-item',
          pageId: 'page-1',
          categoryId: 'cat-1',
          type: 'image',
          text: 'Retry offline',
          mediaPaths: ['C:\\Archive\\offline.png'],
          finalMediaPaths: ['C:\\Archive\\offline.png'],
          assignedSlotId: 'slot-offline',
          assignedScheduledAt: new Date(baseNow).toISOString(),
          status: 'queued',
          createdAt: new Date(baseNow - 60_000).toISOString(),
          order: 1
        }],
        scheduleSlots: [{
          id: 'slot-offline',
          pageId: 'page-1',
          categoryId: 'cat-1',
          scheduledAt: new Date(baseNow).toISOString(),
          publishAt: new Date(baseNow).toISOString(),
          status: 'scheduled'
        }]
      });

      await service.runPublisherNow();
      const state = await service.loadState();
      const item = state.queueItems.find((entry) => entry.id === 'offline-item');

      assert.equal(item?.status, 'retrying');
      assert.equal(item?.nextRetryAt, new Date(baseNow + 5 * 60_000).toISOString());
    } finally {
      Date.now = originalNow;
      oauthClient.publishPhoto = originalPublishPhoto;
    }
  });
});

test('ambiguous live publish failures reconcile before another write', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originals = {
      publishPhoto: oauthClient.publishPhoto,
      fetchScheduledPosts: oauthClient.fetchScheduledPosts,
      fetchPublishedPosts: oauthClient.fetchPublishedPosts,
      fetchPagePosts: oauthClient.fetchPagePosts
    };
    const originalNow = Date.now;
    const baseNow = Date.parse('2026-09-01T13:00:00.000Z');
    let now = baseNow;
    let publishCalls = 0;
    Date.now = () => now;
    service.pageTokens.set('page-1', 'page-token');
    service._refreshPageTokens = async () => [];
    try {
      oauthClient.publishPhoto = async () => {
        publishCalls += 1;
        const error = new Error('Facebook request timed out');
        error.code = 'ETIMEDOUT';
        throw error;
      };
      oauthClient.fetchScheduledPosts = async () => ({ data: [] });
      oauthClient.fetchPublishedPosts = async () => ({
        data: [{
          id: 'page-1_live-photo-1',
          message: 'Reconcile me',
          created_time: new Date(baseNow).toISOString(),
          is_published: true,
          is_hidden: false
        }]
      });
      oauthClient.fetchPagePosts = async () => ({ data: [] });
      await service.saveState({
        settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
        categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
        queueItems: [{
          id: 'ambiguous-item',
          pageId: 'page-1',
          categoryId: 'cat-1',
          type: 'image',
          text: 'Reconcile me',
          mediaPaths: ['C:\\Archive\\ambiguous.png'],
          finalMediaPaths: ['C:\\Archive\\ambiguous.png'],
          assignedSlotId: 'slot-ambiguous',
          assignedScheduledAt: new Date(baseNow).toISOString(),
          status: 'queued',
          createdAt: new Date(baseNow - 60_000).toISOString(),
          order: 1
        }],
        scheduleSlots: [{
          id: 'slot-ambiguous',
          pageId: 'page-1',
          categoryId: 'cat-1',
          scheduledAt: new Date(baseNow).toISOString(),
          publishAt: new Date(baseNow).toISOString(),
          status: 'scheduled'
        }]
      });

      await service.runPublisherNow();
      now = baseNow + 5 * 60_000;
      await service.runPublisherNow();
      const state = await service.loadState();
      const item = state.queueItems.find((entry) => entry.id === 'ambiguous-item');

      assert.equal(publishCalls, 1);
      assert.equal(item?.status, 'published');
      assert.equal(item?.publishedPostId, 'page-1_live-photo-1');
      assert.equal(item?.publishReconciliationRequired, false);
    } finally {
      Date.now = originalNow;
      Object.assign(oauthClient, originals);
    }
  });
});

test('retry exhaustion rolls an assigned post to the next day and cascades later assignments', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalPublishPhoto = oauthClient.publishPhoto;
    const originalNow = Date.now;
    const baseNow = Date.parse('2026-09-01T01:00:00.000Z');
    const dayMs = 24 * 60 * 60_000;
    service.pageTokens.set('page-1', 'page-token');
    service._refreshPageTokens = async () => [];
    try {
      oauthClient.publishPhoto = async () => {
        const error = new Error('fetch failed');
        error.code = 'ENOTFOUND';
        throw error;
      };
      await service.saveState({
        settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
        categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
        queueItems: [
          {
            id: 'item-a',
            pageId: 'page-1',
            categoryId: 'cat-1',
            type: 'image',
            text: 'First item',
            mediaPaths: ['C:\\Archive\\a.png'],
            finalMediaPaths: ['C:\\Archive\\a.png'],
            assignedSlotId: 'slot-day-0',
            assignedScheduledAt: new Date(baseNow).toISOString(),
            status: 'queued',
            createdAt: new Date(baseNow - 180_000).toISOString(),
            order: 1
          },
          {
            id: 'item-b',
            pageId: 'page-1',
            categoryId: 'cat-1',
            type: 'image',
            text: 'Second item',
            mediaPaths: ['C:\\Archive\\b.png'],
            finalMediaPaths: ['C:\\Archive\\b.png'],
            assignedSlotId: 'slot-day-1',
            assignedScheduledAt: new Date(baseNow + dayMs).toISOString(),
            status: 'queued',
            createdAt: new Date(baseNow - 120_000).toISOString(),
            order: 2
          },
          {
            id: 'item-c',
            pageId: 'page-1',
            categoryId: 'cat-1',
            type: 'image',
            text: 'Third item',
            mediaPaths: ['C:\\Archive\\c.png'],
            finalMediaPaths: ['C:\\Archive\\c.png'],
            assignedSlotId: 'slot-day-2',
            assignedScheduledAt: new Date(baseNow + 2 * dayMs).toISOString(),
            status: 'queued',
            createdAt: new Date(baseNow - 60_000).toISOString(),
            order: 3
          }
        ],
        scheduleSlots: [
          {
            id: 'slot-day-0',
            pageId: 'page-1',
            categoryId: 'cat-1',
            scheduledAt: new Date(baseNow).toISOString(),
            publishAt: new Date(baseNow).toISOString(),
            status: 'scheduled'
          },
          {
            id: 'slot-day-1',
            pageId: 'page-1',
            categoryId: 'cat-1',
            scheduledAt: new Date(baseNow + dayMs).toISOString(),
            publishAt: new Date(baseNow + dayMs).toISOString(),
            status: 'scheduled'
          },
          {
            id: 'slot-day-2',
            pageId: 'page-1',
            categoryId: 'cat-1',
            scheduledAt: new Date(baseNow + 2 * dayMs).toISOString(),
            publishAt: new Date(baseNow + 2 * dayMs).toISOString(),
            status: 'scheduled'
          }
        ]
      });

      for (let attempt = 0; attempt < 13; attempt += 1) {
        Date.now = () => baseNow + attempt * 5 * 60_000;
        await service.runPublisherNow();
      }

      const state = await service.loadState();
      const itemA = state.queueItems.find((entry) => entry.id === 'item-a');
      const itemB = state.queueItems.find((entry) => entry.id === 'item-b');
      const itemC = state.queueItems.find((entry) => entry.id === 'item-c');
      const slotDay1 = state.scheduleSlots.find((entry) => entry.id === 'slot-day-1');
      const slotDay2 = state.scheduleSlots.find((entry) => entry.id === 'slot-day-2');
      const cascadedSlot = state.scheduleSlots.find((entry) =>
        entry.id !== 'slot-day-0' &&
        entry.id !== 'slot-day-1' &&
        entry.id !== 'slot-day-2' &&
        entry.assignedQueueItemId === 'item-c'
      );

      assert.equal(itemA?.assignedSlotId, 'slot-day-1');
      assert.equal(itemB?.assignedSlotId, 'slot-day-2');
      assert.equal(slotDay1?.assignedQueueItemId, 'item-a');
      assert.equal(slotDay2?.assignedQueueItemId, 'item-b');
      assert.equal(cascadedSlot?.assignedQueueItemId, 'item-c');
      assert.equal(cascadedSlot?.scheduledAt, new Date(baseNow + 3 * dayMs).toISOString());
    } finally {
      Date.now = originalNow;
      oauthClient.publishPhoto = originalPublishPhoto;
    }
  });
});

test('permanent publish failures stay on the original slot and require manual attention', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalPublishPhoto = oauthClient.publishPhoto;
    const originalNow = Date.now;
    const baseNow = Date.parse('2026-09-01T13:00:00.000Z');
    Date.now = () => baseNow;
    service.pageTokens.set('page-1', 'page-token');
    service._refreshPageTokens = async () => [];
    try {
      oauthClient.publishPhoto = async () => {
        throw Object.assign(new Error('Image queue items require a media file.'), { safeBeforePublish: true });
      };
      await service.saveState({
        settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
        categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
        queueItems: [
          {
            id: 'failed-item',
            pageId: 'page-1',
            categoryId: 'cat-1',
            type: 'image',
            text: 'Broken media',
            mediaPaths: ['C:\\Archive\\missing.png'],
            finalMediaPaths: ['C:\\Archive\\missing.png'],
            assignedSlotId: 'slot-failed',
            assignedScheduledAt: new Date(baseNow - 60_000).toISOString(),
            status: 'queued',
            createdAt: new Date(baseNow - 120_000).toISOString(),
            order: 1
          }
        ],
        scheduleSlots: [
          {
            id: 'slot-failed',
            pageId: 'page-1',
            categoryId: 'cat-1',
            scheduledAt: new Date(baseNow - 60_000).toISOString(),
            publishAt: new Date(baseNow - 60_000).toISOString(),
            status: 'scheduled'
          }
        ]
      });

      const result = await service.runPublisherNow();
      const state = await service.loadState();
      const slot = state.scheduleSlots.find((entry) => entry.id === 'slot-failed');
      const item = state.queueItems.find((entry) => entry.id === 'failed-item');

      assert.equal(result.failed, 1);
      assert.equal(slot?.status, 'failed');
      assert.equal(item?.status, 'failed');
      assert.equal(item?.assignedSlotId, 'slot-failed');
    } finally {
      Date.now = originalNow;
      oauthClient.publishPhoto = originalPublishPhoto;
    }
  });
});

test('saveState and loadState preserve explicit slot assignment metadata', async () => {
  await withService(async (service) => {
    const scheduledAt = '2026-09-02T01:00:00.000Z';
    await service.saveState({
      settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
      categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
      queueItems: [
        {
          id: 'explicit-item',
          pageId: 'page-1',
          categoryId: 'cat-1',
          type: 'text',
          text: 'Bound to one slot',
          assignedSlotId: 'slot-explicit',
          assignedScheduledAt: scheduledAt,
          scheduleLog: [
            {
              action: 'assigned',
              slotId: 'slot-explicit',
              scheduledAt,
              recordedAt: '2026-09-01T10:00:00.000Z'
            }
          ],
          status: 'queued',
          createdAt: '2026-09-01T09:00:00.000Z',
          order: 1
        }
      ],
      scheduleSlots: [
        {
          id: 'slot-explicit',
          pageId: 'page-1',
          categoryId: 'cat-1',
          scheduledAt,
          publishAt: scheduledAt,
          status: 'scheduled'
        }
      ]
    });

    const state = await service.loadState();
    const item = state.queueItems.find((entry) => entry.id === 'explicit-item');
    const slot = state.scheduleSlots.find((entry) => entry.id === 'slot-explicit');

    assert.equal(item?.assignedSlotId, 'slot-explicit');
    assert.equal(item?.assignedScheduledAt, scheduledAt);
    assert.deepEqual(item?.scheduleLog, [
      {
        action: 'assigned',
        slotId: 'slot-explicit',
        scheduledAt,
        recordedAt: '2026-09-01T10:00:00.000Z'
      }
    ]);
    assert.equal(slot?.assignedQueueItemId, 'explicit-item');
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

test('live video publish falls back to a regular Facebook video when Reel publishing fails', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalStartReelUpload = oauthClient.startReelUpload;
    const originalPublishRegularVideo = oauthClient.publishRegularVideo;
    service.pageTokens.set('page-1', 'page-token');
    try {
      oauthClient.startReelUpload = async () => {
        throw new Error('Reels are unavailable for this Page');
      };
      let fallbackPayload = null;
      oauthClient.publishRegularVideo = async (payload) => {
        fallbackPayload = payload;
        return { id: 'regular-video-1', post_id: 'page-1_regular-video-1' };
      };

      const result = await service._publishQueueItemLive({
        id: 'video-item',
        pageId: 'page-1',
        categoryId: 'cat-1',
        type: 'video',
        text: 'Fallback video',
        mediaPaths: ['C:\\Archive\\video.mp4'],
        finalMediaPaths: ['C:\\Archive\\video.mp4']
      });

      assert.equal(result.post_id, 'page-1_regular-video-1');
      assert.equal(fallbackPayload.filePath, 'C:\\Archive\\video.mp4');
      assert.equal(fallbackPayload.description, 'Fallback video');
      assert.equal(fallbackPayload.scheduledPublishTime, null);
    } finally {
      oauthClient.startReelUpload = originalStartReelUpload;
      oauthClient.publishRegularVideo = originalPublishRegularVideo;
    }
  });
});

test('manual publish keeps the item published in memory when confirmation cannot be persisted', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const stateStore = require(stateStoreModulePath);
    const originalPublishPhoto = oauthClient.publishPhoto;
    const originalSaveRendererState = stateStore.saveRendererState;
    service.pageTokens.set('page-1', 'page-token');
    service._refreshPageTokens = async () => [];
    try {
      oauthClient.publishPhoto = async () => ({
        id: 'photo-object-1',
        post_id: 'page-1_photo-object-1'
      });
      await service.saveState({
        settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
        categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
        queueItems: [{
          id: 'manual-persist-failure',
          pageId: 'page-1',
          categoryId: 'cat-1',
          type: 'image',
          text: 'This reached Facebook',
          mediaPaths: ['C:\\Archive\\published.png'],
          finalMediaPaths: ['C:\\Archive\\published.png'],
          status: 'queued',
          createdAt: new Date().toISOString(),
          order: 1
        }],
        scheduleSlots: []
      });
      stateStore.saveRendererState = async (state) => {
        if (state.queueItems.some((item) => item.status === 'published')) {
          throw new Error('disk full');
        }
        return originalSaveRendererState(state);
      };

      await assert.rejects(
        service.publishQueueItemNow('manual-persist-failure'),
        /published.*could not save|could not save.*published/i
      );

      const item = service.rendererState.queueItems.find((entry) => entry.id === 'manual-persist-failure');
      assert.equal(item.status, 'published');
      assert.equal(item.publishedPostId, 'page-1_photo-object-1');
      assert.doesNotMatch(item.errorMessage, /disk full/i);
    } finally {
      oauthClient.publishPhoto = originalPublishPhoto;
      stateStore.saveRendererState = originalSaveRendererState;
    }
  });
});

test('direct publish keeps its published record when confirmation cannot be persisted', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const stateStore = require(stateStoreModulePath);
    const originalPublishPhoto = oauthClient.publishPhoto;
    const originalSaveRendererState = stateStore.saveRendererState;
    service.pageTokens.set('page-1', 'page-token');
    service._refreshPageTokens = async () => [];
    try {
      oauthClient.publishPhoto = async () => ({
        id: 'direct-object-1',
        post_id: 'page-1_direct-object-1'
      });
      stateStore.saveRendererState = async (state) => {
        if (state.queueItems.some((item) => item.status === 'published')) {
          throw new Error('disk full');
        }
        return originalSaveRendererState(state);
      };

      await assert.rejects(
        service.publishDirectPost({
          pageId: 'page-1',
          type: 'image',
          text: 'Direct post reached Facebook',
          mediaPaths: ['C:\\Archive\\direct.png'],
          finalMediaPaths: ['C:\\Archive\\direct.png']
        }),
        /published.*could not save|could not save.*published/i
      );

      const item = service.rendererState.queueItems.find((entry) => entry.origin === 'direct');
      assert.equal(item.status, 'published');
      assert.equal(item.publishedPostId, 'page-1_direct-object-1');
    } finally {
      oauthClient.publishPhoto = originalPublishPhoto;
      stateStore.saveRendererState = originalSaveRendererState;
    }
  });
});

test('manual publish strips legacy Story fields', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalPublishPhoto = oauthClient.publishPhoto;
    service.pageTokens.set('page-1', 'page-token');
    service._refreshPageTokens = async () => [];
    try {
      oauthClient.publishPhoto = async ({ filePath, caption }) => ({
        id: 'feed-post-1',
        post_id: 'page-1_feed-post-1',
        filePath,
        caption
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
      assert.equal(Object.hasOwn(item, 'publishToStory'), false);
      assert.equal(Object.hasOwn(item, 'storyStatus'), false);
      assert.equal(Object.hasOwn(item, 'storyPostId'), false);
      assert.equal(Object.hasOwn(item, 'storyRetryCount'), false);
    } finally {
      oauthClient.publishPhoto = originalPublishPhoto;
    }
  });
});

test('manual publish marks the matching overdue slot published', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalPublishPhoto = oauthClient.publishPhoto;
    const now = Date.now();
    service.pageTokens.set('page-1', 'page-token');
    service._refreshPageTokens = async () => [];
    try {
      oauthClient.publishPhoto = async ({ filePath, caption }) => ({
        id: 'feed-post-2',
        post_id: 'page-1_feed-post-2',
        filePath,
        caption
      });

      await service.saveState({
        settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
        categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
        queueItems: [
          {
            id: 'scheduled-item',
            pageId: 'page-1',
            categoryId: 'cat-1',
            type: 'image',
            text: 'Due right now',
            mediaPaths: ['C:\\Archive\\due.png'],
            finalMediaPaths: ['C:\\Archive\\due.png'],
            status: 'queued',
            createdAt: new Date(now - 120_000).toISOString(),
            order: 1
          }
        ],
        scheduleSlots: [
          {
            id: 'slot-due-manual',
            pageId: 'page-1',
            categoryId: 'cat-1',
            scheduledAt: new Date(now - 60_000).toISOString(),
            publishAt: new Date(now - 60_000).toISOString(),
            status: 'scheduled'
          }
        ]
      });

      const result = await service.publishQueueItemNow('scheduled-item');
      const state = await service.loadState();
      const item = state.queueItems.find((entry) => entry.id === 'scheduled-item');
      const slot = state.scheduleSlots.find((entry) => entry.id === 'slot-due-manual');

      assert.equal(result.ok, true);
      assert.equal(item?.status, 'published');
      assert.equal(slot?.status, 'published');
      assert.equal(slot?.assignedQueueItemId, 'scheduled-item');
      assert.equal(slot?.publishedPostId, 'page-1_feed-post-2');
    } finally {
      oauthClient.publishPhoto = originalPublishPhoto;
    }
  });
});

test('loadState removes legacy Story fields', async () => {
  await withService(async (service) => {
    const stateStore = require(stateStoreModulePath);
    await stateStore.saveRendererState({
      settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
      categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
      queueItems: [
        {
          id: 'legacy-story-item',
          pageId: 'page-1',
          categoryId: 'cat-1',
          type: 'image',
          text: 'Legacy story state',
          mediaPaths: ['C:\\Archive\\story.png'],
          finalMediaPaths: ['C:\\Archive\\story.png'],
          publishToStory: true,
          status: 'published',
          publishedAt: new Date().toISOString(),
          publishedPostId: 'page-1_feed-post-1',
          storyStatus: 'failed',
          storyRetryCount: 6,
          nextStoryRetryAt: new Date().toISOString(),
          lastStoryAttemptAt: new Date().toISOString(),
          storyLastError: 'Permanent failure',
          createdAt: new Date().toISOString(),
          order: 1
        }
      ],
      scheduleSlots: []
    });

    const state = await service.loadState();
    const item = state.queueItems.find((entry) => entry.id === 'legacy-story-item');

    assert.equal(Object.hasOwn(item, 'publishToStory'), false);
    assert.equal(Object.hasOwn(item, 'storyStatus'), false);
    assert.equal(Object.hasOwn(item, 'storyRetryCount'), false);
    assert.equal(Object.hasOwn(item, 'nextStoryRetryAt'), false);
    assert.equal(Object.hasOwn(item, 'lastStoryAttemptAt'), false);
    assert.equal(Object.hasOwn(item, 'storyLastError'), false);
    assert.equal(Object.hasOwn(item, 'storyPostId'), false);
    assert.equal(Object.hasOwn(item, 'storyPublishedAt'), false);
    const persisted = JSON.parse(await fs.readFile(path.join(process.env.OMELETTE_CONFIG_DIR, 'omelette-state.json'), 'utf8'));
    assert.equal(Object.hasOwn(persisted.renderer.queueItems[0], 'publishToStory'), false);
    assert.equal(Object.hasOwn(persisted.renderer.queueItems[0], 'storyStatus'), false);
  });
});

test('saveState preserves newer published queue and slot state over a stale renderer snapshot', async () => {
  await withService(async (service) => {
    const now = Date.now();
    const stalePublishAt = new Date(now - 30 * 60_000).toISOString();
    const publishedAt = new Date(now - 5 * 60_000).toISOString();
    const lastAttemptAt = new Date(now - 4 * 60_000).toISOString();

    await service.saveState({
      settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
      categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
      queueItems: [
        {
          id: 'item-1',
          pageId: 'page-1',
          categoryId: 'cat-1',
          type: 'image',
          text: 'Already published',
          mediaPaths: ['C:\\Archive\\story.png'],
          finalMediaPaths: ['C:\\Archive\\story.png'],
          status: 'published',
          publishedAt,
          publishedPostId: 'page-1_feed-post-1',
          lastAttemptAt,
          createdAt: new Date(now - 60 * 60_000).toISOString(),
          order: 1
        }
      ],
      scheduleSlots: [
        {
          id: 'slot-1',
          pageId: 'page-1',
          categoryId: 'cat-1',
          scheduledAt: stalePublishAt,
          publishAt: stalePublishAt,
          status: 'published',
          assignedQueueItemId: 'item-1',
          publishedPostId: 'page-1_feed-post-1',
          lastAttemptAt
        }
      ]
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
          text: 'Already published',
          mediaPaths: ['C:\\Archive\\story.png'],
          finalMediaPaths: ['C:\\Archive\\story.png'],
          status: 'queued',
          publishedAt: '',
          publishedPostId: '',
          lastAttemptAt: '',
          createdAt: new Date(now - 60 * 60_000).toISOString(),
          order: 1
        }
      ],
      scheduleSlots: [
        {
          id: 'slot-1',
          pageId: 'page-1',
          categoryId: 'cat-1',
          scheduledAt: stalePublishAt,
          publishAt: stalePublishAt,
          status: 'scheduled',
          assignedQueueItemId: '',
          publishedPostId: '',
          lastAttemptAt: ''
        }
      ]
    });

    const state = await service.loadState();
    const item = state.queueItems.find((entry) => entry.id === 'item-1');
    const slot = state.scheduleSlots.find((entry) => entry.id === 'slot-1');

    assert.equal(item?.status, 'published');
    assert.equal(item?.publishedPostId, 'page-1_feed-post-1');
    assert.equal(slot?.status, 'published');
    assert.equal(slot?.assignedQueueItemId, 'item-1');
    assert.equal(slot?.publishedPostId, 'page-1_feed-post-1');
  });
});

test('publisher adds a pending first comment to the resolved live post', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalCreateComment = oauthClient.createComment;
    const originalFetchComments = oauthClient.fetchComments;
    const originalLookupComment = oauthClient.lookupComment;
    service.pageTokens.set('page-1', 'page-token');
    service._refreshPageTokens = async () => [];
    let submitted = null;
    try {
      oauthClient.createComment = async (payload) => {
        submitted = payload;
        return { id: 'comment-1' };
      };
      oauthClient.fetchComments = async () => ({ data: [] });
      oauthClient.lookupComment = async ({ commentId }) => ({
        id: commentId,
        message: 'Promo comment',
        from: { id: 'page-1' },
        created_time: new Date().toISOString()
      });
      await service.saveState({
        settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
        categories: [],
        queueItems: [{
          id: 'published-item',
          pageId: 'page-1',
          type: 'text',
          text: 'Published post',
          firstComment: 'Promo comment',
          status: 'published',
          publishedPostId: 'page-1_post-1',
          firstCommentStatus: 'retrying',
          createdAt: new Date().toISOString(),
          order: 1
        }],
        scheduleSlots: []
      });

      const processed = await service._processPendingFirstComments();
      const item = service.rendererState.queueItems[0];

      assert.equal(processed, 1);
      assert.deepEqual(submitted, {
        objectId: 'page-1_post-1',
        accessToken: 'page-token',
        message: 'Promo comment',
        beforeDispatch: require(stateStoreModulePath).assertStorageHealthy
      });
      assert.equal(item.publishedCommentId, 'comment-1');
      assert.equal(item.firstCommentStatus, 'published');
      assert.deepEqual(item.firstCommentLastTargets, ['page-1_post-1']);
    } finally {
      oauthClient.createComment = originalCreateComment;
      oauthClient.fetchComments = originalFetchComments;
      oauthClient.lookupComment = originalLookupComment;
    }
  });
});

test('publisher retains first-comment retry state after an ambiguous request failure', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalCreateComment = oauthClient.createComment;
    const originalFetchComments = oauthClient.fetchComments;
    service.pageTokens.set('page-1', 'page-token');
    service._refreshPageTokens = async () => [];
    try {
      oauthClient.createComment = async () => {
        const error = new Error('Facebook request timed out after 30 seconds.');
        error.code = 'OMELETTE_HTTP_TIMEOUT';
        throw error;
      };
      oauthClient.fetchComments = async () => ({ data: [] });
      await service.saveState({
        settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
        categories: [],
        queueItems: [{
          id: 'ambiguous-comment',
          pageId: 'page-1',
          type: 'text',
          text: 'Published post',
          firstComment: 'Promo comment',
          status: 'published',
          publishedPostId: 'page-1_post-1',
          firstCommentStatus: 'retrying',
          createdAt: new Date().toISOString(),
          order: 1
        }],
        scheduleSlots: []
      });

      const processed = await service._processPendingFirstComments();
      const item = service.rendererState.queueItems[0];

      assert.equal(processed, 1);
      assert.equal(item.firstCommentStatus, 'retrying');
      assert.equal(item.firstCommentRetryCount, 1);
      assert.match(item.firstCommentLastError, /timed out/i);
      assert.ok(Date.parse(item.nextFirstCommentRetryAt) > Date.now());
    } finally {
      oauthClient.createComment = originalCreateComment;
      oauthClient.fetchComments = originalFetchComments;
    }
  });
});

test('publisher reconciles an existing Page-authored first comment before posting again', async () => {
  await withService(async (service) => {
    const oauthClient = require(oauthClientModulePath);
    const originalCreateComment = oauthClient.createComment;
    const originalFetchComments = oauthClient.fetchComments;
    service.pageTokens.set('page-1', 'page-token');
    service._refreshPageTokens = async () => [];
    let createCalls = 0;
    try {
      oauthClient.createComment = async () => {
        createCalls += 1;
        return { id: 'duplicate-comment' };
      };
      oauthClient.fetchComments = async () => ({
        data: [{
          id: 'existing-comment',
          message: 'Promo comment',
          from: { id: 'page-1' },
          created_time: new Date().toISOString()
        }]
      });
      await service.saveState({
        settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
        categories: [],
        queueItems: [{
          id: 'reconcile-comment',
          pageId: 'page-1',
          type: 'text',
          text: 'Published post',
          firstComment: 'Promo comment',
          status: 'published',
          publishedAt: new Date(Date.now() - 60_000).toISOString(),
          publishedPostId: 'page-1_post-1',
          firstCommentStatus: 'retrying',
          createdAt: new Date().toISOString(),
          order: 1
        }],
        scheduleSlots: []
      });

      const processed = await service._processPendingFirstComments();
      const item = service.rendererState.queueItems[0];

      assert.equal(processed, 1);
      assert.equal(createCalls, 0);
      assert.equal(item.publishedCommentId, 'existing-comment');
      assert.equal(item.firstCommentStatus, 'published');
    } finally {
      oauthClient.createComment = originalCreateComment;
      oauthClient.fetchComments = originalFetchComments;
    }
  });
});

test('publisher registers and reconciles a hosted first-comment job idempotently', async () => {
  const calls = [];
  const hostedClient = {
    configured: true,
    upsertJob: async (job) => {
      calls.push(['put', job]);
      return { job: { status: 'waiting-for-publication', updatedAt: '2026-08-28T05:00:00.000Z' } };
    },
    getJob: async (jobId) => {
      calls.push(['get', jobId]);
      return {
        job: {
          status: 'completed',
          publishedCommentId: 'comment-hosted-1',
          updatedAt: '2026-08-28T05:02:00.000Z'
        }
      };
    }
  };
  await withService(async (service) => {
    await service.saveState({
      settings: { pages: [{ id: 'page-1', name: 'Page 1' }] },
      categories: [],
      queueItems: [{
        id: 'hosted-item',
        pageId: 'page-1',
        type: 'text',
        text: 'Scheduled post',
        firstComment: 'Promo comment',
        status: 'scheduled',
        facebookScheduledAt: '2026-08-28T04:00:00.000Z',
        facebookScheduledPublishTime: '1787893320',
        facebookScheduledObjectId: 'post-object-1',
        facebookScheduledPostId: 'page-1_post-1',
        firstCommentStatus: 'waiting-for-post',
        createdAt: '2026-08-28T03:00:00.000Z',
        order: 1
      }],
      scheduleSlots: []
    });

    assert.equal(await service._processHostedCommentJobs(), 1);
    let item = service.rendererState.queueItems[0];
    assert.equal(calls[0][0], 'put');
    assert.equal(calls[0][1].commentJobId, 'comment-hosted-item');
    assert.equal(calls[0][1].scheduledPostId, 'page-1_post-1');
    assert.equal(item.hostedCommentStatus, 'waiting-for-publication');
    assert.ok(item.hostedCommentRegisteredAt);
    assert.equal(service._shouldRetryFirstComment({ ...item, status: 'published' }), false);

    assert.equal(await service._processHostedCommentJobs(), 1);
    item = service.rendererState.queueItems[0];
    assert.deepEqual(calls[1], ['get', 'comment-hosted-item']);
    assert.equal(item.hostedCommentStatus, 'completed');
    assert.equal(item.publishedCommentId, 'comment-hosted-1');
    assert.equal(item.firstCommentStatus, 'published');
  }, {
    hostedCommentClient: hostedClient
  });
});

test('hosted post outbox persists metadata and arms an explicit cloud job', async () => {
  const calls = [];
  const hostedPostClient = {
    configured: true,
    async putRevision(jobId, revision, payload) {
      calls.push(['revision', jobId, revision, payload]);
      return { job: { status: 'receiving', scheduleRevision: revision } };
    },
    async arm(jobId, revision) {
      calls.push(['arm', jobId, revision]);
      return {
        job: {
          status: 'armed', scheduleRevision: revision, safeToClose: true,
          workflowInstanceId: 'workflow-1', updatedAt: '2026-09-01T00:00:00.000Z'
        }
      };
    }
  };
  await withService(async (service) => {
    const scheduledAt = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
    await service.saveState({
      settings: {},
      categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily', schedule: { time: '13:00', weekdays: [0, 1, 2, 3, 4, 5, 6] } }],
      queueItems: [{
        id: 'item-1', postJobId: 'post-item-1', scheduleRevision: 1,
        hostedPostStatus: 'pending-upload', pageId: 'page-1', categoryId: 'cat-1',
        assignedSlotId: 'slot-1', assignedScheduledAt: scheduledAt,
        type: 'text', text: 'Cloud caption', firstComment: 'First comment', status: 'queued'
      }],
      scheduleSlots: [{
        id: 'slot-1', pageId: 'page-1', categoryId: 'cat-1',
        scheduledAt, publishAt: scheduledAt, status: 'scheduled', assignedQueueItemId: 'item-1'
      }]
    });

    const processed = await service._syncHostedPostJobs();
    const state = await service.loadState();
    const item = state.queueItems.find((entry) => entry.id === 'item-1');

    assert.equal(processed, 1);
    assert.deepEqual(calls.map(([name]) => name), ['revision', 'arm']);
    assert.equal(calls[0][3].slotId, 'slot-1');
    assert.equal(calls[0][3].scheduleLaneId, 'page-1:cat-1:13:00');
    assert.equal(item.hostedPostStatus, 'armed');
    assert.equal(item.hostedPostSafeToClose, true);
  }, { hostedPostClient });
});

test('local publisher stands down for a cloud-owned post revision', async () => {
  const hostedPostClient = {
    configured: true,
    async getRevision() {
      return { job: { status: 'armed', safeToClose: true, workflowInstanceId: 'workflow-1', updatedAt: new Date().toISOString() } };
    }
  };
  await withService(async (service) => {
    const scheduledAt = new Date(Date.now() - 60_000).toISOString();
    await service.saveState({
      settings: {},
      categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
      queueItems: [{
        id: 'item-1', postJobId: 'post-item-1', scheduleRevision: 1,
        hostedPostStatus: 'armed', hostedPostSafeToClose: true,
        pageId: 'page-1', categoryId: 'cat-1', assignedSlotId: 'slot-1', assignedScheduledAt: scheduledAt,
        type: 'text', text: 'Cloud caption', status: 'queued'
      }],
      scheduleSlots: [{
        id: 'slot-1', pageId: 'page-1', categoryId: 'cat-1',
        scheduledAt, publishAt: scheduledAt, status: 'scheduled', assignedQueueItemId: 'item-1'
      }]
    });

    const result = await service.runPublisherNow();
    const state = await service.loadState();

    assert.equal(result.failed, 0);
    assert.equal(state.queueItems[0].status, 'queued');
    assert.equal(state.scheduleSlots[0].status, 'scheduled');
  }, { hostedPostClient });
});

test('hosted publishing opt-in creates outboxes only for new queue items', async () => {
  await withService(async (service) => {
    service.onboarding.getConfig = async () => ({ hostedPublishingEnabled: false });
    await service.saveState({
      settings: {}, categories: [], scheduleSlots: [],
      queueItems: [{ id: 'legacy-item', pageId: 'page-1', categoryId: 'cat-1', type: 'text', text: 'Legacy', status: 'queued' }]
    });
    service.onboarding.getConfig = async () => ({ hostedPublishingEnabled: true });
    const state = await service.saveState({
      settings: {}, categories: [], scheduleSlots: [],
      queueItems: [
        { id: 'legacy-item', pageId: 'page-1', categoryId: 'cat-1', type: 'text', text: 'Legacy', status: 'queued' },
        { id: 'new-item', pageId: 'page-1', categoryId: 'cat-1', assignedSlotId: 'slot-1', type: 'text', text: 'New', status: 'queued' },
        { id: 'new-unassigned', pageId: 'page-1', categoryId: 'cat-1', type: 'text', text: 'Later', status: 'queued' }
      ]
    });

    const legacy = state.queueItems.find((item) => item.id === 'legacy-item');
    const added = state.queueItems.find((item) => item.id === 'new-item');
    const unassigned = state.queueItems.find((item) => item.id === 'new-unassigned');
    assert.equal(legacy.postJobId, '');
    assert.match(added.postJobId, /^post-/);
    assert.equal(added.scheduleRevision, 1);
    assert.equal(added.hostedPostStatus, 'pending-upload');
    assert.match(unassigned.postJobId, /^post-/);
    assert.equal(unassigned.hostedPostStatus, 'local-draft');
  });
});

test('hosted post outbox resumes an interrupted media upload without a new job ID', async () => {
  const mediaRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'omelette-hosted-media-'));
  const mediaPath = path.join(mediaRoot, 'image.png');
  await fs.writeFile(mediaPath, Buffer.from([1, 2, 3, 4]));
  let failUpload = true;
  const calls = [];
  const hostedPostClient = {
    configured: true,
    async putRevision(jobId) {
      calls.push(['revision', jobId]);
      return { job: { status: 'receiving' } };
    },
    async putMedia(jobId, revision, mediaIndex, media) {
      calls.push(['media', jobId, revision, mediaIndex, media.sha256]);
      if (failUpload) throw Object.assign(new Error('temporary upload failure'), { statusCode: 503, retryable: true });
      return { ok: true };
    },
    async arm(jobId) {
      calls.push(['arm', jobId]);
      return { job: { status: 'armed', safeToClose: true, workflowInstanceId: 'workflow-1' } };
    }
  };
  try {
    await withService(async (service) => {
      const scheduledAt = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
      await service.saveState({
        settings: {}, categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
        queueItems: [{
          id: 'item-1', postJobId: 'post-stable', scheduleRevision: 1, hostedPostStatus: 'pending-upload',
          pageId: 'page-1', categoryId: 'cat-1', assignedSlotId: 'slot-1', assignedScheduledAt: scheduledAt,
          type: 'image', text: 'Image caption', mediaPaths: [mediaPath], finalMediaPaths: [mediaPath], status: 'queued'
        }],
        scheduleSlots: [{
          id: 'slot-1', pageId: 'page-1', categoryId: 'cat-1', scheduledAt, publishAt: scheduledAt,
          status: 'scheduled', assignedQueueItemId: 'item-1'
        }]
      });

      await service._syncHostedPostJobs();
      failUpload = false;
      await service._syncHostedPostJobs();
      const state = await service.loadState();

      assert.deepEqual(calls.filter(([name]) => name === 'revision').map((call) => call[1]), ['post-stable', 'post-stable']);
      assert.equal(calls.filter(([name]) => name === 'media').length, 2);
      assert.equal(calls.filter(([name]) => name === 'arm').length, 1);
      assert.deepEqual(state.queueItems[0].hostedPostUploadedMedia, [0]);
      assert.equal(state.queueItems[0].hostedPostStatus, 'armed');
    }, { hostedPostClient });
  } finally {
    await fs.rm(mediaRoot, { recursive: true, force: true });
  }
});

test('scheduler assignment activates a cloud local draft before any local publish', async () => {
  await withService(async (service) => {
    service.onboarding.getConfig = async () => ({ hostedPublishingEnabled: true });
    const scheduledAt = new Date(Date.now() - 60_000).toISOString();
    await service.saveState({
      settings: {},
      categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
      queueItems: [{ id: 'item-1', pageId: 'page-1', categoryId: 'cat-1', type: 'text', text: 'Cloud draft', status: 'queued' }],
      scheduleSlots: [{ id: 'slot-1', pageId: 'page-1', categoryId: 'cat-1', scheduledAt, publishAt: scheduledAt, status: 'scheduled' }]
    });

    const result = await service.runPublisherNow();
    const state = await service.loadState();

    assert.equal(result.failed, 0);
    assert.equal(state.queueItems[0].assignedSlotId, 'slot-1');
    assert.equal(state.queueItems[0].hostedPostStatus, 'pending-upload');
    assert.equal(state.scheduleSlots[0].assignedQueueItemId, 'item-1');
  });
});

test('cloud cancellation returns an armed queue item to local editable control', async () => {
  const calls = [];
  const hostedPostClient = {
    configured: true,
    async cancel(jobId, revision) {
      calls.push([jobId, revision]);
      return { job: { status: 'cancelled', safeToClose: false, updatedAt: '2026-09-01T01:00:00.000Z' } };
    }
  };
  await withService(async (service) => {
    const scheduledAt = new Date(Date.now() + 60 * 60_000).toISOString();
    await service.saveState({
      settings: {}, categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
      queueItems: [{
        id: 'item-1', postJobId: 'post-item-1', scheduleRevision: 2,
        hostedPostStatus: 'armed', hostedPostSafeToClose: true, hostedPostWorkflowInstanceId: 'workflow-2',
        pageId: 'page-1', categoryId: 'cat-1', assignedSlotId: 'slot-1', assignedScheduledAt: scheduledAt,
        type: 'text', text: 'Cloud caption', status: 'queued'
      }],
      scheduleSlots: [{
        id: 'slot-1', pageId: 'page-1', categoryId: 'cat-1', scheduledAt, publishAt: scheduledAt,
        status: 'scheduled', assignedQueueItemId: 'item-1'
      }]
    });

    const result = await service.cancelHostedPost('item-1');
    const state = await service.loadState();

    assert.deepEqual(calls, [['post-item-1', 2]]);
    assert.equal(result.status, 'cancelled');
    assert.equal(state.queueItems[0].hostedPostStatus, 'cancelled');
    assert.equal(state.queueItems[0].hostedPostSafeToClose, false);
    assert.equal(state.queueItems[0].status, 'queued');
  }, { hostedPostClient });
});

test('cloud publishing enablement requires a completed hosted connection', async () => {
  await withService(async (service) => {
    service.onboarding.getConfig = async () => ({});
    await assert.rejects(service.setHostedPublishingEnabled(true), /Finish hosted Meta onboarding/);

    service.onboarding.getConfig = async () => ({ connectionId: 'connection-1', connectionSecret: 'protected-secret' });
    service.onboarding.persistConfig = async (partial) => ({
      connectionId: 'connection-1', connectionSecret: 'protected-secret', ...partial
    });
    const result = await service.setHostedPublishingEnabled(true);

    assert.equal(result.hostedPublishingEnabled, true);
    assert.equal(result.hostedPublishingReady, true);
    assert.equal(Object.hasOwn(result, 'connectionSecret'), false);
  });
});

test('editing a cancelled cloud post creates a replacement revision', async () => {
  await withService(async (service) => {
    service.onboarding.getConfig = async () => ({ hostedPublishingEnabled: true });
    const scheduledAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const slot = {
      id: 'slot-1', pageId: 'page-1', categoryId: 'cat-1', scheduledAt, publishAt: scheduledAt,
      status: 'scheduled', assignedQueueItemId: 'item-1'
    };
    const original = {
      id: 'item-1', postJobId: 'post-item-1', scheduleRevision: 2, hostedPostStatus: 'cancelled',
      pageId: 'page-1', categoryId: 'cat-1', assignedSlotId: 'slot-1', assignedScheduledAt: scheduledAt,
      type: 'text', text: 'Old caption', status: 'queued'
    };
    await service.saveState({ settings: {}, categories: [], queueItems: [original], scheduleSlots: [slot] });

    const state = await service.saveState({
      settings: {}, categories: [], scheduleSlots: [slot],
      queueItems: [{ ...original, text: 'Replacement caption' }]
    });

    assert.equal(state.queueItems[0].postJobId, 'post-item-1');
    assert.equal(state.queueItems[0].scheduleRevision, 3);
    assert.equal(state.queueItems[0].hostedPostStatus, 'pending-upload');
    assert.equal(state.queueItems[0].hostedPostWorkflowInstanceId, '');
  });
});

test('disabling new handoffs still reconciles already armed cloud jobs', async () => {
  const calls = [];
  const hostedClient = {
    configured: true,
    async getRevision(jobId) {
      calls.push(jobId);
      return { job: { status: 'waiting', safeToClose: true, workflowInstanceId: 'workflow-1' } };
    }
  };
  await withService(async (service) => {
    service.onboarding.getConfig = async () => ({
      hostedPublishingEnabled: false,
      connectionId: 'connection-1', connectionSecret: 'protected-secret',
      redirectUri: 'https://worker.example/omelette/auth/callback'
    });
    const scheduledAt = new Date(Date.now() + 60 * 60_000).toISOString();
    await service.saveState({
      settings: {}, categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
      queueItems: [{
        id: 'item-1', postJobId: 'post-item-1', scheduleRevision: 1,
        hostedPostStatus: 'armed', hostedPostSafeToClose: true, hostedPostWorkflowInstanceId: 'workflow-1',
        pageId: 'page-1', categoryId: 'cat-1', assignedSlotId: 'slot-1', assignedScheduledAt: scheduledAt,
        type: 'text', text: 'Cloud caption', status: 'queued'
      }],
      scheduleSlots: [{ id: 'slot-1', pageId: 'page-1', categoryId: 'cat-1', scheduledAt, publishAt: scheduledAt, status: 'scheduled', assignedQueueItemId: 'item-1' }]
    });

    await service._syncHostedPostJobs();
    assert.deepEqual(calls, ['post-item-1']);
  }, { hostedPostClientFactory: () => hostedClient });
});

for (const refreshMode of ['publisher', 'startup']) {
  test(`automatic cloud completion survives calendar reload after ${refreshMode} refresh`, async () => {
    const hostedPostClient = {
      configured: true,
      async getRevision() {
        return { job: { status: 'completed', safeToClose: true,
          workflowInstanceId: 'workflow-1', updatedAt: '2026-09-07T01:00:00.000Z',
          metaPostId: 'page-1_post-1', metaCommentId: 'comment-1' } };
      }
    };
    await withService(async (service) => {
      const scheduledAt = new Date(Date.now() - 60_000).toISOString();
      await service.saveState({
        settings: {}, categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
        queueItems: [{ id: 'item-1', postJobId: 'post-item-1', scheduleRevision: 1,
          hostedPostStatus: 'waiting', hostedPostSafeToClose: true,
          hostedPostWorkflowInstanceId: 'workflow-1', pageId: 'page-1', categoryId: 'cat-1',
          assignedSlotId: 'slot-1', assignedScheduledAt: scheduledAt,
          type: 'text', text: 'Cloud caption', status: 'queued' }],
        scheduleSlots: [{ id: 'slot-1', pageId: 'page-1', categoryId: 'cat-1', scheduledAt,
          publishAt: scheduledAt, status: 'scheduled', assignedQueueItemId: 'item-1' }]
      });
      if (refreshMode === 'startup') await service.reload();
      else await service.runPublisherNow();
      const reloaded = await service.loadState();
      assert.equal(reloaded.queueItems[0].hostedPostStatus, 'completed');
      assert.equal(reloaded.queueItems[0].status, 'published');
      assert.equal(reloaded.scheduleSlots[0].status, 'published');
      assert.equal(reloaded.scheduleSlots[0].publishedPostId, 'page-1_post-1');
      assert.equal(reloaded.scheduleSlots[0].publishedCommentId, 'comment-1');
    }, { hostedPostClient });
  });
}

test('cloud recovery refreshes only the selected hosted revision', async () => {
  const calls = [];
  const hostedPostClient = {
    configured: true,
    async getRevision(jobId, revision) {
      calls.push([jobId, revision]);
      return { job: { status: 'waiting', safeToClose: true, workflowInstanceId: 'workflow-1', updatedAt: '2026-09-01T02:00:00.000Z' } };
    }
  };
  await withService(async (service) => {
    const scheduledAt = new Date(Date.now() + 60 * 60_000).toISOString();
    await service.saveState({
      settings: {}, categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
      queueItems: [{
        id: 'item-1', postJobId: 'post-item-1', scheduleRevision: 3,
        hostedPostStatus: 'reconnect-required', hostedPostWorkflowInstanceId: 'workflow-1',
        pageId: 'page-1', categoryId: 'cat-1', assignedSlotId: 'slot-1', assignedScheduledAt: scheduledAt,
        type: 'text', text: 'Cloud caption', status: 'queued'
      }],
      scheduleSlots: [{ id: 'slot-1', pageId: 'page-1', categoryId: 'cat-1', scheduledAt, publishAt: scheduledAt, status: 'scheduled', assignedQueueItemId: 'item-1' }]
    });

    const result = await service.refreshHostedPost('item-1');
    const state = await service.loadState();

    assert.deepEqual(calls, [['post-item-1', 3]]);
    assert.equal(result.status, 'waiting');
    assert.equal(state.queueItems[0].hostedPostStatus, 'waiting');
    assert.equal(state.queueItems[0].hostedPostSafeToClose, true);
  }, { hostedPostClient });
});

test('hosted post sync demotes a missing remote-owned cloud revision to needs-attention', async () => {
  const hostedPostClient = {
    configured: true,
    async getRevision() {
      const error = new Error('Post job was not found.');
      error.statusCode = 404;
      error.code = 'not-found';
      throw error;
    }
  };
  await withService(async (service) => {
    const scheduledAt = new Date(Date.now() + 60 * 60_000).toISOString();
    await service.saveState({
      settings: {}, categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
      queueItems: [{
        id: 'item-1', postJobId: 'post-item-1', scheduleRevision: 1,
        hostedPostStatus: 'waiting', hostedPostSafeToClose: true, hostedPostWorkflowInstanceId: 'workflow-1',
        pageId: 'page-1', categoryId: 'cat-1', assignedSlotId: 'slot-1', assignedScheduledAt: scheduledAt,
        type: 'text', text: 'Cloud caption', status: 'queued'
      }],
      scheduleSlots: [{ id: 'slot-1', pageId: 'page-1', categoryId: 'cat-1', scheduledAt, publishAt: scheduledAt, status: 'scheduled', assignedQueueItemId: 'item-1' }]
    });

    const processed = await service._syncHostedPostJobs();
    const state = await service.loadState();

    assert.equal(processed, 1);
    assert.equal(state.queueItems[0].hostedPostStatus, 'failed-needs-attention');
    assert.equal(state.queueItems[0].hostedPostSafeToClose, false);
    assert.match(state.queueItems[0].hostedPostLastError, /not found for this connection/i);
    assert.match(state.queueItems[0].hostedPostLastError, /Publication status is unknown/i);
  }, { hostedPostClient });
});

test('cloud recovery refresh converts a missing cloud revision into needs-attention', async () => {
  const hostedPostClient = {
    configured: true,
    async getRevision() {
      const error = new Error('Post job was not found.');
      error.statusCode = 404;
      error.code = 'not-found';
      throw error;
    }
  };
  await withService(async (service) => {
    const scheduledAt = new Date(Date.now() + 60 * 60_000).toISOString();
    await service.saveState({
      settings: {}, categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
      queueItems: [{
        id: 'item-1', postJobId: 'post-item-1', scheduleRevision: 1,
        hostedPostStatus: 'waiting', hostedPostSafeToClose: true, hostedPostWorkflowInstanceId: 'workflow-1',
        pageId: 'page-1', categoryId: 'cat-1', assignedSlotId: 'slot-1', assignedScheduledAt: scheduledAt,
        type: 'text', text: 'Cloud caption', status: 'queued'
      }],
      scheduleSlots: [{ id: 'slot-1', pageId: 'page-1', categoryId: 'cat-1', scheduledAt, publishAt: scheduledAt, status: 'scheduled', assignedQueueItemId: 'item-1' }]
    });

    const result = await service.refreshHostedPost('item-1');
    const state = await service.loadState();

    assert.equal(result.status, 'failed-needs-attention');
    assert.equal(result.safeToClose, false);
    assert.equal(state.queueItems[0].hostedPostStatus, 'failed-needs-attention');
    assert.match(state.queueItems[0].hostedPostLastError, /not found for this connection/i);
    assert.match(state.queueItems[0].hostedPostLastError, /Publication status is unknown/i);
  }, { hostedPostClient });
});

test('refresh before upload preserves handoff and the next sync arms the same revision', async () => {
  const calls = [];
  const hostedPostClient = {
    configured: true,
    async getRevision() {
      calls.push('get');
      const error = new Error('Post job was not found.');
      error.statusCode = 404;
      throw error;
    },
    async putRevision(jobId, revision) {
      calls.push(['put', jobId, revision]);
      return { job: { status: 'ready' } };
    },
    async arm(jobId, revision) {
      calls.push(['arm', jobId, revision]);
      return { job: { status: 'armed', safeToClose: true, workflowInstanceId: 'workflow-1' } };
    }
  };
  await withService(async (service) => {
    const scheduledAt = new Date(Date.now() + 60 * 60_000).toISOString();
    await service.saveState({
      settings: {}, categories: [{ id: 'cat-1', pageId: 'page-1', name: 'New category' }],
      queueItems: [{ id: 'item-1', postJobId: 'post-item-1', scheduleRevision: 1,
        hostedPostStatus: 'pending-upload', pageId: 'page-1', categoryId: 'cat-1',
        assignedSlotId: 'slot-1', assignedScheduledAt: scheduledAt,
        type: 'text', text: 'Cloud caption', status: 'queued' }],
      scheduleSlots: [{ id: 'slot-1', pageId: 'page-1', categoryId: 'cat-1', scheduledAt,
        publishAt: scheduledAt, status: 'scheduled', assignedQueueItemId: 'item-1' }]
    });
    const result = await service.refreshHostedPost('item-1');
    assert.equal(result.status, 'retrying');
    assert.equal(result.safeToClose, false);
    assert.deepEqual(calls, ['get']);
    await service.loadState();
    assert.equal(await service._syncHostedPostJobs(), 1);
    assert.deepEqual(calls, ['get', ['put', 'post-item-1', 1], ['arm', 'post-item-1', 1]]);
    assert.equal((await service.loadState()).queueItems[0].hostedPostSafeToClose, true);
  }, { hostedPostClient });
});

test('hosted post handoff retries a 404 before workflow ownership exists', async () => {
  const hostedPostClient = {
    configured: true,
    async putRevision() {
      const error = new Error('Not found.');
      error.statusCode = 404;
      error.code = 'not-found';
      throw error;
    }
  };
  await withService(async (service) => {
    const scheduledAt = new Date(Date.now() + 60 * 60_000).toISOString();
    await service.saveState({
      settings: {}, categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
      queueItems: [{
        id: 'item-1', postJobId: 'post-item-1', scheduleRevision: 1,
        hostedPostStatus: 'pending-upload',
        pageId: 'page-1', categoryId: 'cat-1', assignedSlotId: 'slot-1', assignedScheduledAt: scheduledAt,
        type: 'text', text: 'Cloud caption', status: 'queued'
      }],
      scheduleSlots: [{ id: 'slot-1', pageId: 'page-1', categoryId: 'cat-1', scheduledAt, publishAt: scheduledAt, status: 'scheduled', assignedQueueItemId: 'item-1' }]
    });

    const processed = await service._syncHostedPostJobs();
    const state = await service.loadState();

    assert.equal(processed, 1);
    assert.equal(state.queueItems[0].hostedPostStatus, 'retrying');
    assert.equal(state.queueItems[0].hostedPostSafeToClose, false);
    assert.match(state.queueItems[0].hostedPostLastError, /not found/i);
  }, { hostedPostClient });
});

test('hosted post media upload 404 stays on the pre-arm retry path', async () => {
  const calls = [];
  const hostedPostClient = {
    configured: true,
    async putRevision(jobId, revision) {
      calls.push(['putRevision', jobId, revision]);
      return { job: { status: 'receiving', scheduleRevision: revision } };
    },
    async putMedia(jobId, revision, mediaIndex) {
      calls.push(['putMedia', jobId, revision, mediaIndex]);
      const error = new Error('Post job was not found.');
      error.statusCode = 404;
      error.code = 'not-found';
      throw error;
    }
  };
  await withService(async (service) => {
    const mediaPath = path.join(os.tmpdir(), `omelette-hosted-post-${Date.now()}.jpg`);
    await fs.writeFile(mediaPath, Buffer.from([1, 2, 3]));
    const scheduledAt = new Date(Date.now() + 60 * 60_000).toISOString();
    try {
      await service.saveState({
        settings: {}, categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
        queueItems: [{
          id: 'item-1', postJobId: 'post-item-1', scheduleRevision: 1,
          hostedPostStatus: 'pending-upload',
          pageId: 'page-1', categoryId: 'cat-1', assignedSlotId: 'slot-1', assignedScheduledAt: scheduledAt,
          type: 'image', text: 'Cloud caption', mediaPaths: [mediaPath], finalMediaPaths: [mediaPath], status: 'queued'
        }],
        scheduleSlots: [{ id: 'slot-1', pageId: 'page-1', categoryId: 'cat-1', scheduledAt, publishAt: scheduledAt, status: 'scheduled', assignedQueueItemId: 'item-1' }]
      });

      const processed = await service._syncHostedPostJobs();
      const state = await service.loadState();

      assert.equal(processed, 1);
      assert.deepEqual(calls, [['putRevision', 'post-item-1', 1], ['putMedia', 'post-item-1', 1, 0]]);
      assert.equal(state.queueItems[0].hostedPostStatus, 'retrying');
      assert.equal(state.queueItems[0].hostedPostSafeToClose, false);
      assert.match(state.queueItems[0].hostedPostLastError, /post job was not found/i);
    } finally {
      await fs.rm(mediaPath, { force: true });
    }
  }, { hostedPostClient });
});

test('needs-attention cloud state never falls back to local publishing', async () => {
  await withService(async (service) => {
    const scheduledAt = new Date(Date.now() - 60_000).toISOString();
    await service.saveState({
      settings: {}, categories: [{ id: 'cat-1', pageId: 'page-1', name: 'Daily' }],
      queueItems: [{
        id: 'item-1', postJobId: 'post-item-1', scheduleRevision: 1,
        hostedPostStatus: 'failed-needs-attention', hostedPostWorkflowInstanceId: 'workflow-1',
        pageId: 'page-1', categoryId: 'cat-1', assignedSlotId: 'slot-1', assignedScheduledAt: scheduledAt,
        type: 'text', text: 'Possibly published', status: 'queued'
      }],
      scheduleSlots: [{ id: 'slot-1', pageId: 'page-1', categoryId: 'cat-1', scheduledAt, publishAt: scheduledAt, status: 'scheduled', assignedQueueItemId: 'item-1' }]
    });

    const result = await service.runPublisherNow();
    const state = await service.loadState();

    assert.equal(result.failed, 0);
    assert.equal(state.queueItems[0].status, 'queued');
    assert.equal(state.scheduleSlots[0].status, 'scheduled');
  });
});


// Reliability regressions: remote writes and delivery receipts belong to the backend.
test('live hosted receipt survives comment retry and a stale renderer snapshot', async () => {
  await withService(async (service) => {
    await service.saveState({ categories: [{ id: 'c', pageId: 'p' }], queueItems: [
      { id: 'i', pageId: 'p', categoryId: 'c', text: 'post', assignedSlotId: 's' }
    ], scheduleSlots: [{ id: 's', pageId: 'p', categoryId: 'c', assignedQueueItemId: 'i', scheduledAt: '2030-01-01T00:00:00Z' }] });
    const stale = structuredClone(service.rendererState);
    const item = service.rendererState.queueItems[0];
    service._applyHostedPostState(item, { status: 'retrying', metaPostId: 'p_live', publishedAt: '2026-10-01T01:00:00Z', updatedAt: '2026-10-01T01:02:00Z' });
    assert.equal(item.status, 'published');
    assert.equal(item.publishedAt, '2026-10-01T01:00:00Z');
    await service.saveState(stale);
    assert.equal(service.rendererState.queueItems[0].publishedPostId, 'p_live');
    assert.equal(service.rendererState.scheduleSlots[0].status, 'published');
  });
});

test('legacy deletion cannot hide remote-owned content', async () => {
  await withService(async (service) => {
    await service.saveState({ categories: [{ id: 'c' }], queueItems: [
      { id: 'i', categoryId: 'c', postJobId: 'j', scheduleRevision: 1, hostedPostStatus: 'armed' }
    ] });
    await assert.rejects(service.saveState({ queueItems: [], categories: [], __deleteCategoryIds: ['c'] }), /cancel|remote/i);
    assert.equal(service.rendererState.queueItems.length, 1);
  });
});

test('stable composer submission returns the durable result without a second write', async () => {
  await withService(async (service) => {
    let writes = 0;
    service._publishQueueItemLive = async () => { writes++; return { id: 'p_live' }; };
    const payload = { submissionId: 'draft-one', pageId: 'p', text: 'post' };
    const first = await service.publishDirectPost(payload);
    const second = await service.publishDirectPost(payload);
    assert.equal(writes, 1);
    assert.equal(first.queueItemId, second.queueItemId);
    assert.equal(service.rendererState.queueItems.length, 1);
  });
});

test('uncertain manual publication is durable and cannot be retried as a new write', async () => {
  await withService(async (service) => {
    let writes = 0;
    service._publishQueueItemLive = async () => { writes++; const error = new Error('lost response'); error.code = 'ECONNRESET'; throw error; };
    await assert.rejects(service.publishDirectPost({ submissionId: 'uncertain', pageId: 'p', text: 'post' }), /lost response/);
    const item = service.rendererState.queueItems[0];
    assert.equal(item.publishReconciliationRequired, true);
    await service.reload();
    await assert.rejects(service.publishQueueItemNow(item.id), /confirm|uncertain|reconcil/i);
    assert.equal(writes, 1);
  });
});

test('narrow deletion retains remote item when cancellation is uncertain', async () => {
  await withService(async (service) => {
    await service.saveState({ queueItems: [{ id: 'i', postJobId: 'j', scheduleRevision: 1, hostedPostStatus: 'armed' }] });
    service._getHostedPostClient = async () => ({ cancel: async () => { throw new Error('cancel timeout'); } });
    await assert.rejects(service.mutateScheduledContent({ action: 'delete-item', id: 'i' }), /timeout/);
    assert.equal(service.rendererState.queueItems.length, 1);
  });
});

test('restored queue items remain held before new publication', async () => {
  await withService(async (service) => {
    await service.saveState({ queueItems: [{ id: 'i', recoveryRequired: true, pageId: 'p', text: 'post' }] });
    let writes = 0;
    service._publishQueueItemLive = async () => { writes++; return { id: 'p_live' }; };
    await assert.rejects(service.publishQueueItemNow('i'), /restor|reconcil/i);
    assert.equal(writes, 0);
  });
});


test('published hosted receipt without publication time uses a separate observation time', async () => {
  await withService(async (service) => {
    await service.saveState({ queueItems: [{ id: 'i', text: 'post' }] });
    const item = service.rendererState.queueItems[0];
    service._applyHostedPostState(item, { status: 'commenting', metaPostId: 'p_live', updatedAt: '2026-10-01T02:00:00Z' });
    assert.equal(item.status, 'published');
    assert.equal(item.publishedAt, '');
    assert.ok(item.publicationObservedAt);
    service._applyHostedPostState(item, { status: 'retrying', updatedAt: '2026-10-01T03:00:00Z' });
    assert.equal(item.publishedPostId, 'p_live');
    assert.equal(item.status, 'published');
  });
});

test('confirmed cloud cancellation precedes removal and cancellation racing publish preserves receipt', async () => {
  await withService(async (service) => {
    await service.saveState({ queueItems: [{ id: 'i', postJobId: 'j', scheduleRevision: 1, hostedPostStatus: 'armed' }] });
    let calls = 0;
    service._getHostedPostClient = async () => ({ cancel: async () => {
      calls++;
      assert.equal(service.rendererState.queueItems.length, 1);
      return { status: 'commenting', metaPostId: 'p_live' };
    } });
    await assert.rejects(service.mutateScheduledContent({ action: 'delete-item', id: 'i' }), /cancellation/);
    assert.equal(service.rendererState.queueItems[0].publishedPostId, 'p_live');
    assert.equal(calls, 1);
  });
  await withService(async (service) => {
    await service.saveState({ queueItems: [{ id: 'i', postJobId: 'j', scheduleRevision: 1, hostedPostStatus: 'armed' }] });
    service._getHostedPostClient = async () => ({ cancel: async () => ({ status: 'cancelled' }) });
    const state = await service.mutateScheduledContent({ action: 'delete-item', id: 'i' });
    assert.equal(state.queueItems.length, 0);
    assert.equal((await service.loadState()).queueItems.length, 0);
  });
});

test('remote content and schedule cannot be edited through a stale whole-screen save', async () => {
  await withService(async (service) => {
    await service.saveState({ categories: [{ id: 'c', name: 'Old' }], queueItems: [{ id: 'i', categoryId: 'c', text: 'original', firstComment: 'original comment', assignedSlotId: 's', postJobId: 'j', scheduleRevision: 1, hostedPostStatus: 'armed' }], scheduleSlots: [{ id: 's', categoryId: 'c', assignedQueueItemId: 'i', scheduledAt: '2030-01-01T00:00:00Z' }] });
    const stale = structuredClone(service.rendererState);
    stale.queueItems[0].text = 'changed'; stale.queueItems[0].firstComment = 'changed'; stale.queueItems[0].postJobId = '';
    stale.scheduleSlots[0].scheduledAt = '2031-01-01T00:00:00Z'; stale.scheduleSlots[0].assignedQueueItemId = '';
    stale.categories[0].name = 'Changed';
    await service.saveState(stale);
    assert.equal(service.rendererState.queueItems[0].text, 'original');
    assert.equal(service.rendererState.queueItems[0].firstComment, 'original comment');
    assert.equal(service.rendererState.scheduleSlots[0].scheduledAt, '2030-01-01T00:00:00Z');
    assert.equal(service.rendererState.categories[0].name, 'Old');
  });
});

test('native scheduling timeout survives restart without another scheduling write', async () => {
  await withService(async (service) => {
    const oauth = require(oauthClientModulePath);
    const original = oauth.scheduleFeed;
    let writes = 0;
    service.pageTokens.set('p', 'fake-token'); service._refreshPageTokens = async () => [];
    oauth.scheduleFeed = async () => {
      writes++;
      const disk = await require(stateStoreModulePath).loadRendererState();
      assert.equal(disk.queueItems[0].publishReconciliationRequired, true);
      throw Object.assign(new Error('lost schedule response'), { code: 'ECONNRESET' });
    };
    try {
      await service.saveState({ categories: [{ id: 'c', pageId: 'p' }], queueItems: [{ id: 'i', pageId: 'p', categoryId: 'c', type: 'text', text: 'post' }], scheduleSlots: [{ id: 's', pageId: 'p', categoryId: 'c', scheduledAt: new Date(Date.now() + 3600000).toISOString() }] });
      await service.runPublisherNow();
      await service.reload();
      await service.runPublisherNow();
      assert.equal(writes, 1);
      assert.equal(service.rendererState.queueItems[0].publishReconciliationRequired, true);
      await assert.rejects(service.mutateScheduledContent({ action: 'delete-item', id: 'i' }), /uncertain/);
    } finally { oauth.scheduleFeed = original; }
  });
});

test('ambiguous Reel finalization never falls back to a second video post', async () => {
  await withService(async (service) => {
    const oauth = require(oauthClientModulePath);
    const originals = { startReelUpload: oauth.startReelUpload, uploadReelVideo: oauth.uploadReelVideo, finishReelUpload: oauth.finishReelUpload, publishRegularVideo: oauth.publishRegularVideo };
    service.pageTokens.set('p', 'fake-token');
    let fallbacks = 0;
    Object.assign(oauth, { startReelUpload: async () => ({ videoId: 'v', uploadUrl: 'https://mock.invalid' }), uploadReelVideo: async () => {}, finishReelUpload: async () => { throw new Error('response lost'); }, publishRegularVideo: async () => { fallbacks++; return { id: 'duplicate' }; } });
    try {
      await assert.rejects(service._publishQueueItemLive({ id: 'i', pageId: 'p', type: 'video', mediaPaths: ['/fake.mp4'] }), /response lost/);
      assert.equal(fallbacks, 0);
    } finally { Object.assign(oauth, originals); }
  });
});

test('same composer submission after restart reuses published receipt', async () => {
  await withService(async (service) => {
    let writes = 0;
    service._publishQueueItemLive = async () => { writes++; return { id: 'p_live' }; };
    const payload = { submissionId: 'restart-draft', pageId: 'p', text: 'post' };
    const result = await service.publishDirectPost(payload);
    await service.reload();
    assert.equal((await service.publishDirectPost(payload)).postId, result.postId);
    assert.equal(writes, 1);
  });
});


test('a stale snapshot cannot resurrect an explicitly deleted queued post', async () => {
  await withService(async (service) => {
    await service.saveState({ queueItems: [{ id: 'old', pageId: 'p', text: 'old post' }] });
    const stale = structuredClone(service.rendererState);
    await service.mutateScheduledContent({ action: 'delete-item', id: 'old', expectedRevision: stale.stateRevision });
    await assert.rejects(service.saveState(stale), /schedule changed/);
    delete stale.stateRevision;
    await service.saveState(stale);
    assert.equal(service.rendererState.queueItems.length, 0);
    await service.reload();
    await service.saveState(stale);
    assert.equal(service.rendererState.queueItems.length, 0);
  });
});

test('cancelling a cloud reservation cannot silently fall back to desktop publication', async () => {
  await withService(async (service) => {
    await service.saveState({ categories: [{ id: 'c', pageId: 'p' }], queueItems: [{ id: 'i', pageId: 'p', categoryId: 'c', assignedSlotId: 's', postJobId: 'j', scheduleRevision: 1, hostedPostStatus: 'armed' }], scheduleSlots: [{ id: 's', pageId: 'p', categoryId: 'c', assignedQueueItemId: 'i', scheduledAt: new Date(Date.now() + 3600000).toISOString() }] });
    service._getHostedPostClient = async () => ({ cancel: async () => ({ status: 'cancelled' }) });
    await service.cancelHostedPost('i');
    let writes = 0;
    service._scheduleQueueItemOnFacebook = async () => { writes++; return { id: 'unexpected' }; };
    await service.runPublisherNow();
    assert.equal(writes, 0);
    assert.equal(service.rendererState.queueItems[0].hostedPostStatus, 'cancelled');
  });
});


test('editing an armed cloud item cancels its revision before preparing the replacement', async () => {
  await withService(async (service) => {
    await service.saveState({ categories: [{ id: 'c', pageId: 'p' }], queueItems: [{ id: 'i', pageId: 'p', categoryId: 'c', text: 'old', firstComment: 'old comment', assignedSlotId: 's', postJobId: 'j', scheduleRevision: 2, hostedPostStatus: 'armed' }], scheduleSlots: [{ id: 's', pageId: 'p', categoryId: 'c', assignedQueueItemId: 'i', scheduledAt: new Date(Date.now() + 3600000).toISOString() }] });
    const calls = [];
    service._getHostedPostClient = async () => ({ cancel: async (...args) => { calls.push(args); return { status: 'cancelled' }; } });
    const state = await service.mutateScheduledContent({ action: 'update-item', id: 'i', expectedRevision: service.rendererState.stateRevision, updates: { text: 'new', firstComment: 'new comment', status: 'published', publishedPostId: 'forged' } });
    assert.deepEqual(calls, [['j', 2]]);
    assert.equal(state.queueItems[0].text, 'new');
    assert.equal(state.queueItems[0].scheduleRevision, 3);
    assert.equal(state.queueItems[0].hostedPostStatus, 'pending-upload');
    assert.equal(state.queueItems[0].firstCommentStatus, 'pending');
    assert.equal(state.queueItems[0].publishedPostId, '');
    assert.equal(state.queueItems[0].status, 'queued');
  });
});

test('reconciled publication without provider creation time keeps observation separate', async () => {
  await withService(async (service) => {
    await service.saveState({
      queueItems: [{ id: 'i', pageId: 'p', text: 'post', publishReconciliationRequired: true }],
      scheduleSlots: [{ id: 's', pageId: 'p', assignedQueueItemId: 'i', scheduledAt: '2026-09-30T00:00:00Z' }]
    });
    service._resolveLiveFacebookPost = async () => ({ ok: true, payload: { id: 'p_live' } });
    await service._reconcileAmbiguousLivePublish('s', 'i', Date.now());
    const item = service.rendererState.queueItems[0];
    assert.equal(item.publishedAt, '');
    assert.ok(item.publicationObservedAt);
    assert.ok(item.lastAttemptAt);
    assert.equal(service.rendererState.scheduleSlots[0].publishedAt, '');
  });
});

test('daily retry cascade cannot displace an uncertain or remotely owned later item', async () => {
  for (const protectedState of [
    { publishReconciliationRequired: true }, { recoveryRequired: true },
    { publishedPostId: 'p_live' }, { postJobId: 'j', hostedPostStatus: 'armed' },
    { facebookScheduledPostId: 'p_reserved' }, { cancellationUncertain: true }
  ]) {
    await withService(async service => {
      await service.saveState({ queueItems: [
        { id: 'i1', pageId: 'p', categoryId: 'c', status: 'retrying', assignedSlotId: 's1' },
        { id: 'i2', pageId: 'p', categoryId: 'c', status: 'retrying', assignedSlotId: 's2', ...protectedState }
      ], scheduleSlots: [
        { id: 's1', pageId: 'p', categoryId: 'c', status: 'retrying', assignedQueueItemId: 'i1', scheduledAt: '2026-10-01T00:00:00Z' },
        { id: 's2', pageId: 'p', categoryId: 'c', status: 'retrying', assignedQueueItemId: 'i2', scheduledAt: '2026-10-02T00:00:00Z' }
      ] });
      const before = JSON.stringify(service.rendererState);
      assert.equal(service._rollAssignmentToFollowingDay('s1', 'i1', Date.now(), 'Retry exhausted'), false);
      assert.equal(JSON.stringify(service.rendererState), before);
    });
  }
});


for (const slowStage of ['_refreshPageTokens', '_syncHostedCommentJobs', '_syncHostedPostJobs']) {
  test(`saved schedule opens without waiting for ${slowStage}`, async () => {
    await withService(async (service) => {
      await service.saveState({
        settings: { pages: [{ id: 'page-startup', name: 'Saved Page' }] },
        categories: [{ id: 'category-startup', pageId: 'page-startup', name: 'Saved schedule' }],
        queueItems: [{ id: 'saved-item', pageId: 'page-startup', categoryId: 'category-startup', text: 'Saved draft' }],
        scheduleSlots: []
      });
      service.onboarding.getStoredPages = async () => [{ id: 'page-startup', name: 'Saved Page', access_token: 'test-token' }];
      service._refreshPageTokens = async () => [{ id: 'page-startup', name: 'Saved Page' }];
      service._syncHostedCommentJobs = async () => 0;
      service._syncHostedPostJobs = async () => 0;
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      let remoteCalls = 0;
      service[slowStage] = async () => { remoteCalls += 1; await gate; return slowStage === '_refreshPageTokens' ? [] : 0; };
      service.ready = service.initialize();
      let timer;
      try {
        const result = await Promise.race([
          service.loadState(),
          new Promise(resolve => { timer = setTimeout(() => resolve(null), 200); })
        ]);
        assert.ok(result, 'Local startup was blocked by a remote request');
        assert.equal(result.settings.pages[0].id, 'page-startup');
        assert.equal(result.queueItems[0].id, 'saved-item');
        assert.equal(result.categories[0].id, 'category-startup');
        assert.equal(remoteCalls, 0);
        assert.equal(service.pageTokens.get('page-startup'), 'test-token');
        assert.equal(service.nextPageTokenRefreshAt, 0);
      } finally {
        clearTimeout(timer);
        release();
        await service.ready;
      }
    });
  });
}

async function seedHostedReadRecovery(service, overrides = [{}], year = 2030) {
  const scheduledAt = (index) => new Date(Date.UTC(year, 0, 1 + index)).toISOString();
  await service.saveState({
    settings: {}, categories: [{ id: 'recovery-category', pageId: 'recovery-page' }],
    queueItems: overrides.map((override, index) => ({
      id: `recovery-item-${index}`, postJobId: `recovery-job-${index}`, scheduleRevision: 3,
      hostedPostStatus: 'failed-needs-attention', hostedPostLastError: 'getRevision: fetch failed',
      hostedPostUpdatedAt: '2020-01-01T00:00:00.000Z', hostedPostWorkflowInstanceId: `workflow-${index}`,
      hostedArmAttemptedAt: '2020-01-01T00:00:00.000Z', pageId: 'recovery-page', categoryId: 'recovery-category',
      assignedSlotId: `recovery-slot-${index}`, assignedScheduledAt: scheduledAt(index),
      type: 'text', text: 'Synthetic scheduled post', status: 'queued', ...override
    })),
    scheduleSlots: overrides.map((_, index) => ({
      id: `recovery-slot-${index}`, pageId: 'recovery-page', categoryId: 'recovery-category',
      scheduledAt: scheduledAt(index), publishAt: scheduledAt(index), status: 'scheduled', assignedQueueItemId: `recovery-item-${index}`
    }))
  });
}

function readOnlyHostedRecoveryClient(read) {
  const mutations = [];
  const rejectMutation = (name) => async () => { mutations.push(name); throw new Error('Unexpected remote mutation'); };
  return {
    mutations,
    client: { configured: true, getRevision: read,
      putRevision: rejectMutation('putRevision'), putMedia: rejectMutation('putMedia'),
      arm: rejectMutation('arm'), cancel: rejectMutation('cancel') }
  };
}

for (const causeCode of [null, 'ECONNRESET', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'markerless']) {
  test(`hosted status read retries Node fetch failure (${causeCode || 'no cause'}) without remote writes`, async () => {
    const calls = [];
    const { client, mutations } = readOnlyHostedRecoveryClient(async (jobId, revision) => {
      calls.push([jobId, revision]);
      if (calls.length === 1) {
        const cause = causeCode ? Object.assign(new Error('Synthetic transport failure'), { code: causeCode === 'markerless' ? 'ECONNRESET' : causeCode }) : undefined;
        throw new TypeError('fetch failed', cause ? { cause } : undefined);
      }
      return { job: { status: 'completed', metaPostId: 'recovery-page_live', workflowInstanceId: 'workflow-0' } };
    });
    await withService(async (service) => {
      await seedHostedReadRecovery(service, [{ hostedPostStatus: 'waiting', hostedPostLastError: '',
        ...(causeCode === 'markerless' ? { hostedPostWorkflowInstanceId: '', hostedArmAttemptedAt: '' } : {}) }]);
      assert.equal(await service._syncHostedPostJobs(), 1);
      assert.equal(service.rendererState.queueItems[0].hostedPostStatus, 'retrying');
      assert.equal(service.rendererState.scheduleSlots[0].status, 'scheduled');
      assert.equal(await service._syncHostedPostJobs(), 0, 'failed reads respect the existing minute cadence');
      assert.equal(calls.length, 1);
      // Age only this disposable synthetic fixture, never a production cache/state.
      service.rendererState.queueItems[0].hostedPostUpdatedAt = '2020-01-01T00:00:00.000Z';
      assert.equal(await service._syncHostedPostJobs(), 1);
      const state = await service.loadState();
      assert.equal(state.queueItems[0].status, 'published');
      assert.equal(state.scheduleSlots[0].status, 'published');
      assert.equal(state.scheduleSlots[0].publishedPostId, 'recovery-page_live');
      assert.equal(state.queueItems[0].scheduleRevision, 3);
      assert.deepEqual(calls, [['recovery-job-0', 3], ['recovery-job-0', 3]]);
      assert.deepEqual(mutations, []);
    }, { hostedPostClient: client });
  });
}

for (const result of ['waiting', 'completed', 'ambiguous']) {
  test(`legacy failed status read recovers actual ${result} receipt without republishing`, async () => {
    const calls = [];
    const { client, mutations } = readOnlyHostedRecoveryClient(async (jobId, revision) => {
      calls.push([jobId, revision]);
      return { job: {
        status: result === 'ambiguous' ? 'reconciling' : result, workflowInstanceId: 'workflow-0',
        ...(result === 'completed' ? { metaPostId: 'recovery-page_live' } : {}),
        ...(result === 'ambiguous' ? { publishWriteAmbiguous: true } : {})
      } };
    });
    await withService(async (service) => {
      await seedHostedReadRecovery(service, [{}], 2020);
      let directWrites = 0;
      service._publishQueueItemLive = async () => { directWrites += 1; throw new Error('Unexpected Facebook write'); };
      await service.runPublisherNow();
      const state = await service.loadState();
      assert.deepEqual(calls, [['recovery-job-0', 3]]);
      assert.equal(state.queueItems[0].scheduleRevision, 3);
      assert.equal(state.queueItems[0].status, result === 'completed' ? 'published' : 'queued');
      assert.equal(state.scheduleSlots[0].status, result === 'completed' ? 'published' : 'scheduled');
      assert.equal(state.queueItems[0].publishReconciliationRequired, result === 'ambiguous');
      assert.equal(directWrites, 0);
      assert.deepEqual(mutations, []);
    }, { hostedPostClient: client });
  });
}

for (const [statusCode, expected] of [[400, 'failed-needs-attention'], [401, 'reconnect-required'],
  [403, 'reconnect-required'], [404, 'failed-needs-attention']]) {
  test(`hosted status recovery preserves HTTP ${statusCode} and never infers publication`, async () => {
    const { client, mutations } = readOnlyHostedRecoveryClient(async () => {
      throw Object.assign(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }), { statusCode });
    });
    await withService(async (service) => {
      await seedHostedReadRecovery(service);
      assert.equal(await service._syncHostedPostJobs(), 1);
      const item = service.rendererState.queueItems[0];
      assert.equal(item.hostedPostStatus, expected);
      assert.equal(item.status, 'queued');
      assert.equal(service.rendererState.scheduleSlots[0].status, 'scheduled');
      if (statusCode === 400 || statusCode === 404) assert.equal(await service._syncHostedPostJobs(), 0);
      assert.deepEqual(mutations, []);
    }, { hostedPostClient: client });
  });
}

for (const code of ['CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_INVALID_URL']) {
  test(`hosted status recovery does not retry fetch failure with ${code}`, async () => {
    let reads = 0;
    const { client, mutations } = readOnlyHostedRecoveryClient(async () => {
      reads += 1;
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('Synthetic configuration failure'), { code }) });
    });
    await withService(async (service) => {
      await seedHostedReadRecovery(service);
      await service._syncHostedPostJobs();
      assert.equal(service.rendererState.queueItems[0].hostedPostStatus, 'failed-needs-attention');
      service.rendererState.queueItems[0].hostedPostUpdatedAt = '2020-01-01T00:00:00.000Z';
      assert.equal(await service._syncHostedPostJobs(), 0);
      assert.equal(reads, 1);
      assert.deepEqual(mutations, []);
    }, { hostedPostClient: client });
  });
}

test('legacy status recovery excludes drafts, missing ownership and unrelated terminal failures', async () => {
  const { client, mutations } = readOnlyHostedRecoveryClient(async () => { throw new Error('Unexpected read'); });
  await withService(async (service) => {
    await seedHostedReadRecovery(service, [
      { hostedPostWorkflowInstanceId: '', hostedArmAttemptedAt: '' },
      { hostedPostStatus: 'local-draft', recoveryRequired: true },
      { hostedPostLastError: 'arm: fetch failed' },
      { hostedPostLastError: 'Hosted post revision was not found in Cloudflare. This local entry is stale and needs manual attention.' },
      { hostedPostLastError: 'getRevision: Access denied' },
      { hostedPostStatus: 'cancelled' },
      { hostedPostStatus: 'superseded' }
    ]);
    const before = structuredClone(service.rendererState);
    assert.equal(await service._syncHostedPostJobs(), 0);
    assert.deepEqual(service.rendererState, before);
    assert.deepEqual(mutations, []);
  }, { hostedPostClient: client });
});

test('legacy status recovery bounds a large backlog and fairly advances after failed reads', async () => {
  const calls = [];
  const { client, mutations } = readOnlyHostedRecoveryClient(async (jobId) => {
    calls.push(jobId);
    if (calls.length <= 2) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    return { job: { status: 'waiting', safeToClose: true } };
  });
  await withService(async (service) => {
    await seedHostedReadRecovery(service, Array.from({ length: 220 }, () => ({})));
    // Orphan records must not occupy all ten recovery positions indefinitely.
    service.rendererState.queueItems.slice(0, 20).forEach((item) => { item.assignedSlotId = 'missing-slot'; });
    assert.equal(service.rendererState.scheduleSlots.length, 220);
    assert.equal(await service._syncHostedPostJobs(), 1, 'stop recovering at the first connectivity failure');
    assert.equal(calls.length, 1);
    assert.equal(await service._syncHostedPostJobs(), 1);
    assert.equal(calls.length, 2);
    assert.equal(await service._syncHostedPostJobs(), 10);
    assert.equal(calls.length, 12);
    assert.equal(new Set(calls).size, 12, 'cooldown prevents retrying the first batch ahead of older failures');
    assert.ok(service.rendererState.scheduleSlots.every((slot) => slot.status === 'scheduled'));
    assert.deepEqual(mutations, []);
  }, { hostedPostClient: client });
});

test('legacy status recovery stops dispatching when a slow read consumes its elapsed budget', async () => {
  let reads = 0;
  const originalNow = Date.now;
  let elapsed = 0;
  const { client } = readOnlyHostedRecoveryClient(async () => {
    reads += 1;
    elapsed += 30_000;
    return { job: { status: 'waiting', safeToClose: true } };
  });
  await withService(async (service) => {
    await seedHostedReadRecovery(service, [{}, {}, {}]);
    const start = originalNow();
    Date.now = () => start + elapsed;
    try {
      assert.equal(await service._syncHostedPostJobs(), 1);
      assert.equal(reads, 1);
    } finally {
      Date.now = originalNow;
    }
  }, { hostedPostClient: client });
});

test('automatic GET ownership survives different consecutive errors without workflow markers', async () => {
  const failures = [
    new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }),
    Object.assign(new Error('Hosted post request timed out.'), { code: 'OMELETTE_HOSTED_POST_TIMEOUT' }),
    Object.assign(new Error('Unavailable'), { statusCode: 503 }),
    Object.assign(new Error('Authorization required'), { statusCode: 401 })
  ];
  const calls = [];
  const { client, mutations } = readOnlyHostedRecoveryClient(async (jobId, revision) => {
    calls.push([jobId, revision]);
    if (failures.length) throw failures.shift();
    return { job: { status: 'completed', metaPostId: 'recovery-page_live' } };
  });
  await withService(async (service) => {
    await seedHostedReadRecovery(service, [{ hostedPostStatus: 'waiting', hostedPostLastError: '',
      hostedPostWorkflowInstanceId: '', hostedArmAttemptedAt: '' }], 2020);
    for (const status of ['retrying', 'retrying', 'retrying', 'reconnect-required']) {
      assert.equal(await service._syncHostedPostJobs(), 1);
      await service.loadState();
      assert.equal(service.rendererState.queueItems[0].hostedPostStatus, status);
      assert.match(service.rendererState.queueItems[0].hostedPostLastError, /^getRevision \(read-only\): /);
      assert.equal(service.rendererState.queueItems[0].status, 'queued');
      service.rendererState.queueItems[0].hostedPostUpdatedAt = '2020-01-01T00:00:00.000Z';
    }
    await service._syncHostedPostJobs();
    assert.equal(service.rendererState.scheduleSlots[0].status, 'published');
    assert.deepEqual(calls, Array.from({ length: 5 }, () => ['recovery-job-0', 3]));
    assert.deepEqual(mutations, []);
  }, { hostedPostClient: client });
});

test('slow ordinary status reads cannot starve legacy recovery', async () => {
  const calls = [];
  const originalNow = Date.now;
  let elapsed = 0;
  const { client, mutations } = readOnlyHostedRecoveryClient(async (jobId) => {
    calls.push(jobId);
    if (jobId === 'recovery-job-0') elapsed += 6_000;
    return { job: { status: 'waiting', safeToClose: true } };
  });
  await withService(async (service) => {
    await seedHostedReadRecovery(service, [{ hostedPostStatus: 'waiting', hostedPostLastError: '' }, {}, {}]);
    const start = originalNow();
    Date.now = () => start + elapsed;
    try {
      assert.equal(await service._syncHostedPostJobs(), 3);
      assert.deepEqual(calls, ['recovery-job-1', 'recovery-job-2', 'recovery-job-0']);
      assert.deepEqual(mutations, []);
    } finally {
      Date.now = originalNow;
    }
  }, { hostedPostClient: client });
});

test('manual cloud refresh preserves automatic read-only recovery ownership', async () => {
  const calls = [];
  const { client, mutations } = readOnlyHostedRecoveryClient(async (jobId, revision) => {
    calls.push([jobId, revision]);
    if (calls.length === 1) throw new TypeError('fetch failed');
    if (calls.length === 2) throw Object.assign(new Error('Hosted post request timed out.'), { code: 'OMELETTE_HOSTED_POST_TIMEOUT' });
    return { job: { status: 'completed', metaPostId: 'recovery-page_live' } };
  });
  await withService(async (service) => {
    await seedHostedReadRecovery(service, [{ hostedPostStatus: 'waiting', hostedPostLastError: '',
      hostedPostWorkflowInstanceId: '', hostedArmAttemptedAt: '' }], 2020);
    await service._syncHostedPostJobs();
    const refreshed = await service.refreshHostedPost('recovery-item-0');
    assert.equal(refreshed.status, 'retrying');
    assert.match(service.rendererState.queueItems[0].hostedPostLastError, /^getRevision \(read-only\): /);
    service.rendererState.queueItems[0].hostedPostUpdatedAt = '2020-01-01T00:00:00.000Z';
    await service._syncHostedPostJobs();
    assert.equal(service.rendererState.scheduleSlots[0].status, 'published');
    assert.deepEqual(calls, Array.from({ length: 3 }, () => ['recovery-job-0', 3]));
    assert.deepEqual(mutations, []);
  }, { hostedPostClient: client });
});

test('recovery dispatches recent due posts before old backlog while reserving oldest progress', async () => {
  const calls = [];
  const { client, mutations } = readOnlyHostedRecoveryClient(async (jobId) => {
    calls.push(jobId);
    return { job: { status: 'completed', metaPostId: `receipt-${jobId}` } };
  });
  await withService(async (service) => {
    await seedHostedReadRecovery(service, Array.from({ length: 120 }, () => ({})), 2020);
    assert.equal(await service._syncHostedPostJobs(), 10);
    assert.deepEqual(calls, [119, 118, 117, 116, 115, 114, 113, 112, 0, 1].map((index) => `recovery-job-${index}`));
    assert.equal(service.rendererState.scheduleSlots[119].status, 'published');
    calls.length = 0;
    assert.equal(await service._syncHostedPostJobs(), 10);
    assert.deepEqual(calls, [2, 3, 111, 110, 109, 108, 107, 106, 105, 104].map((index) => `recovery-job-${index}`));
    assert.deepEqual(mutations, []);
  }, { hostedPostClient: client });
});

test('recent due recovery takes priority over future scheduled failures', async () => {
  const calls = [];
  const { client } = readOnlyHostedRecoveryClient(async (jobId) => {
    calls.push(jobId);
    return { job: { status: 'completed', metaPostId: `receipt-${jobId}` } };
  });
  await withService(async (service) => {
    await seedHostedReadRecovery(service, Array.from({ length: 20 }, () => ({})), 2020);
    for (const index of [18, 19]) {
      const futureTime = new Date(Date.now() + (index - 17) * 86_400_000).toISOString();
      service.rendererState.scheduleSlots[index].scheduledAt = futureTime;
      service.rendererState.queueItems[index].assignedScheduledAt = futureTime;
    }
    await service._syncHostedPostJobs();
    assert.deepEqual(calls, [17, 16, 15, 14, 13, 12, 11, 10, 0, 1].map((index) => `recovery-job-${index}`));
  }, { hostedPostClient: client });
});

test('one slow recovery read per pass alternates recent arrivals with oldest backlog', async () => {
  const calls = [];
  const originalNow = Date.now;
  let elapsed = 0;
  const { client, mutations } = readOnlyHostedRecoveryClient(async (jobId) => {
    calls.push(jobId);
    elapsed += 6_000;
    throw Object.assign(new Error('Revision not found'), { statusCode: 404 });
  });
  await withService(async (service) => {
    await seedHostedReadRecovery(service, Array.from({ length: 30 }, () => ({})), 2020);
    const itemTemplate = structuredClone(service.rendererState.queueItems[0]);
    const slotTemplate = structuredClone(service.rendererState.scheduleSlots[0]);
    const start = originalNow();
    Date.now = () => start + elapsed;
    try {
      for (let pass = 0; pass < 4; pass += 1) {
        const scheduledAt = new Date(Date.now() - 1_000).toISOString();
        service.rendererState.queueItems.push({ ...itemTemplate, id: `new-item-${pass}`,
          postJobId: `new-job-${pass}`, assignedSlotId: `new-slot-${pass}`, assignedScheduledAt: scheduledAt });
        service.rendererState.scheduleSlots.push({ ...slotTemplate, id: `new-slot-${pass}`,
          assignedQueueItemId: `new-item-${pass}`, scheduledAt, publishAt: scheduledAt });
        assert.equal(await service._syncHostedPostJobs(), 1);
      }
      assert.deepEqual(calls, ['new-job-0', 'recovery-job-0', 'new-job-2', 'recovery-job-1']);
      assert.ok(service.rendererState.scheduleSlots.every((slot) => slot.status === 'scheduled'));
      assert.deepEqual(mutations, []);
    } finally {
      Date.now = originalNow;
    }
  }, { hostedPostClient: client });
});

test('automatic polling skips confirmed completed receipts but preserves unresolved work', async () => {
  const calls = [];
  const { client, mutations } = readOnlyHostedRecoveryClient(async (jobId) => {
    calls.push(jobId);
    return { job: { status: 'waiting' } };
  });
  await withService(async (service) => {
    await seedHostedReadRecovery(service, Array.from({ length: 8 }, () => ({})), 2020);
    for (const [index, item] of service.rendererState.queueItems.entries()) {
      service._applyHostedPostState(item, { job: { status: 'completed', metaPostId: `receipt-${index}` } });
    }
    const items = service.rendererState.queueItems;
    items[1].firstComment = 'Synthetic first comment';
    items[1].publishedCommentId = 'confirmed-comment-receipt';
    items[2].publishedPostId = '';
    items[3].firstComment = 'Pending synthetic first comment';
    items[4].hostedPostStatus = 'live';
    items[5].hostedPostStatus = 'commenting';
    items[6].hostedPostStatus = 'retrying';
    items[7].recoveryRequired = true;
    await service._syncHostedPostJobs();
    assert.deepEqual(calls, [2, 3, 4, 5, 6, 7].map((index) => `recovery-job-${index}`));
    assert.deepEqual(mutations, []);
    calls.length = 0;
    await service.refreshHostedPost('recovery-item-0');
    assert.deepEqual(calls, ['recovery-job-0'], 'explicit owner refresh remains available');
  }, { hostedPostClient: client });
});

async function withPostLookupFixture(run, { edges = [], lookup = async () => null } = {}) {
  return withService(async (service) => {
    const oauth = require(oauthClientModulePath);
    const names = ['fetchScheduledPosts', 'fetchPublishedPosts', 'fetchPagePosts', 'lookupPost'];
    const original = Object.fromEntries(names.map((name) => [name, oauth[name]]));
    names.slice(0, 3).forEach((name, index) => {
      oauth[name] = async (options) => {
        assert.equal(options.maxPages, 4);
        return typeof edges[index] === 'function' ? edges[index]() : (edges[index] || { data: [] });
      };
    });
    oauth.lookupPost = lookup;
    try { await run(service); } finally { Object.assign(oauth, original); }
  });
}

const lookupTime = '2026-09-01T13:00:00.000Z';
function lookupPostFixture(id, overrides = {}) {
  return { id, message: 'Same caption', created_time: lookupTime, is_published: true, ...overrides };
}

test('post reconciliation rejects duplicate captions across different Page edges', async () => {
  await withPostLookupFixture(async (service) => {
    const result = await service._resolveLiveFacebookPost({ text: 'Same caption' }, { scheduledAt: lookupTime }, 'page-1', 'synthetic');
    assert.equal(result.ok, false);
    assert.match(result.error, /Multiple Facebook posts/);
  }, { edges: [{ data: [lookupPostFixture('page-1_a')] }, { data: [lookupPostFixture('page-1_b')] }] });
});

test('post reconciliation de-duplicates one canonical post across Page edges', async () => {
  await withPostLookupFixture(async (service) => {
    const result = await service._resolveLiveFacebookPost({ text: 'Same caption' }, { scheduledAt: lookupTime }, 'page-1', 'synthetic');
    assert.equal(result.ok, true);
    assert.equal(result.payload.id, 'page-1_a');
  }, { edges: [{ data: [lookupPostFixture('page-1_a')] }, { data: [lookupPostFixture('page-1_a')] }] });
});

test('post reconciliation does not match captions from incomplete scans', async () => {
  await withPostLookupFixture(async (service) => {
    const result = await service._resolveLiveFacebookPost({ text: 'Same caption' }, { scheduledAt: lookupTime }, 'page-1', 'synthetic');
    assert.equal(result.ok, false);
    assert.match(result.error, /scan limit/);
  }, { edges: [{ data: [lookupPostFixture('page-1_a')], scanIncomplete: true }] });
});

test('post reconciliation prefers known attachment identity over repeated captions', async () => {
  await withPostLookupFixture(async (service) => {
    const result = await service._resolveLiveFacebookPost({ text: 'Same caption' }, {
      scheduledAt: lookupTime, facebookScheduledObjectId: 'photo-1'
    }, 'page-1', 'synthetic');
    assert.equal(result.ok, true);
    assert.equal(result.payload.id, 'page-1_a');
  }, { edges: [{ data: [lookupPostFixture('page-1_a', { attachments: { data: [{ target: { id: 'photo-1' } }] } }), lookupPostFixture('page-1_b')] }] });
});

test('post reconciliation ignores unrelated hidden posts and invalid or distant caption timestamps', async () => {
  await withPostLookupFixture(async (service) => {
    const result = await service._resolveLiveFacebookPost({ text: 'Same caption' }, { scheduledAt: lookupTime }, 'page-1', 'synthetic');
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.error, /hidden/);
    assert.match(result.error, /matching live Page post/);
  }, { edges: [{ data: [lookupPostFixture('hidden', { is_hidden: true }), lookupPostFixture('invalid', { created_time: '' }),
    lookupPostFixture('distant', { created_time: '2026-09-02T13:00:00Z' })] }] });
});

for (const [name, error, pattern] of [
  ['expired connection', { statusCode: 400, graphCode: 190 }, /connection needs renewal/],
  ['permission denial', { statusCode: 400, graphCode: 10 }, /denied access/],
  ['rate limit', { statusCode: 429 }, /limited post lookup/],
  ['temporary outage', { statusCode: 503 }, /temporary network or Facebook error/],
  ['inaccessible object', { statusCode: 400, graphCode: 100 }, /did not make.*accessible/]
]) {
  test(`post reconciliation reports ${name} without claiming the post is missing`, async () => {
    await withPostLookupFixture(async (service) => {
      const result = await service._resolveLiveFacebookPost({ text: 'Same caption' }, { scheduledAt: lookupTime }, 'page-1', 'synthetic');
      assert.equal(result.ok, false);
      assert.match(result.error, pattern);
      assert.match(result.error, /does not establish that the post is missing/);
      assert.doesNotMatch(result.error, /private provider detail/);
    }, { edges: [async () => { throw Object.assign(new Error('private provider detail'), error); }, { data: [lookupPostFixture('page-1_a')] }] });
  });
}

test('hosted first-comment transport recognizes its actual timeout code as retryable', async () => {
  const hostedClient = { configured: true, upsertJob: async () => {
    throw Object.assign(new Error('Hosted request timed out'), { code: 'OMELETTE_HOSTED_TIMEOUT' });
  } };
  await withService(async (service) => {
    await service.saveState({ settings: {}, categories: [], scheduleSlots: [], queueItems: [{
      id: 'timeout-item', pageId: 'page-1', type: 'text', text: 'Synthetic', firstComment: 'Synthetic comment', status: 'scheduled',
      facebookScheduledAt: '2026-08-28T04:00:00.000Z', facebookScheduledPublishTime: '1787893320',
      facebookScheduledObjectId: 'object-1', facebookScheduledPostId: 'page-1_post-1', firstCommentStatus: 'waiting-for-post'
    }] });
    await service._processHostedCommentJobs();
    assert.equal(service.rendererState.queueItems[0].hostedCommentStatus, 'retrying');
  }, { hostedCommentClient: hostedClient });
});

for (const [name, payload] of [
  ['bare photo object', { id: 'photo-1' }],
  ['published photo object without a canonical post', { id: 'photo-1', is_published: true }],
  ['canonical ID without publication proof', { id: 'page-1_photo-1' }],
  ['another Page post', { id: 'other-page_photo-1', is_published: true }],
  ['unrelated canonical post', { id: 'page-1_other-post', is_published: true }]
]) {
  test(`scheduled-post direct lookup rejects ${name}`, async () => {
    await withPostLookupFixture(async (service) => {
      const result = await service._resolveLiveFacebookPost({ text: 'Same caption' }, {
        scheduledAt: lookupTime, facebookScheduledObjectId: 'photo-1'
      }, 'page-1', 'synthetic');
      assert.equal(result.ok, false);
    }, { lookup: async () => payload });
  });
}

for (const [name, lookup] of [
  ['confirmed synthetic Page-post lookup', async ({ objectId }) => objectId === 'page-1_photo-1' ? {
    id: objectId, is_published: true, is_hidden: false, created_time: lookupTime
  } : { id: 'photo-1' }],
  ['explicit canonical post_id mapping', async ({ objectId }) => objectId === 'photo-1' ? {
    id: objectId, post_id: 'page-1_actual-post', is_published: true, is_hidden: false, created_time: lookupTime
  } : null]
]) {
  test(`scheduled-post direct lookup preserves ${name}`, async () => {
    await withPostLookupFixture(async (service) => {
      const result = await service._resolveLiveFacebookPost({ text: 'Same caption' }, {
        scheduledAt: lookupTime, facebookScheduledObjectId: 'photo-1'
      }, 'page-1', 'synthetic');
      assert.equal(result.ok, true);
      assert.match(result.payload.id, /^page-1_/);
      assert.equal(result.payload.id, result.payload.post_id);
    }, { lookup });
  });
}

for (const attachments of [{ data: [{ target: { id: 'other-photo' } }] }, undefined]) {
  test('known scheduled identity cannot be replaced by a caption-only match', async () => {
    await withPostLookupFixture(async (service) => {
      const result = await service._resolveLiveFacebookPost({ text: 'Same caption' }, {
        scheduledAt: lookupTime, facebookScheduledObjectId: 'photo-1'
      }, 'page-1', 'synthetic');
      assert.equal(result.ok, false);
    }, { edges: [{ data: [lookupPostFixture('page-1_other-post', { attachments })] }] });
  });
}

for (const edgeIndex of [0, 2]) {
  test(`Page post lookup does not assume missing publication status on edge ${edgeIndex}`, async () => {
    const edges = [{ data: [] }, { data: [] }, { data: [] }];
    edges[edgeIndex] = { data: [{ id: 'page-1_photo-1', message: 'Same caption', created_time: lookupTime }] };
    await withPostLookupFixture(async (service) => {
      const result = await service._resolveLiveFacebookPost({ text: 'Same caption' }, {
        scheduledAt: lookupTime, facebookScheduledObjectId: 'photo-1'
      }, 'page-1', 'synthetic');
      assert.equal(result.ok, false);
    }, { edges });
  });
}

test('published_posts provenance confirms a known Page post without redundant status metadata', async () => {
  await withPostLookupFixture(async (service) => {
    const result = await service._resolveLiveFacebookPost({ text: 'Same caption' }, {
      scheduledAt: lookupTime, facebookScheduledObjectId: 'photo-1'
    }, 'page-1', 'synthetic');
    assert.equal(result.ok, true);
    assert.equal(result.payload.id, 'page-1_photo-1');
  }, { edges: [{ data: [] }, { data: [{ id: 'page-1_photo-1', message: 'Same caption', created_time: lookupTime }] }] });
});

test('edge attachment matches cannot substitute another Page post', async () => {
  await withPostLookupFixture(async (service) => {
    const result = await service._resolveLiveFacebookPost({ text: 'Same caption' }, {
      scheduledAt: lookupTime, facebookScheduledObjectId: 'photo-1'
    }, 'page-1', 'synthetic');
    assert.equal(result.ok, false);
  }, { edges: [{ data: [lookupPostFixture('other-page_post', { attachments: { data: [{ target: { id: 'photo-1' } }] } })] }] });
});

async function seedQueueSubmission(service) {
  const scheduledAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
  await service.saveState({
    settings: { pages: [{ id: 'page-submit', name: 'Synthetic Page' }] },
    categories: [{ id: 'category-submit', pageId: 'page-submit', name: 'Synthetic category' }],
    queueItems: [],
    scheduleSlots: [{ id: 'slot-submit', pageId: 'page-submit', categoryId: 'category-submit', scheduledAt }]
  });
  return {
    action: 'create-item', id: 'submission-one', position: 'bottom',
    updates: { id: 'submission-one', pageId: 'page-submit', categoryId: 'category-submit', text: 'Synthetic new post',
      type: 'text', firstComment: 'Synthetic comment', assignedSlotId: 'slot-submit', assignedScheduledAt: scheduledAt }
  };
}

test('create-item uses current schedule without weakening stale snapshot or edit guards', async () => {
  await withService(async (service) => {
    const request = await seedQueueSubmission(service);
    const stale = structuredClone(service.rendererState);
    service.rendererState.queueItems.push({ id: 'unrelated', pageId: 'page-submit', categoryId: 'category-submit', status: 'scheduled', deliveryCheckedAt: 'new-check', order: 1 });
    service.rendererState = await service._saveRendererState(service.rendererState);
    const result = await service.mutateScheduledContent({ ...request, expectedRevision: stale.stateRevision });
    assert.equal(result.queueItems.find((item) => item.id === 'unrelated').deliveryCheckedAt, 'new-check');
    assert.equal(result.scheduleSlots[0].assignedQueueItemId, request.id);
    assert.equal(result.queueItems.find((item) => item.id === request.id).status, 'queued');
    await assert.rejects(service.saveState(stale), /schedule changed/);
    await assert.rejects(service.mutateScheduledContent({ action: 'update-item', id: request.id, expectedRevision: stale.stateRevision, updates: { text: 'stale' } }), /schedule changed/);
  });
});

test('create-item serializes duplicate submissions and durably replays without restarting delivery', async () => {
  await withService(async (service) => {
    const request = await seedQueueSubmission(service);
    service.onboarding.getConfig = async () => ({ hostedPublishingEnabled: true });
    const [first, replay] = await Promise.all([service.mutateScheduledContent(request), service.mutateScheduledContent(request)]);
    assert.equal(first.stateRevision, replay.stateRevision);
    assert.equal(replay.queueItems.length, 1);
    assert.equal(replay.queueItems[0].hostedPostStatus, 'pending-upload');
    assert.ok(replay.queueItems[0].postJobId);
    const fingerprint = replay.queueItems[0].queueSubmissionFingerprint;
    const rendererSnapshot = structuredClone(replay);
    delete rendererSnapshot.queueItems[0].queueSubmissionFingerprint;
    await service.saveState(rendererSnapshot);
    assert.equal(service.rendererState.queueItems[0].queueSubmissionFingerprint, fingerprint);
    service.rendererState.queueItems[0].hostedPostStatus = 'armed';
    service.rendererState.queueItems[0].deliveryCheckedAt = 'later-check';
    service.rendererState = await service._saveRendererState(service.rendererState);
    // Load the actual persisted record rather than relying on an in-memory receipt.
    const stateStore = require(stateStoreModulePath);
    service.rendererState = await stateStore.loadRendererState();
    const revision = service.rendererState.stateRevision;
    const later = await service.mutateScheduledContent({ ...request, updates: { ...request.updates, createdAt: 'later', order: 99, scheduleLog: [] } });
    assert.equal(later.stateRevision, revision);
    assert.equal(later.queueItems[0].hostedPostStatus, 'armed');
    assert.equal(later.queueItems[0].postJobId, first.queueItems[0].postJobId);
    await assert.rejects(service.mutateScheduledContent({ ...request, updates: { ...request.updates, text: 'different' } }), /different content/);
    await assert.rejects(service.mutateScheduledContent({ ...request, position: 'top' }), /different content/);
  });
});

test('create-item rejects changed, occupied, uncertain or missing authoritative targets without writes', async () => {
  await withService(async (service) => {
    const request = await seedQueueSubmission(service);
    const baseline = structuredClone(service.rendererState);
    const cases = [
      (s) => { s.scheduleSlots[0].scheduledAt = new Date(Date.now() + 48 * 60 * 60_000).toISOString(); },
      (s) => { s.scheduleSlots = []; },
      (s) => { s.scheduleSlots[0].assignedQueueItemId = 'another'; },
      (s) => { s.queueItems.push({ id: 'another', assignedSlotId: 'slot-submit' }); },
      (s) => { s.scheduleSlots[0].recoveryRequired = true; },
      (s) => { s.scheduleSlots[0].publishReconciliationRequired = true; },
      (s) => { s.scheduleSlots[0].cancellationUncertain = true; },
      (s) => { s.scheduleSlots[0].facebookScheduledObjectId = 'remote'; },
      (s) => { s.scheduleSlots[0].publishedPostId = 'published'; },
      (s) => { s.scheduleSlots[0].status = 'failed'; },
      (s) => { s.scheduleSlots[0].pageId = 'other'; },
      (s) => { s.categories = []; },
      (s) => { s.categories[0].pageId = 'other'; },
      (s) => { s.settings.pages[0].isEnabled = false; },
      (s) => { s.settings.pages = []; },
      (s) => { s.contentTombstones = { queueItems: [request.id] }; },
      (s) => { s.contentTombstones = { scheduleSlots: ['slot-submit'] }; }
    ];
    let saves = 0;
    service._saveRendererState = async () => { saves++; throw new Error('Unexpected write'); };
    for (const change of cases) {
      service.rendererState = structuredClone(baseline);
      change(service.rendererState);
      const before = structuredClone(service.rendererState);
      await assert.rejects(service.mutateScheduledContent(request), /changed|available|occupied|reconciliation|removed/);
      assert.deepEqual(service.rendererState, before);
    }
    assert.equal(saves, 0);
  });
});

test('create-item preserves memory on save failure and cannot import operational state', async () => {
  await withService(async (service) => {
    const request = await seedQueueSubmission(service);
    const before = structuredClone(service.rendererState);
    const save = service._saveRendererState.bind(service);
    service._saveRendererState = async () => { throw new Error('Synthetic storage failure'); };
    await assert.rejects(service.mutateScheduledContent(request), /Synthetic storage failure/);
    assert.deepEqual(service.rendererState, before);
    service._saveRendererState = save;
    const result = await service.mutateScheduledContent({ ...request, updates: { ...request.updates,
      status: 'published', publishedPostId: 'forged', facebookScheduledObjectId: 'forged', postJobId: 'forged',
      hostedPostStatus: 'armed', queueSubmissionFingerprint: 'forged' } });
    assert.equal(result.queueItems[0].status, 'queued');
    assert.equal(result.queueItems[0].publishedPostId, '');
    assert.equal(result.queueItems[0].facebookScheduledObjectId, '');
    assert.equal(result.queueItems[0].postJobId, '');
    assert.notEqual(result.queueItems[0].queueSubmissionFingerprint, 'forged');
  });
});

test('create-item queues unslotted posts in requested order and performs no remote action', async () => {
  await withService(async (service) => {
    const request = await seedQueueSubmission(service);
    let remoteAttempts = 0;
    service._cancelReservation = async () => { remoteAttempts++; throw new Error('Forbidden cancellation'); };
    service.runPublisherNow = async () => { remoteAttempts++; throw new Error('Forbidden publication'); };
    const submit = (id, position) => service.mutateScheduledContent({ ...request, id, position,
      updates: { ...request.updates, id, assignedSlotId: '', assignedScheduledAt: '' } });
    await submit('first', 'bottom');
    await submit('second', 'bottom');
    const result = await submit('third', 'top');
    assert.deepEqual(result.queueItems.slice().sort((a, b) => a.order - b.order).map((item) => item.id), ['third', 'first', 'second']);
    assert.equal(result.scheduleSlots[0].assignedQueueItemId, '');
    assert.equal(remoteAttempts, 0);
    await assert.rejects(service.mutateScheduledContent({ ...request, id: '' }), /Invalid queue item/);
    await assert.rejects(service.mutateScheduledContent({ ...request, updates: { ...request.updates, assignedSlotId: '' } }), /requires a selected schedule slot/);
  });
});
