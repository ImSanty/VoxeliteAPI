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

const basePath = normalizeBasePath(process.env.BASE_PATH);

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
        return res.json([]);
      }

      const hasInstances = await pathExists(instancesRoot);

      if (!hasInstances) {
        const listing = await buildFileListing('.', req);
        return res.json(listing);
      }

      if (instanceParam === 'null') {
        const instances = await buildInstanceList(req);
        return res.json(instances);
      }

      const safeInstance = sanitizeInstanceName(instanceParam);

      if (!safeInstance) {
        return res.json([]);
      }

      const targetDir = path.join(instancesRoot, safeInstance);

      if (!(await pathExists(targetDir))) {
        return res.json([]);
      }

      const listing = await buildFileListing(
        path.posix.join('instances', safeInstance),
        req
      );
      return res.json(listing);
    } catch (error) {
      next(error);
    }
  }
);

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
    return;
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

    if (dirent.name.startsWith('.')) {
      continue;
    }

    if (dirent.name === 'php') {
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

async function buildFileListing(relativeDir, req) {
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
      path: fileEntry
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
