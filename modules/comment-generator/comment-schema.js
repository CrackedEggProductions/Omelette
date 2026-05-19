class CommentGenerator {
  constructor() {
    this.buckets = [];
    this.nextBucketId = 1;
  }

  hydrate(schema = []) {
    this.buckets = [];
    this.nextBucketId = 1;
    const buckets = Array.isArray(schema?.fields) ? schema.fields : Array.isArray(schema) ? schema : [];
    buckets.forEach((bucket, index) => {
      const added = this.addBucket(bucket?.name || `Bucket ${index + 1}`, {
        includeProbability: bucket?.alwaysInclude ? 100 : bucket?.includeProbability,
        alwaysInclude: Boolean(bucket?.alwaysInclude)
      });
      if (typeof bucket?.id === 'number') {
        added.id = bucket.id;
        this.nextBucketId = Math.max(this.nextBucketId, bucket.id + 1);
      }
      const sourceEntries = Array.isArray(bucket?.entries) ? bucket.entries : [];
      sourceEntries.forEach((entry, entryIndex) => {
        if (typeof entry === 'string') {
          this.addEntry(added.id, {
            label: `Entry ${entryIndex + 1}`,
            text: entry
          });
          return;
        }
        const created = this.addEntry(added.id, {
          label: entry?.label || `Entry ${entryIndex + 1}`,
          text: entry?.text || ''
        });
        if (typeof entry?.id === 'number') {
          created.id = entry.id;
        }
      });
      this._resequenceEntries(added);
    });
  }

  snapshot() {
    return this.buckets.map((bucket) => ({
      id: bucket.id,
      name: bucket.name,
      alwaysInclude: Boolean(bucket.alwaysInclude),
      includeProbability: Number(bucket.includeProbability) || 0,
      entries: bucket.entries.map((entry) => ({
        id: entry.id,
        label: entry.label,
        text: entry.text
      }))
    }));
  }

  randomComment() {
    const segments = this.buckets.map((bucket) => this.randomEntryFromBucket(bucket)).filter(Boolean);
    return segments.join('\r\n\r\n');
  }

  randomEntryFromBucket(bucket) {
    if (!bucket || !Array.isArray(bucket.entries) || bucket.entries.length === 0) {
      return '';
    }
    const includeProbability = bucket.alwaysInclude ? 100 : Math.max(0, Math.min(100, Number(bucket.includeProbability) || 0));
    if (includeProbability <= 0) {
      return '';
    }
    if (!bucket.alwaysInclude && Math.random() * 100 >= includeProbability) {
      return '';
    }
    const candidates = bucket.entries.filter((entry) => String(entry.text || '').trim());
    if (!candidates.length) {
      return '';
    }
    const randomIndex = Math.floor(Math.random() * candidates.length);
    return candidates[randomIndex].text.trim();
  }

  addBucket(name, options = {}) {
    const bucket = {
      id: this.nextBucketId++,
      name: String(name || `Bucket ${this.buckets.length + 1}`).trim() || `Bucket ${this.buckets.length + 1}`,
      alwaysInclude: Boolean(options?.alwaysInclude),
      includeProbability: this._normalizeProbability(options?.alwaysInclude ? 100 : options?.includeProbability),
      entries: []
    };
    this.buckets.push(bucket);
    return bucket;
  }

  updateBucket(bucketId, updates = {}) {
    const bucket = this.buckets.find((entry) => entry.id === Number(bucketId));
    if (!bucket) {
      return null;
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'name')) {
      bucket.name = String(updates.name || '').trim() || bucket.name;
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'alwaysInclude')) {
      bucket.alwaysInclude = Boolean(updates.alwaysInclude);
      if (bucket.alwaysInclude) {
        bucket.includeProbability = 100;
      }
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'includeProbability')) {
      bucket.includeProbability = this._normalizeProbability(updates.includeProbability);
      if (bucket.includeProbability !== 100) {
        bucket.alwaysInclude = false;
      }
    }
    return bucket;
  }

  removeBucket(bucketId) {
    const index = this.buckets.findIndex((entry) => entry.id === Number(bucketId));
    if (index < 0) {
      return false;
    }
    this.buckets.splice(index, 1);
    this._resequenceBuckets();
    return true;
  }

  moveBucket(bucketId, direction = 0) {
    const index = this.buckets.findIndex((entry) => entry.id === Number(bucketId));
    const targetIndex = index + Number(direction || 0);
    if (index < 0 || targetIndex < 0 || targetIndex >= this.buckets.length) {
      return null;
    }
    const reordered = this.buckets.slice();
    const [moved] = reordered.splice(index, 1);
    reordered.splice(targetIndex, 0, moved);
    this.buckets = reordered;
    this._resequenceBuckets();
    return moved;
  }

  addEntry(bucketId, entry = {}) {
    const bucket = this.buckets.find((candidate) => candidate.id === Number(bucketId));
    if (!bucket) {
      return null;
    }
    const nextId = this._nextEntryId(bucket);
    const created = {
      id: nextId,
      label: String(entry?.label || `Entry ${bucket.entries.length + 1}`).trim() || `Entry ${bucket.entries.length + 1}`,
      text: String(entry?.text || '')
    };
    bucket.entries.push(created);
    this._resequenceEntries(bucket);
    return created;
  }

  updateEntry(bucketId, entryId, updates = {}) {
    const bucket = this.buckets.find((candidate) => candidate.id === Number(bucketId));
    if (!bucket) {
      return null;
    }
    const entry = bucket.entries.find((candidate) => candidate.id === Number(entryId));
    if (!entry) {
      return null;
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'label')) {
      entry.label = String(updates.label || '').trim() || entry.label;
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'text')) {
      entry.text = String(updates.text || '');
    }
    return entry;
  }

  removeEntry(bucketId, entryId) {
    const bucket = this.buckets.find((candidate) => candidate.id === Number(bucketId));
    if (!bucket) {
      return false;
    }
    const index = bucket.entries.findIndex((entry) => entry.id === Number(entryId));
    if (index < 0) {
      return false;
    }
    bucket.entries.splice(index, 1);
    this._resequenceEntries(bucket);
    return true;
  }

  _normalizeProbability(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
      return 100;
    }
    return Math.max(0, Math.min(100, Math.round(numeric)));
  }

  _nextEntryId(bucket) {
    return bucket.entries.reduce((maxId, entry) => Math.max(maxId, Number(entry.id) || 0), 0) + 1;
  }

  _resequenceBuckets() {
    this.buckets.forEach((bucket, index) => {
      if (!String(bucket.name || '').trim() || /^Bucket \d+$/i.test(bucket.name)) {
        bucket.name = `Bucket ${index + 1}`;
      }
    });
  }

  _resequenceEntries(bucket) {
    bucket.entries.forEach((entry, index) => {
      if (!String(entry.label || '').trim() || /^Entry \d+$/i.test(entry.label)) {
        entry.label = `Entry ${index + 1}`;
      }
    });
  }
}

module.exports = CommentGenerator;
