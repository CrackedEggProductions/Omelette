function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' }
  });
}

function decode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}

function route(kind, postJobId, scheduleRevision, mediaIndex) {
  const parsed = {
    kind,
    postJobId: decode(postJobId),
    scheduleRevision: Number(scheduleRevision)
  };
  if (!parsed.postJobId || !Number.isInteger(parsed.scheduleRevision) || parsed.scheduleRevision < 1) return null;
  if (mediaIndex !== undefined) {
    parsed.mediaIndex = Number(mediaIndex);
    if (!Number.isInteger(parsed.mediaIndex) || parsed.mediaIndex < 0) return null;
  }
  return parsed;
}

export function matchPostRoute(pathname) {
  const media = String(pathname || '').match(/^\/omelette\/post-jobs\/([^/]+)\/revisions\/(\d+)\/media\/(\d+)$/);
  if (media) return route('media', media[1], media[2], media[3]);
  const arm = String(pathname || '').match(/^\/omelette\/post-jobs\/([^/]+)\/revisions\/(\d+)\/arm$/);
  if (arm) return route('arm', arm[1], arm[2]);
  const cancel = String(pathname || '').match(/^\/omelette\/post-jobs\/([^/]+)\/revisions\/(\d+)\/cancel$/);
  if (cancel) return route('cancel', cancel[1], cancel[2]);
  const revision = String(pathname || '').match(/^\/omelette\/post-jobs\/([^/]+)\/revisions\/(\d+)$/);
  return revision ? route('revision', revision[1], revision[2]) : null;
}

export async function handlePostRoute(request, connectionId, matched, api) {
  if (!matched) return json({ ok: false, message: 'Not found.' }, 404);
  if (matched.kind === 'revision') {
    if (request.method === 'GET') {
      const job = await api.get(connectionId, matched.postJobId, matched.scheduleRevision);
      return job ? json({ ok: true, job }) : json({ ok: false, code: 'not-found', message: 'Post job was not found.' }, 404);
    }
    if (request.method !== 'PUT') return json({ ok: false, message: 'Method not allowed.' }, 405);
    const payload = await request.json().catch(() => null);
    if (!payload || typeof payload !== 'object') return json({ ok: false, message: 'A JSON post-job payload is required.' }, 400);
    const job = await api.putRevision(connectionId, matched.postJobId, matched.scheduleRevision, payload);
    return json({ ok: true, job });
  }
  if (matched.kind === 'media') {
    if (request.method !== 'PUT') return json({ ok: false, message: 'Method not allowed.' }, 405);
    const byteSize = Number(request.headers.get('x-omelette-byte-size'));
    const sha256 = String(request.headers.get('x-omelette-sha256') || '').trim();
    const mimeType = String(request.headers.get('content-type') || '').split(';')[0].trim();
    if (!Number.isInteger(byteSize) || byteSize < 0 || !sha256 || !mimeType) {
      return json({ ok: false, message: 'Media type, byte size, and SHA-256 headers are required.' }, 400);
    }
    const media = await api.putMedia(
      connectionId,
      matched.postJobId,
      matched.scheduleRevision,
      matched.mediaIndex,
      { body: new Uint8Array(await request.arrayBuffer()), mimeType, byteSize, sha256 }
    );
    return json({ ok: true, media });
  }
  if (request.method !== 'POST') return json({ ok: false, message: 'Method not allowed.' }, 405);
  const job = matched.kind === 'cancel'
    ? await api.cancel(connectionId, matched.postJobId, matched.scheduleRevision)
    : await api.arm(connectionId, matched.postJobId, matched.scheduleRevision);
  return json({ ok: true, job });
}
