import compression from 'compression';
import cors from 'cors';
import dotenv from 'dotenv';
import express from 'express';
import helmet from 'helmet';
import morgan from 'morgan';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { google } from 'googleapis';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const launcherRoot = path.join(projectRoot, 'launcher');
const filesRoot = path.join(launcherRoot, 'files');
const instancesRoot = path.join(filesRoot, 'instances');
const metadataPath = path.join(launcherRoot, 'config', 'instances.json');

const metadataCache = {
  mtimeMs: 0,
  data: {}
};

const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';
const basePath = normalizeBasePath(process.env.BASE_PATH);
const driveContext = createDriveContext();
const isDriveBackend = Boolean(driveContext);
const driveDownloadRoute =
  basePath === ''
    ? '/launcher/files/download'
    : `${basePath}/launcher/files/download`;

const app = express();

configureTrustProxy(app, process.env.TRUST_PROXY);

app.disable('x-powered-by');

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' }
  })
);
app.use(
  cors({
    origin: parseCorsOrigin(process.env.CORS_ORIGIN)
  })
);
app.use(compression());
app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));

const router = express.Router();

router.get('/healthz', (req, res) => {
  res.json({ status: 'ok' });
});

function setNoStore(res) {
  if (!res || typeof res.set !== 'function') return;
  res.set('Cache-Control', 'no-store, must-revalidate');
}

router.get(
  ['/launcher/files', '/launcher/files/index.php'],
  async (req, res, next) => {
    try {
      const instanceParamRaw = Array.isArray(req.query.instance)
        ? req.query.instance[0]
        : req.query.instance;
      const instanceParam =
        typeof instanceParamRaw === 'string' && instanceParamRaw.trim()
          ? decodeURIComponent(instanceParamRaw.trim())
          : 'null';

      if (instanceParam === '/' || instanceParam.startsWith('.')) {
        setNoStore(res);
        return res.json([]);
      }

      const hasInstances = isDriveBackend
        ? await driveHasInstances()
        : await pathExists(instancesRoot);

      if (!hasInstances) {
        const listing = await buildFileListing('.', req);
        setNoStore(res);
        return res.json(listing);
      }

      if (instanceParam === 'null') {
        const instances = await buildInstanceList(req);
        setNoStore(res);
        return res.json(instances);
      }

      const safeInstance = sanitizeInstanceName(instanceParam);

      if (!safeInstance) {
        setNoStore(res);
        return res.json([]);
      }

      const listing = await buildFileListing(
        path.posix.join('instances', safeInstance),
        req
      );
      setNoStore(res);
      return res.json(listing);
    } catch (error) {
      next(error);
    }
  }
);

if (isDriveBackend) {
  router.get('/launcher/files/download', async (req, res, next) => {
    try {
      const fileId = getFirstQueryValue(req.query.id);

      if (!fileId) {
        return res.status(400).json({ error: 'Missing file id' });
      }

      const requestedPath = getFirstQueryValue(req.query.path);

      await streamDriveFileResponse({
        fileId,
        requestedPath,
        res,
        next
      });
    } catch (error) {
      next(error);
    }
  });
}

app.use(basePath === '' ? '/' : basePath, router);

const launcherMountPath =
  basePath === '' ? '/launcher' : `${basePath}/launcher`;

app.use(
  launcherMountPath,
  express.static(launcherRoot, {
    index: false,
    fallthrough: true,
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.json')) {
        setNoStore(res);
        res.type('application/json');
      }
    }
  })
);

app.use((req, res) => {
  res.status(404).json({ error: 'Not Found' });
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Internal Server Error' });
});

const port = Number.parseInt(process.env.PORT ?? '3000', 10);
const host = process.env.HOST ?? '0.0.0.0';

app.listen(port, host, () => {
  console.log(`Voxelite API listening on ${host}:${port}`);
});

function configureTrustProxy(expressApp, value) {
  if (typeof value !== 'string' || value.length === 0) {
    return;
  }

  const normalized = value.toLowerCase();

  if (normalized === 'true') {
    expressApp.set('trust proxy', 1);
    return;
  }

  if (normalized === 'false') {
    expressApp.set('trust proxy', false);
    return;
  }

  const numeric = Number.parseInt(value, 10);

  if (!Number.isNaN(numeric)) {
    expressApp.set('trust proxy', numeric);
  }

  expressApp.set('trust proxy', value);
}

function parseCorsOrigin(value) {
  if (!value || value === '*') {
    return '*';
  }

  const entries = value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (entries.length === 0) {
    return '*';
  }

  if (entries.length === 1) {
    return entries[0];
  }

  return entries;
}

async function buildInstanceList(req) {
  if (isDriveBackend) {
    return buildDriveInstanceList(req);
  }

  return buildLocalInstanceList(req);
}

async function buildDriveInstanceList(req) {
  if (!(await driveHasInstances())) {
    return [];
  }

  const metadata = loadInstanceMetadata();
  const baseUrl = buildBaseUrl(req);
  const folderId = await resolveDriveInstancesFolderId();

  if (!folderId) {
    return [];
  }

  const children = await listDriveChildren(folderId);
  const list = [];

  for (const entry of children) {
    if (!entry || entry.mimeType !== DRIVE_FOLDER_MIME) {
      continue;
    }

    if (!isUsableEntryName(entry.name)) {
      continue;
    }

    const name = entry.name;
    const meta = metadata[name] ?? {};
    list.push({
      name,
      url: `${baseUrl}?instance=${encodeURIComponent(name)}`,
      ...meta
    });
  }

  return list.sort((a, b) => a.name.localeCompare(b.name));
}

async function buildLocalInstanceList(req) {
  const metadata = loadInstanceMetadata();
  const hasInstancesDir = await pathExists(instancesRoot);

  if (!hasInstancesDir) {
    return [];
  }

  const dirEntries = await fsPromises.readdir(instancesRoot, {
    withFileTypes: true
  });

  const baseUrl = buildBaseUrl(req);
  const list = [];

  for (const dirent of dirEntries) {
    if (!dirent.isDirectory()) {
      continue;
    }

    if (!isUsableEntryName(dirent.name)) {
      continue;
    }

    const name = dirent.name;
    const meta = metadata[name] ?? {};
    list.push({
      name,
      url: `${baseUrl}?instance=${encodeURIComponent(name)}`,
      ...meta
    });
  }

  return list.sort((a, b) => a.name.localeCompare(b.name));
}

async function buildLocalFileListing(relativeDir, req) {
  const safeDir = sanitizeRelativeDir(relativeDir);
  const absoluteDir = path.resolve(filesRoot, safeDir);

  if (!absoluteDir.startsWith(path.resolve(filesRoot))) {
    return [];
  }

  if (!(await pathExists(absoluteDir))) {
    return [];
  }

  const files = await scanAllFiles(absoluteDir);
  const origin = buildOrigin(req);
  const basePath = buildStaticBasePath(safeDir);
  const items = [];

  for (const fileEntry of files) {
    const absoluteFile = path.join(
      absoluteDir,
      fileEntry.split('/').join(path.sep)
    );
    const stats = await fsPromises.stat(absoluteFile);

    if (!stats.isFile()) {
      continue;
    }

    const hash = await sha1File(absoluteFile);
    const url = `${origin}${basePath}/${fileEntry}`;

    items.push({
      url,
      size: stats.size,
      hash,
      hashAlgorithm: 'sha1',
      path: fileEntry
    });
  }

  items.sort((a, b) => a.path.localeCompare(b.path));
  return items;
}

async function buildFileListing(relativeDir, req) {
  if (isDriveBackend) {
    return buildDriveFileListing(relativeDir, req);
  }

  return buildLocalFileListing(relativeDir, req);
}

async function buildDriveFileListing(relativeDir, req) {
  if (!driveContext) {
    return [];
  }

  const safeDir = sanitizeRelativeDir(relativeDir);
  const folderId = await resolveDriveFolderId(safeDir);

  if (!folderId) {
    return [];
  }

  const files = await scanDriveFiles(folderId);
  const origin = buildOrigin(req);
  const items = [];

  for (const entry of files) {
    const queryPath =
      safeDir === '.' || safeDir === ''
        ? entry.path
        : `${safeDir}/${entry.path}`;
    const url = `${origin}${driveDownloadRoute}?id=${encodeURIComponent(
      entry.id
    )}&path=${encodeURIComponent(queryPath)}`;

    const hash = entry.sha1Checksum ?? entry.md5Checksum ?? null;
    const hashAlgorithm = entry.sha1Checksum
      ? 'sha1'
      : entry.md5Checksum
      ? 'md5'
      : null;

    items.push({
      url,
      size: entry.size,
      hash,
      hashAlgorithm,
      path: entry.path
    });
  }

  items.sort((a, b) => a.path.localeCompare(b.path));
  return items;
}

function sanitizeInstanceName(value) {
  if (typeof value !== 'string') {
    return '';
  }

  const trimmed = value.trim();

  if (!trimmed) {
    return '';
  }

  if (
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\')
  ) {
    return '';
  }

  return trimmed;
}

function sanitizeRelativeDir(value) {
  if (value === '.' || value === '') {
    return '.';
  }

  const normalized = value
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');

  if (!normalized || normalized === '.') {
    return '.';
  }

  const segments = normalized.split('/');

  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      return '.';
    }
  }

  return normalized;
}

function normalizeBasePath(value) {
  if (!value || value === '/') {
    return '';
  }

  let normalized = value.trim();

  if (normalized.length === 0) {
    return '';
  }

  if (!normalized.startsWith('/')) {
    normalized = `/${normalized}`;
  }

  normalized = normalized.replace(/\/+$/u, '');

  if (normalized === '') {
    return '';
  }

  return normalized;
}

async function scanAllFiles(directory, prefix = '') {
  const dirEntries = await fsPromises.readdir(directory, {
    withFileTypes: true
  });

  const files = [];

  for (const dirent of dirEntries) {
    if (dirent.name.startsWith('.')) {
      continue;
    }

    const relativePath = prefix ? `${prefix}/${dirent.name}` : dirent.name;
    const absolutePath = path.join(directory, dirent.name);

    if (dirent.isDirectory()) {
      if (dirent.name === 'php') {
        continue;
      }

      const nested = await scanAllFiles(absolutePath, relativePath);
      files.push(...nested);
    } else {
      files.push(relativePath);
    }
  }

  files.sort((a, b) => a.localeCompare(b));
  return files;
}

function loadInstanceMetadata() {
  try {
    const stats = fs.statSync(metadataPath);

    if (metadataCache.mtimeMs !== stats.mtimeMs) {
      const raw = fs.readFileSync(metadataPath, 'utf8');
      metadataCache.data = JSON.parse(raw);
      metadataCache.mtimeMs = stats.mtimeMs;
    }
  } catch (error) {
    metadataCache.data = {};
    metadataCache.mtimeMs = 0;
  }

  return metadataCache.data;
}

async function pathExists(target) {
  try {
    await fsPromises.access(target, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function buildOrigin(req) {
  const forwardedProto = req.headers['x-forwarded-proto'];
  const protocol = Array.isArray(forwardedProto)
    ? forwardedProto[0]
    : typeof forwardedProto === 'string'
    ? forwardedProto.split(',')[0]
    : req.secure
    ? 'https'
    : 'http';
  const hostHeader = req.get('host') ?? req.hostname ?? 'localhost';

  return `${protocol}://${hostHeader}`;
}

function buildBaseUrl(req) {
  const origin = buildOrigin(req);
  const requestPath = req.originalUrl.split('?')[0];
  const normalizedPath = requestPath.endsWith('/')
    ? requestPath.slice(0, -1)
    : requestPath;

  return `${origin}${normalizedPath}`;
}

function buildStaticBasePath(relativeDir) {
  const segments = [''];

  if (basePath !== '') {
    segments.push(...basePath.slice(1).split('/'));
  }

  segments.push('launcher', 'files');

  if (relativeDir !== '.' && relativeDir.length > 0) {
    segments.push(...relativeDir.split('/'));
  }

  return segments.join('/');
}

function sha1File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha1');
    const stream = fs.createReadStream(filePath);

    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function driveHasInstances() {
  if (!driveContext) {
    return false;
  }

  const folderId = await resolveDriveInstancesFolderId();
  return Boolean(folderId);
}

async function resolveDriveFolderId(relativeDir) {
  if (!driveContext) {
    return null;
  }

  const baseFolderId = await resolveDriveFilesBaseFolderId();

  if (!baseFolderId) {
    return null;
  }

  if (relativeDir === '.' || relativeDir === '') {
    return baseFolderId;
  }

  const segments = relativeDir.split('/').filter(Boolean);
  let currentFolderId = baseFolderId;

  for (const segment of segments) {
    if (segment === 'instances') {
      const instancesFolderId = await resolveDriveInstancesFolderId();

      if (!instancesFolderId) {
        return null;
      }

      currentFolderId = instancesFolderId;
      continue;
    }

    const nextFolderId = await findDriveChildFolderByName(
      currentFolderId,
      segment
    );

    if (!nextFolderId) {
      return null;
    }

    currentFolderId = nextFolderId;
  }

  return currentFolderId;
}

async function resolveDriveFilesBaseFolderId() {
  if (!driveContext) {
    return null;
  }

  if (typeof driveContext.resolvedFilesBaseFolderId !== 'undefined') {
    return driveContext.resolvedFilesBaseFolderId;
  }

  if (!driveContext.filesBasePathSegments.length) {
    driveContext.resolvedFilesBaseFolderId = driveContext.rootFolderId;
    return driveContext.resolvedFilesBaseFolderId;
  }

  const folderId = await resolveFolderChain(
    driveContext.rootFolderId,
    driveContext.filesBasePathSegments
  );

  driveContext.resolvedFilesBaseFolderId = folderId ?? null;
  return driveContext.resolvedFilesBaseFolderId;
}

async function resolveDriveInstancesFolderId() {
  if (!driveContext) {
    return null;
  }

  if (typeof driveContext.resolvedInstancesFolderId !== 'undefined') {
    return driveContext.resolvedInstancesFolderId;
  }

  if (driveContext.explicitInstancesFolderId) {
    driveContext.resolvedInstancesFolderId =
      driveContext.explicitInstancesFolderId;
    return driveContext.resolvedInstancesFolderId;
  }

  const segments = driveContext.instancesPathSegments.length
    ? driveContext.instancesPathSegments
    : [...driveContext.filesBasePathSegments, 'instances'];

  const folderId = await resolveFolderChain(
    driveContext.rootFolderId,
    segments
  );

  driveContext.resolvedInstancesFolderId = folderId ?? null;
  return driveContext.resolvedInstancesFolderId;
}

async function findDriveChildFolderByName(parentId, name) {
  if (!driveContext) {
    return null;
  }

  const children = await listDriveChildren(parentId);

  for (const entry of children) {
    if (!entry || entry.mimeType !== DRIVE_FOLDER_MIME) {
      continue;
    }

    if (entry.name !== name) {
      continue;
    }

    return entry.id;
  }

  return null;
}

async function resolveFolderChain(startFolderId, segments) {
  if (!driveContext) {
    return null;
  }

  let currentFolderId = startFolderId;

  for (const segment of segments) {
    const nextFolderId = await findDriveChildFolderByName(
      currentFolderId,
      segment
    );

    if (!nextFolderId) {
      return null;
    }

    currentFolderId = nextFolderId;
  }

  return currentFolderId;
}

async function listDriveChildren(folderId) {
  if (!driveContext) {
    return [];
  }

  const now = Date.now();
  const cached = driveContext.cache.folderEntries.get(folderId);

  if (cached && cached.expiresAt > now) {
    return cached.entries;
  }

  const entries = [];
  let pageToken;

  do {
    const response = await driveContext.drive.files.list({
      q: `'${folderId}' in parents and trashed = false`,
      fields:
        'nextPageToken, files(id, name, mimeType, size, md5Checksum, sha1Checksum, modifiedTime)',
      orderBy: 'name_natural',
      pageSize: 1000,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true
    });

    if (Array.isArray(response.data.files)) {
      entries.push(...response.data.files);
    }

    pageToken = response.data.nextPageToken ?? null;
  } while (pageToken);

  driveContext.cache.folderEntries.set(folderId, {
    entries,
    expiresAt: now + driveContext.cacheTtlMs
  });

  return entries;
}

async function scanDriveFiles(folderId, prefix = '') {
  if (!driveContext) {
    return [];
  }

  const entries = await listDriveChildren(folderId);
  const files = [];

  for (const entry of entries) {
    if (!entry || typeof entry.name !== 'string' || entry.name.length === 0) {
      continue;
    }

    if (entry.name.startsWith('.')) {
      continue;
    }

    if (entry.mimeType === DRIVE_FOLDER_MIME) {
      if (entry.name === 'php') {
        continue;
      }

      const nestedPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
      const nested = await scanDriveFiles(entry.id, nestedPrefix);
      files.push(...nested);
      continue;
    }

    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    const sizeValue = Number(entry.size ?? 0);

    files.push({
      id: entry.id,
      path: relativePath,
      size: Number.isNaN(sizeValue) ? 0 : sizeValue,
      md5Checksum: entry.md5Checksum || null,
      sha1Checksum: entry.sha1Checksum || null,
      mimeType: entry.mimeType || 'application/octet-stream'
    });

    rememberDriveFileMetadata(entry);
  }

  return files;
}

function rememberDriveFileMetadata(entry) {
  if (!driveContext || !entry || !entry.id) {
    return;
  }

  const sizeValue = Number(entry.size ?? 0);
  const normalized = {
    id: entry.id,
    name: entry.name || 'download.bin',
    mimeType: entry.mimeType || 'application/octet-stream',
    size: Number.isNaN(sizeValue) ? 0 : sizeValue,
    md5Checksum: entry.md5Checksum || null,
    sha1Checksum: entry.sha1Checksum || null
  };

  driveContext.cache.fileMetadata.set(entry.id, {
    data: normalized,
    expiresAt: Date.now() + driveContext.cacheTtlMs
  });
}

async function getDriveFileMetadata(fileId) {
  if (!driveContext) {
    return null;
  }

  const now = Date.now();
  const cached = driveContext.cache.fileMetadata.get(fileId);

  if (cached && cached.expiresAt > now) {
    return cached.data;
  }

  const response = await driveContext.drive.files.get({
    fileId,
    fields: 'id, name, mimeType, size, md5Checksum, sha1Checksum',
    supportsAllDrives: true
  });

  const data = response.data || {};
  const sizeValue = Number(data.size ?? 0);
  const normalized = {
    id: data.id || fileId,
    name: data.name || 'download.bin',
    mimeType: data.mimeType || 'application/octet-stream',
    size: Number.isNaN(sizeValue) ? 0 : sizeValue,
    md5Checksum: data.md5Checksum || null,
    sha1Checksum: data.sha1Checksum || null
  };

  driveContext.cache.fileMetadata.set(fileId, {
    data: normalized,
    expiresAt: now + driveContext.cacheTtlMs
  });

  return normalized;
}

async function streamDriveFileResponse({ fileId, requestedPath, res, next }) {
  if (!driveContext) {
    res.status(404).json({ error: 'Not Found' });
    return;
  }

  try {
    const metadata = await getDriveFileMetadata(fileId);

    if (!metadata) {
      res.status(404).json({ error: 'File not found' });
      return;
    }

    const fileNameCandidate = requestedPath
      ? path.posix.basename(requestedPath)
      : metadata.name;
    const fileName = fileNameCandidate || 'download.bin';

    if (metadata.size > 0) {
      res.setHeader('Content-Length', metadata.size);
    }

    res.setHeader('Content-Type', metadata.mimeType);
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.setHeader(
      'Content-Disposition',
      buildContentDispositionHeader(fileName)
    );

    const driveResponse = await driveContext.drive.files.get(
      {
        fileId,
        alt: 'media',
        supportsAllDrives: true
      },
      { responseType: 'stream' }
    );

    driveResponse.data.on('error', (streamError) => {
      next(streamError);
    });

    driveResponse.data.pipe(res);
  } catch (error) {
    if (error?.code === 404) {
      res.status(404).json({ error: 'File not found' });
      return;
    }

    next(error);
  }
}

function buildContentDispositionHeader(fileName) {
  const sanitized = sanitizeDownloadName(fileName);
  const fallback = sanitized.replace(/"/g, "'");
  const encoded = encodeURIComponent(sanitized).replace(/\*/g, '%5C');
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function sanitizeDownloadName(fileName) {
  if (typeof fileName !== 'string' || fileName.length === 0) {
    return 'download.bin';
  }

  return fileName.replace(/[\r\n]/g, '').slice(0, 255);
}

function parseDrivePathSegments(value) {
  if (typeof value !== 'string') {
    return [];
  }

  return value
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment && segment !== '.' && segment !== '..');
}

function isUsableEntryName(name) {
  if (typeof name !== 'string') {
    return false;
  }

  if (name.length === 0) {
    return false;
  }

  if (name.startsWith('.')) {
    return false;
  }

  if (name === 'php') {
    return false;
  }

  return true;
}

function getFirstQueryValue(value) {
  if (Array.isArray(value)) {
    return typeof value[0] === 'string' ? value[0] : '';
  }

  return typeof value === 'string' ? value : '';
}

function createDriveContext() {
  const rootFolderId = process.env.GOOGLE_DRIVE_FILES_FOLDER_ID;

  if (!rootFolderId) {
    return null;
  }

  const clientEmail = process.env.GOOGLE_DRIVE_CLIENT_EMAIL;
  const privateKey = resolveDrivePrivateKey();

  if (!clientEmail || !privateKey) {
    throw new Error(
      'Google Drive backend requires GOOGLE_DRIVE_CLIENT_EMAIL and GOOGLE_DRIVE_PRIVATE_KEY'
    );
  }

  const auth = new google.auth.GoogleAuth({
    credentials: {
      client_email: clientEmail,
      private_key: privateKey
    },
    scopes: ['https://www.googleapis.com/auth/drive.readonly']
  });

  const filesBasePathSegments = parseDrivePathSegments(
    process.env.GOOGLE_DRIVE_FILES_PATH ?? ''
  );
  const instancesPathEnv = process.env.GOOGLE_DRIVE_INSTANCES_PATH ?? '';
  const instancesPathSegments = instancesPathEnv
    ? parseDrivePathSegments(instancesPathEnv)
    : [];

  const ttlValue = Number.parseInt(
    process.env.GOOGLE_DRIVE_CACHE_TTL_MS ?? '60000',
    10
  );
  const cacheTtlMs = Number.isNaN(ttlValue) ? 60000 : Math.max(ttlValue, 5000);

  return {
    drive: google.drive({ version: 'v3', auth }),
    rootFolderId,
    filesBasePathSegments,
    resolvedFilesBaseFolderId: undefined,
    explicitInstancesFolderId:
      process.env.GOOGLE_DRIVE_INSTANCES_FOLDER_ID ?? null,
    instancesPathSegments,
    resolvedInstancesFolderId: undefined,
    cacheTtlMs,
    cache: {
      folderEntries: new Map(),
      fileMetadata: new Map()
    }
  };
}

function resolveDrivePrivateKey() {
  const base64Key = process.env.GOOGLE_DRIVE_PRIVATE_KEY_BASE64;

  if (base64Key) {
    try {
      const decoded = Buffer.from(base64Key, 'base64').toString('utf8');

      if (decoded) {
        return decoded;
      }
    } catch {
      // Ignore decoding errors and fall back to raw key.
    }
  }

  const rawKey = process.env.GOOGLE_DRIVE_PRIVATE_KEY;

  if (!rawKey) {
    return null;
  }

  return rawKey.replace(/\\n/g, '\n');
}
