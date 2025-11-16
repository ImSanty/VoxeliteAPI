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

## Runtime configuration
| Variable    | Default | Purpose |
| ----------- | ------- | ------- |
| `PORT`      | `3000`  | HTTP port the server listens on. |
| `HOST`      | `0.0.0.0` | Bind address (set to `127.0.0.1` for local-only runs). |
| `CORS_ORIGIN` | `*` | Comma separated list of allowed origins or `*` to allow all. |
| `TRUST_PROXY` | `true` | Enables Express proxy awareness behind reverse proxies (set to `false` if not proxied). |
| `BASE_PATH` | *(empty)* | Optional path prefix (e.g. `/v1`) that the API is mounted under.

## API surface
- `GET ${BASE_PATH}/healthz` – liveness probe.
- `GET ${BASE_PATH}/launcher/files` – returns the available instances with metadata from `instances.json`.
- `GET ${BASE_PATH}/launcher/files?instance=<name>` – lists the files that belong to the requested instance, including SHA-1 hashes and byte sizes.
- Static assets under `${BASE_PATH}/launcher/...` are served directly from the `launcher` folder, preserving the expected directory structure for the launcher.

## Managing instances
- Add or adjust folders under `launcher/files/instances/<InstanceName>` to deliver new distributions.
- Update `launcher/config/instances.json` to mirror the metadata previously handled in `php/instances.php` (whitelists, loader details, ignored folders, etc.).
- The API automatically reloads the JSON metadata whenever the file timestamp changes; no restart is required after edits.
- Legacy PHP scripts are no longer required at runtime—the Express handlers return the same payloads directly.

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
