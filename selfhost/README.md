# Self-hosted Excalidraw with projects

`server.ts` serves the built app and a small projects API. With it, the app gets a **Projects** panel (sidebar tab, top-right button, main menu): each project is a named canvas you can open, rename, archive and delete. Without the server, the app works as before: one canvas in browser storage.

## Run

```sh
yarn install
VITE_APP_ENABLE_TRACKING=false yarn --cwd excalidraw-app vite build
PORT=8810 DATA_DIR=~/excalidraw-projects bun selfhost/server.ts
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | bind address |
| `PORT` | `8810` | port |
| `STATIC_DIR` | `excalidraw-app/build` | built app |
| `DATA_DIR` | `selfhost-data` | where projects are saved |
| `ALLOWED_HOSTS` | (localhost, 127.0.0.1 only) | extra host names to answer to, e.g. a `tailscale serve` name |

There is no login. Keep it on localhost or a private network.

## Storage

```
DATA_DIR/projects/<uuid>/project.json      name, archived, revision, times
DATA_DIR/projects/<uuid>/scene.excalidraw  a normal .excalidraw file
DATA_DIR/trash/<uuid>-<time>/              deleted projects
```

## How the app stays in sync

The server is the source of truth. The open project saves a moment after each change and checks for changes every 3 seconds. Each save sends the revision it started from; if someone saved in between (another device, or an agent), the server answers 409, the app merges element by element (like live collaboration) and saves again. Deleted elements are kept as deleted, so a deletion on one device is not undone by another.

## API

All bodies are JSON and need `content-type: application/json`.

| Method and path | Body |
| --- | --- |
| `GET /api/projects` |  |
| `POST /api/projects` | `{name?, elements?, appState?, files?}` |
| `GET /api/projects/:id` |  |
| `PATCH /api/projects/:id` | `{name?, archived?}` |
| `DELETE /api/projects/:id` | moves the project to the trash |
| `GET /api/projects/:id/scene` |  |
| `PUT /api/projects/:id/scene` | `{baseRevision, elements, appState?, files?}` (409 if stale) |
| `POST /api/projects/:id/elements` | `{elements, mode: "append" \| "replace"}` for agents |
| `POST /api/projects/:id/elements/delete` | `{ids}` |

Open a project directly with `/?project=<uuid>`. A shared `#json=` link opens in a new project instead of replacing the current one.
