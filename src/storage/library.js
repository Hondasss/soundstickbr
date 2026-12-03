import fs from 'node:fs';
import path from 'node:path';
import { LIBRARY_DIR, ensureDataDirs, truncateText } from '../config.js';
import { buildWhatsAppExif, injectExifIntoWebp, parseEmojiList } from '../media/webp.js';

function safeId(id) {
  const clean = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!clean) throw new Error('ID de sticker inválido');
  return clean;
}

export class StickerLibrary {
  constructor(baseDir = LIBRARY_DIR) {
    this.baseDir = baseDir;
    ensureDataDirs();
    fs.mkdirSync(this.baseDir, { recursive: true });
  }

  _itemDir(id) {
    return path.join(this.baseDir, safeId(id));
  }

  saveFromBuild(buildResult) {
    const id = safeId(buildResult.id);
    const dir = this._itemDir(id);
    fs.mkdirSync(dir, { recursive: true });

    const destWebp = path.join(dir, 'sticker.webp');
    const destOgg = path.join(dir, 'audio.ogg');
    const metaPath = path.join(dir, 'meta.json');

    if (path.resolve(buildResult.webpPath) !== path.resolve(destWebp)) {
      fs.copyFileSync(buildResult.webpPath, destWebp);
    }
    if (path.resolve(buildResult.oggPath) !== path.resolve(destOgg)) {
      fs.copyFileSync(buildResult.oggPath, destOgg);
    }

    const meta = {
      id,
      createdAt: Date.now(),
      title: buildResult.title || id,
      packName: buildResult.packName || '',
      publisher: buildResult.publisher || '',
      emoji: buildResult.emoji || '🔊',
      emojis: buildResult.emojis || [buildResult.emoji || '🔊'],
      visual: buildResult.visual,
      audio: buildResult.audio,
      verified: buildResult.verified
    };

    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
    return {
      ...meta,
      webpPath: destWebp,
      oggPath: destOgg
    };
  }

  get(id) {
    const dir = this._itemDir(id);
    const metaPath = path.join(dir, 'meta.json');
    const webpPath = path.join(dir, 'sticker.webp');
    const oggPath = path.join(dir, 'audio.ogg');
    if (!fs.existsSync(metaPath) || !fs.existsSync(webpPath) || !fs.existsSync(oggPath)) {
      return null;
    }
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      return {
        ...meta,
        webpPath,
        oggPath
      };
    } catch {
      return null;
    }
  }

  list() {
    if (!fs.existsSync(this.baseDir)) return [];
    const items = [];
    for (const entry of fs.readdirSync(this.baseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const item = this.get(entry.name);
      if (item) {
        const { webpPath, oggPath, ...pub } = item;
        items.push(pub);
      }
    }
    items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return items;
  }

  updateMeta(id, { title, packName, publisher, emoji } = {}) {
    const item = this.get(id);
    if (!item) return null;

    const next = {
      ...item,
      title: title !== undefined ? truncateText(title, 80) || item.title : item.title,
      packName: packName !== undefined ? truncateText(packName, 64) : item.packName,
      publisher: publisher !== undefined ? truncateText(publisher, 64) : item.publisher,
      emojis: emoji !== undefined ? parseEmojiList(truncateText(emoji, 12)) : item.emojis || [item.emoji || '🔊']
    };
    next.emoji = next.emojis[0] || '🔊';

    // Re-etiquetar el EXIF del WebP sin recodificar la animación
    const exif = buildWhatsAppExif({
      packName: next.packName,
      publisher: next.publisher,
      emojis: next.emojis,
      soundSha256: next.audio?.sha256Base64 || null
    });
    const updatedWebp = injectExifIntoWebp(fs.readFileSync(item.webpPath), exif);
    fs.writeFileSync(item.webpPath, updatedWebp);
    next.visual = { ...next.visual, sizeBytes: updatedWebp.length };

    const { webpPath, oggPath, ...toSave } = next;
    fs.writeFileSync(path.join(this._itemDir(id), 'meta.json'), JSON.stringify(toSave, null, 2), 'utf8');
    return toSave;
  }

  delete(id) {
    const dir = this._itemDir(id);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }
}
