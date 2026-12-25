# VoxeliteAPI

VoxeliteAPI ships the static resources and JSON endpoints consumed by the Voxelite Launcher. The service is implemented with Express, mirrors the legacy PHP contract, and is ready to be containerised for Dokploy or any other Docker based platform.

## Repository layout
- `src/server.js` – Express entrypoint with optional path prefix support via `BASE_PATH`.
- `launcher/` – static payload served at `${BASE_PATH}/launcher` (config, news, instances, binaries).
- `launcher/config/instances.json` – per instance metadata merged into the API response.
- `.env.example` – runtime configuration template.

## Quick start
1. Install dependencies: `npm install`.
2. Copy the sample environment file (e.g. `cp .env.example .env` on macOS/Linux or `copy .env.example .env` on Windows) and amend as needed.
3. Launch the API in watch mode: `npm run dev`.
4. Open `http://localhost:3000/v1/healthz` (or adjust for your `BASE_PATH`) to verify the process is up.

For production runs use `npm start` (after `npm ci --omit=dev`).

## Local smoke test
Before deploying, exercise the API endpoints locally:

```bash
# run this while the server is already listening on the given base URL
API_BASE_URL=http://localhost:3000/v1 npm run test:api
```

The script hits `/healthz`, `/launcher/files`, a static config file, and (when available) the first instance/file download URL to make sure the main contract is still intact. Override `API_BASE_URL` if you expose the API on a different host or path.

## Runtime configuration
| Variable    | Default | Purpose |
| ----------- | ------- | ------- |
| `PORT`      | `3000`  | HTTP port the server listens on. |
| `HOST`      | `0.0.0.0` | Bind address (set to `127.0.0.1` for local-only runs). |
| `CORS_ORIGIN` | `*` | Comma separated list of allowed origins or `*` to allow all. |
| `TRUST_PROXY` | `true` | Enables Express proxy awareness behind reverse proxies (set to `false` if not proxied). |
| `BASE_PATH` | *(empty)* | Optional path prefix (e.g. `/v1`) that the API is mounted under. |
| `GOOGLE_DRIVE_FILES_FOLDER_ID` | *(unset)* | When present, enables the Google Drive backend. Set this to the folder ID that mirrors `launcher/files`. |
| `GOOGLE_DRIVE_FILES_PATH` | *(empty)* | Relative path inside the Drive folder that contains `launcher/files` (e.g. `launcher/files`). Leave empty if the folder ID already points to that directory. |
| `GOOGLE_DRIVE_CLIENT_EMAIL` | *(unset)* | Service account email with read access to the Drive folder (required when Drive backend is enabled). |
| `GOOGLE_DRIVE_PRIVATE_KEY` | *(unset)* | Multiline private key for the service account. Use literal `\n` escapes or provide `GOOGLE_DRIVE_PRIVATE_KEY_BASE64` instead. |
| `GOOGLE_DRIVE_PRIVATE_KEY_BASE64` | *(unset)* | Base64 encoded variant of the previous field. Useful when your platform cannot handle multiline env vars. |
| `GOOGLE_DRIVE_INSTANCES_FOLDER_ID` | *(optional)* | Override the `instances` directory ID if it is stored outside `GOOGLE_DRIVE_FILES_FOLDER_ID`. |
| `GOOGLE_DRIVE_INSTANCES_PATH` | *(optional)* | Relative path to the `instances` folder (defaults to `${GOOGLE_DRIVE_FILES_PATH}/instances`). |
| `GOOGLE_DRIVE_CACHE_TTL_MS` | `60000` | Metadata cache TTL for Drive directory listings (in milliseconds). |
| `PRESENCE_TTL_MS` | `90000` | How long a presence entry stays live without a refresh before it is treated as offline (minimum 5000). |
| `PRESENCE_MAX_ENTRIES` | `500` | Maximum number of presence entries kept in memory (oldest evicted first). |

## API surface
- `GET ${BASE_PATH}/healthz` – liveness probe.
- `GET ${BASE_PATH}/launcher/files` – returns the available instances with metadata from `instances.json`.
- `GET ${BASE_PATH}/launcher/files?instance=<name>` – lists the files that belong to the requested instance, including hashes (`hashAlgorithm` tells you whether it is SHA-1 or MD5) and byte sizes.
- `GET ${BASE_PATH}/launcher/files/download?id=<fileId>&path=<relativePath>` – when the Google Drive backend is enabled, this endpoint streams each file from Drive instead of the static filesystem.
- `PUT ${BASE_PATH}/launcher/presence` – upserts the caller's presence (`uuid`, `name` 1–16 chars, `instance`, `state` `playing|idle`, optional `head` base64 ≤64 KB). Entries are kept in memory and expire after `PRESENCE_TTL_MS` without a refresh.
- `DELETE ${BASE_PATH}/launcher/presence?uuid=<uuid>` – removes the caller's presence (idempotent).
- `GET ${BASE_PATH}/launcher/presence` – lists live players (`{ players, count, serverTime }`), dropping entries older than the TTL; supports `ETag`/`If-None-Match` (304 when unchanged).
- Static assets under `${BASE_PATH}/launcher/...` are served directly from the `launcher` folder, preserving the expected directory structure for the launcher.

## Managing instances
- Add or adjust folders under `launcher/files/instances/<InstanceName>` to deliver new distributions.
- Update `launcher/config/instances.json` to mirror the metadata previously handled in `php/instances.php` (whitelists, loader details, ignored folders, etc.).
- The API automatically reloads the JSON metadata whenever the file timestamp changes; no restart is required after edits.
- Legacy PHP scripts are no longer required at runtime—the Express handlers return the same payloads directly.

### Using Google Drive storage
When the repository becomes too heavy to redeploy on each change, you can host the downloadable payloads on Google Drive and let the API proxy them:

1. Create a Google Cloud project and a service account with the *Drive API* enabled. Download its JSON key.
2. Share the Drive folder that contains your launcher files with the service-account email (reader access is enough). Note the folder ID from the Drive URL and export it via `GOOGLE_DRIVE_FILES_FOLDER_ID`. If the ID corresponds to a higher-level directory (e.g. `Voxelite`), set `GOOGLE_DRIVE_FILES_PATH=launcher/files` so the API knows where the payloads live inside that folder.
3. Provide the credentials through `GOOGLE_DRIVE_CLIENT_EMAIL` and either `GOOGLE_DRIVE_PRIVATE_KEY` (using `\n` escapes) or `GOOGLE_DRIVE_PRIVATE_KEY_BASE64`.
4. Keep the same layout as `launcher/files` inside Drive. If you still rely on multiple instances, create an `instances` subfolder (or set `GOOGLE_DRIVE_INSTANCES_PATH` / `GOOGLE_DRIVE_INSTANCES_FOLDER_ID`) and add `instances/<Name>` directories under it.
5. Deploy the API as usual—only metadata and config files live in the container. Uploading or updating modpacks now only requires copying files into Drive; the launcher will fetch them through the `/launcher/files/download` proxy.

If you leave `GOOGLE_DRIVE_FILES_FOLDER_ID` undefined the server falls back to the local filesystem, so development environments can continue to rely on the checked-in `launcher/files` tree.

## Docker and Dokploy
An optimised Alpine based image is provided via the root `Dockerfile`.

```bash
docker build -t voxelite-api .
docker run --rm -p 3000:3000 --env-file .env voxelite-api
```

To publish through Dokploy:
1. Create a new project in Dokploy that tracks this repository.
2. Select a Docker deployment and point it at the provided `Dockerfile` (no custom build steps required).
3. Add the environment variables from `.env.example` and set `PORT` to match the exposed service port (default `3000`).
4. Enable HTTP routing to `/` on your chosen domain or subdomain.
5. Trigger the initial build; Dokploy will build the image, run `npm ci --omit=dev`, and start the container.

After each push to `master` Dokploy can automatically rebuild and roll out the updated container.
