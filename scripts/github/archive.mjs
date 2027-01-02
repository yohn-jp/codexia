import assert from 'node:assert/strict';
import { lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Uint8ArrayReader, ZipReader } from '@zip.js/zip.js';

// Verified-archive ZIP reading (no GitHub access; depends on @zip.js/zip.js only): path/size/flag checks and in-memory materialization.
export const MAX_ASSET_ARCHIVE = 128 * 1024 * 1024;
export const MAX_ASSET_BYTES = 256 * 1024 * 1024;

export function validateZipEntryPath(name) {
  assert.ok(typeof name === 'string' && name.length > 0, 'Empty ZIP entry path');
  assert.ok(!name.includes('\\') && !name.includes('\0') && !name.startsWith('/') && !/^[a-z]:/iu.test(name), 'Unsafe ZIP entry path');
  const isDirectory = name.endsWith('/');
  const normalized = isDirectory ? name.slice(0, -1) : name;
  const parts = normalized.split('/');
  assert.ok(parts.length > 0 && parts.every(part => part.length > 0 && part !== '.' && part !== '..'), 'Unsafe ZIP entry path');
  return { path: parts.join('/'), isDirectory };
}

const ZIP_END_RECORD_BYTES = 22;
const ZIP_ALLOWED_FLAGS = 0x080e; // Deflate level, data descriptor and UTF-8.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function validateExtraFields(fields) {
  assert.ok(!fields?.has(0x0001), 'ZIP64 archives are not supported');
  // PKWARE Unix may carry link targets or device numbers after the timestamps
  // and IDs. ASi Unix can carry a separate file mode and link target.
  assert.ok((fields?.get(0x000d)?.data.length ?? 0) <= 12 && !fields?.has(0x756e), 'ZIP links and special files are not allowed');
}

function registerZipPath(paths, pathname, isDirectory) {
  const parts = pathname.split('/');
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    const leaf = index === parts.length - 1;
    const directory = !leaf || isDirectory;
    const key = part.normalize('NFC').toLowerCase().toUpperCase().normalize('NFC');
    let node = paths.get(key);
    if (node) {
      assert.ok(node.part === part, 'ZIP normalized path collision');
      assert.ok(!leaf || !node.explicit, 'Duplicate ZIP entry path');
      assert.ok(node.children && directory, 'ZIP file path is a parent of another entry');
    } else {
      node = { part, children: directory ? new Map() : null, explicit: false };
      paths.set(key, node);
    }
    if (leaf) node.explicit = true;
    paths = node.children;
  }
}

export async function withArtifactZip(bytes, { maxArchive, maxUncompressed, maxEntries }, consume) {
  assert.ok(
    Buffer.isBuffer(bytes) && bytes.length >= ZIP_END_RECORD_BYTES && bytes.length <= maxArchive,
    'Invalid or oversized ZIP archive',
  );
  assert.ok(Number.isSafeInteger(maxUncompressed) && maxUncompressed > 0, 'Invalid ZIP extraction limit');
  const reader = new ZipReader(new Uint8ArrayReader(bytes), {
    strictness: 'strict',
    filenameValidation: 'strict',
    checkOverlappingEntry: true,
    checkCrc32: true,
    useWebWorkers: false,
  });
  try {
    const entries = [];
    const paths = new Map();
    let declaredTotal = 0;
    for await (const entry of reader.getEntriesGenerator()) {
      assert.ok(entries.length < maxEntries, 'Invalid ZIP entry count');
      assert.equal(entry.diskNumberStart, 0, 'Multi-disk ZIP not supported');
      assert.ok(!entry.zip64, 'ZIP64 archives are not supported');
      assert.ok(
        !entry.encrypted && (entry.rawBitFlag & ~ZIP_ALLOWED_FLAGS) === 0 && [0, 8].includes(entry.compressionMethod),
        'Unsupported ZIP entry encoding',
      );
      validateExtraFields(entry.extraField);
      const name = utf8.decode(entry.rawFilename);
      const { path: pathname, isDirectory } = validateZipEntryPath(name);
      assert.ok(entry.filename === name, 'ZIP filename metadata mismatch');
      const fileType = (entry.externalFileAttributes >>> 16) & 0o170000;
      assert.ok(!entry.symlink && [0, 0o100000, 0o040000].includes(fileType), 'ZIP symlinks and special files are not allowed');
      assert.equal(entry.directory, isDirectory, 'ZIP directory metadata mismatch');
      if (fileType === 0o100000) assert.ok(!isDirectory, 'ZIP file metadata mismatch');
      if (isDirectory) {
        assert.equal(entry.uncompressedSize, 0, 'ZIP directory entry contains data');
        assert.equal(entry.compressedSize, 0, 'ZIP directory entry contains compressed data');
      }
      assert.ok(entry.compressedSize <= maxArchive, 'ZIP compressed entry exceeds configured limit');
      declaredTotal += entry.uncompressedSize;
      assert.ok(declaredTotal <= maxUncompressed, 'ZIP expands beyond configured limit');

      registerZipPath(paths, pathname, isDirectory);
      entries.push({ entry, pathname, isDirectory });
    }
    assert.ok(entries.length > 0, 'Invalid ZIP entry count');
    // The library exposes the central directory bounds. A ZIP64 end record adds
    // data between that directory and the classic end record.
    const endOffset = bytes.length - ZIP_END_RECORD_BYTES - reader.comment.length;
    assert.equal(
      reader.directoryOffset + reader.directoryLength,
      endOffset,
      'Invalid ZIP central directory bounds or unsupported ZIP64 archive',
    );
    // zip.js accepts these fields on a single reader without enforcing that
    // the central directory and all entries belong to that one disk.
    assert.equal(bytes.readUInt16LE(endOffset + 6), 0, 'Multi-disk ZIP not supported');
    assert.equal(bytes.readUInt16LE(endOffset + 8), entries.length, 'ZIP entry count mismatch');
    assert.ok(!reader.digitalSignature, 'Unsupported ZIP central directory signature');

    for (const { entry } of entries) {
      await entry.getData(undefined, { checkOverlappingEntryOnly: true });
      const local = entry.localDirectory;
      validateExtraFields(local.extraField);
      assert.ok(!local.dataDescriptor?.zip64, 'ZIP64 archives are not supported');
      assert.ok(!entry.warnings.length, 'Malformed ZIP local header');
      assert.equal(local.rawBitFlag, entry.rawBitFlag, 'ZIP flags mismatch');
      if (entry.bitFlag.dataDescriptor) {
        assert.ok(local.dataDescriptor, 'ZIP data descriptor is missing');
        const descriptorBytes = local.dataDescriptor.signature ? 16 : 12;
        assert.ok(
          local.dataOffset + entry.compressedSize + descriptorBytes <= reader.directoryOffset,
          'ZIP data descriptor exceeds central directory',
        );
      } else {
        assert.equal(local.compressedSize, entry.compressedSize, 'ZIP compressed size mismatch');
        assert.equal(local.uncompressedSize, entry.uncompressedSize, 'ZIP uncompressed size mismatch');
        assert.equal(local.crc32, entry.crc32, 'ZIP local CRC mismatch');
      }
    }

    let expanded = 0;
    async function readEntry(entry, limit, write) {
      assert.ok(entry.uncompressedSize <= limit, 'ZIP entry exceeds configured limit');
      let size = 0;
      await entry.getData(
        new WritableStream({
          async write(chunk) {
            size += chunk.byteLength;
            expanded += chunk.byteLength;
            assert.ok(size <= limit && expanded <= maxUncompressed, 'ZIP expands beyond configured limit');
            await write?.(chunk);
          },
        }),
      );
      assert.equal(size, entry.uncompressedSize, 'ZIP uncompressed size mismatch');
    }

    return await consume(entries, readEntry);
  } finally {
    await reader.close();
  }
}

/** All entries are verified even when a caller retains only one file. */
export async function readArtifactFiles(bytes, { onlyPath } = {}) {
  return withArtifactZip(
    bytes,
    { maxArchive: MAX_ASSET_ARCHIVE, maxUncompressed: MAX_ASSET_BYTES, maxEntries: 9_999 },
    async (entries, readEntry) => {
      const files = new Map();
      for (const { entry, pathname, isDirectory } of entries) {
        if (isDirectory || (onlyPath !== undefined && pathname !== onlyPath)) {
          await readEntry(entry, isDirectory ? 0 : MAX_ASSET_BYTES);
        } else {
          const chunks = [];
          await readEntry(entry, MAX_ASSET_BYTES, chunk => chunks.push(chunk));
          files.set(pathname, Buffer.concat(chunks));
        }
      }
      assert.ok(
        entries.some(({ isDirectory }) => !isDirectory),
        'ZIP archive contains no files',
      );
      return files;
    },
  );
}

/**
 * Extracts a verified asset archive without trusting archive paths or link metadata.
 * The caller must verify the complete archive digest before calling this function.
 * @param {Buffer} bytes
 * @param {string} destination
 * @param {{maxArchive?:number,maxUncompressed?:number}} limits
 */
export async function extractArtifactFiles(bytes, destination, { maxArchive = MAX_ASSET_ARCHIVE, maxUncompressed = MAX_ASSET_BYTES } = {}) {
  return withArtifactZip(bytes, { maxArchive, maxUncompressed, maxEntries: 9_999 }, async (entries, readEntry) => {
    assert.ok(
      entries.some(entry => !entry.isDirectory),
      'ZIP archive contains no files',
    );
    const target = path.resolve(destination);
    await mkdir(target, { recursive: true });
    const targetInfo = await lstat(target);
    assert.ok(targetInfo.isDirectory() && !targetInfo.isSymbolicLink(), 'ZIP extraction destination must be a real directory');
    assert.equal((await readdir(target)).length, 0, 'ZIP extraction destination must be empty');

    const written = [];
    for (const { entry, pathname, isDirectory } of entries) {
      const filename = path.join(target, ...pathname.split('/'));
      if (isDirectory) {
        await readEntry(entry, 0);
        await mkdir(filename, { recursive: true });
      } else {
        await mkdir(path.dirname(filename), { recursive: true });
        const file = await open(filename, 'wx', 0o644);
        try {
          try {
            await readEntry(entry, maxUncompressed, chunk => file.writeFile(chunk));
          } finally {
            await file.close();
          }
        } catch (error) {
          await unlink(filename);
          throw error;
        }
        written.push(pathname);
      }
    }
    return written;
  });
}
