const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const serviceModulePath = path.resolve(__dirname, '../src/backend/service.js');
const stateStoreModulePath = path.resolve(__dirname, '../src/backend/state-store.js');

function clearModules() {
  delete require.cache[require.resolve(serviceModulePath)];
  delete require.cache[require.resolve(stateStoreModulePath)];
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
