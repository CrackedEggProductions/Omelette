class CommentGenerator {
  constructor() {
    this.fields = [];
    this.nextFieldId = 1;
  }

  hydrate(schema = []) {
    this.fields = [];
    this.nextFieldId = 1;
    const entries = Array.isArray(schema) ? schema : [];
    entries.forEach((field) => {
      const added = this.addField(field.name || `Field ${this.nextFieldId}`, Array.isArray(field.entries) ? field.entries : []);
      if (typeof field.id === 'number') {
        added.id = field.id;
        this.nextFieldId = Math.max(this.nextFieldId, field.id + 1);
      }
    });
  }

  snapshot() {
    return this.fields.map((field) => ({
      id: field.id,
      name: field.name,
      entries: field.entries.slice()
    }));
  }

  randomComment(fieldId) {
    let targetField = null;
    if (typeof fieldId === 'number') {
      targetField = this.fields.find((entry) => entry.id === fieldId);
    }
    if (!targetField) {
      targetField = this.fields[0];
    }
    if (!targetField || targetField.entries.length === 0) {
      return '';
    }
    const randomIndex = Math.floor(Math.random() * targetField.entries.length);
    return targetField.entries[randomIndex];
  }

  addField(name, entries = []) {
    const field = {
      id: this.nextFieldId++,
      name,
      entries: Array.isArray(entries) ? entries.slice() : []
    };
    this.fields.push(field);
    return field;
  }

  updateField(fieldId, updates) {
    const field = this.fields.find(entry => entry.id === fieldId);
    if (!field) {
      return null;
    }
    Object.assign(field, updates);
    return field;
  }

  addEntry(fieldId, entry) {
    const field = this.fields.find(entryDef => entryDef.id === fieldId);
    if (!field) {
      return null;
    }
    field.entries.push(entry);
    return entry;
  }

  removeEntry(fieldId, entryIndex) {
    const field = this.fields.find(entryDef => entryDef.id === fieldId);
    if (!field || entryIndex < 0 || entryIndex >= field.entries.length) {
      return false;
    }
    field.entries.splice(entryIndex, 1);
    return true;
  }

  getSchema() {
    return this.fields.slice();
  }

  seedBucket(fieldId, bucketValues = []) {
    const field = this.fields.find(entry => entry.id === fieldId);
    if (!field) {
      return null;
    }
    field.entries = field.entries.concat(bucketValues);
    return field.entries;
  }
}

module.exports = CommentGenerator;
