#!/usr/bin/env node
import process from 'node:process';

const apiBase = stripTrailingSlash(
  process.env.API_BASE_URL ?? 'http://localhost:3000/v1'
);
const launcherBase = `${apiBase}/launcher`;

async function main() {
  console.log(`Running API smoke test against ${apiBase}`);

  const health = await step('Health endpoint', async () => {
    const json = await fetchJson(`${apiBase}/healthz`, 'GET /healthz');

    if (json.status !== 'ok') {
      throw new Error(`Expected { status: "ok" }, got ${JSON.stringify(json)}`);
    }

    return json;
  });

  console.log(`  ↳ status: ${health.status}`);

  const presenceUrl = `${apiBase}/launcher/presence`;
  const smokeUuid = '0123456789abcdef0123456789abcdef';

  await step('Presence upsert', async () => {
    const response = await fetch(presenceUrl, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        uuid: smokeUuid,
        name: 'SmokeTest',
        instance: 'smoke',
        state: 'idle'
      })
    });

    if (!response.ok) {
      throw new Error(`PUT presence failed: ${response.status} ${response.statusText}`);
    }

    const json = await response.json();
    if (json.ok !== true) {
      throw new Error(`Expected { ok: true }, got ${JSON.stringify(json)}`);
    }
  });

  await step('Presence listing includes smoke player', async () => {
    const payload = await fetchJson(presenceUrl, 'GET presence');

    if (!Array.isArray(payload.players)) {
      throw new Error('Presence listing should expose a players array');
    }

    const found = payload.players.find((player) => player.uuid === smokeUuid);
    if (!found) {
      throw new Error('Smoke player missing from presence listing');
    }
    if (found.name !== 'SmokeTest' || found.state !== 'idle' || found.instance !== 'smoke') {
      throw new Error(`Unexpected smoke entry: ${JSON.stringify(found)}`);
    }
  });

  await step('Presence rejects invalid state', async () => {
    const response = await fetch(presenceUrl, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ uuid: smokeUuid, name: 'SmokeTest', state: 'nope' })
    });

    if (response.status !== 400) {
      throw new Error(`Expected 400 for invalid state, got ${response.status}`);
    }
  });

  await step('Presence update changes state', async () => {
    await fetch(presenceUrl, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ uuid: smokeUuid, name: 'SmokeTest', state: 'playing' })
    });

    const payload = await fetchJson(presenceUrl, 'GET presence');
    const found = payload.players.find((player) => player.uuid === smokeUuid);
    if (!found || found.state !== 'playing') {
      throw new Error('State update not reflected in listing');
    }
  });

  await step('Presence delete removes player', async () => {
    const removeResponse = await fetch(`${presenceUrl}?uuid=${smokeUuid}`, {
      method: 'DELETE'
    });

    if (!removeResponse.ok) {
      throw new Error(`DELETE presence failed: ${removeResponse.status}`);
    }

    const payload = await fetchJson(presenceUrl, 'GET presence');
    if (payload.players.some((player) => player.uuid === smokeUuid)) {
      throw new Error('Deleted player still present in listing');
    }

    const repeatResponse = await fetch(`${presenceUrl}?uuid=${smokeUuid}`, {
      method: 'DELETE'
    });
    if (!repeatResponse.ok) {
      throw new Error(`Repeated DELETE should be idempotent, got ${repeatResponse.status}`);
    }
  });

  const instances = await step('Instances listing', async () => {
    const payload = await fetchJson(
      `${apiBase}/launcher/files`,
      'GET /launcher/files'
    );

    if (!Array.isArray(payload)) {
      throw new Error('Instance listing should be an array');
    }

    console.log(`  ↳ found ${payload.length} instance(s)`);
    return payload;
  });

  await step('Static config payload', async () => {
    const config = await fetchJson(
      `${launcherBase}/config/config.json`,
      'GET /launcher/config/config.json'
    );

    if (!config || typeof config !== 'object') {
      throw new Error('Config JSON payload is empty');
    }

    console.log(
      `  ↳ keys: ${Object.keys(config).slice(0, 5).join(', ')}${
        Object.keys(config).length > 5 ? '…' : ''
      }`
    );
  });

  if (instances.length === 0) {
    console.warn('No instances returned; skipping file listing test.');
    return;
  }

  const instance = instances[0];
  const instanceUrl = resolveUrl(
    instance.url ?? '',
    `${apiBase}/launcher/files`
  );

  const files = await step(`Files for instance ${instance.name}`, async () => {
    const payload = await fetchJson(instanceUrl, `GET ${instanceUrl}`);

    if (!Array.isArray(payload)) {
      throw new Error('File listing should be an array');
    }

    console.log(`  ↳ found ${payload.length} file(s)`);
    return payload;
  });

  if (files.length === 0) {
    console.warn('Instance has no files; skipping download probe.');
    return;
  }

  const file = files[0];
  const fileUrl = resolveUrl(
    file.url ?? '',
    `${launcherBase}/files/${file.path}`
  );

  await step(`Download probe for ${file.path}`, async () => {
    await probeFile(fileUrl);
    console.log('  ↳ download endpoint responded successfully');
  });
}

async function step(title, fn) {
  process.stdout.write(`\n▶ ${title}… `);
  const result = await fn();
  console.log('ok');
  return result;
}

async function fetchJson(url, label) {
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(
      `${label} failed: ${response.status} ${response.statusText}`
    );
  }

  try {
    return await response.json();
  } catch (error) {
    throw new Error(`${label} returned invalid JSON: ${error.message}`);
  }
}

async function probeFile(url) {
  const headResponse = await fetch(url, { method: 'HEAD' }).catch(() => null);

  if (headResponse && headResponse.ok) {
    return headResponse;
  }

  if (headResponse && ![405, 501].includes(headResponse.status)) {
    throw new Error(
      `HEAD ${url} failed: ${headResponse.status} ${headResponse.statusText}`
    );
  }

  const rangeResponse = await fetch(url, {
    method: 'GET',
    headers: {
      Range: 'bytes=0-0'
    }
  });

  if (![200, 206].includes(rangeResponse.status)) {
    throw new Error(
      `GET ${url} failed: ${rangeResponse.status} ${rangeResponse.statusText}`
    );
  }

  await rangeResponse.arrayBuffer();
  return rangeResponse;
}

function stripTrailingSlash(value) {
  return value.replace(/\/+$/u, '');
}

function resolveUrl(candidate, fallback) {
  if (!candidate) {
    return fallback;
  }

  try {
    if (/^https?:/i.test(candidate)) {
      return candidate;
    }

    return new URL(candidate, apiBase).toString();
  } catch {
    return fallback;
  }
}

process.on('unhandledRejection', (reason) => {
  console.error('\nUnhandled rejection:', reason);
  process.exitCode = 1;
});

main().catch((error) => {
  console.error(`\n✖ Smoke test failed: ${error.message}`);
  process.exitCode = 1;
});
