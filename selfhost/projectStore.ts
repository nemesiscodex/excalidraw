/**
 * Stores projects on disk. Each project is a folder:
 *
 *   <root>/projects/<uuid>/project.json      name, archived, revision, times
 *   <root>/projects/<uuid>/scene.excalidraw  a regular .excalidraw file
 *
 * Deleted projects move to <root>/trash/ instead of being removed.
 */

import { randomInt, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

export type ProjectMeta = {
  id: string;
  name: string;
  archived: boolean;
  createdAt: number;
  /** last scene change */
  updatedAt: number;
  /** increases by one on every scene change */
  revision: number;
};

export type SceneElement = {
  id: string;
  type?: string;
  version?: number;
  versionNonce?: number;
  isDeleted?: boolean;
  updated?: number;
  fileId?: string | null;
  [key: string]: unknown;
};

export type SceneFile = { id: string; [key: string]: unknown };

export type Scene = {
  type: "excalidraw";
  version: 2;
  source: string;
  elements: SceneElement[];
  appState: Record<string, unknown>;
  files: Record<string, SceneFile>;
};

export class NotFoundError extends Error {}
export class InvalidInputError extends Error {}
export class RevisionConflictError extends Error {
  constructor(public readonly revision: number) {
    super(`scene changed since revision; now at ${revision}`);
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_NAME_LENGTH = 200;
const SCENE_SOURCE = "excalidraw-selfhost";

const emptyScene = (): Scene => ({
  type: "excalidraw",
  version: 2,
  source: SCENE_SOURCE,
  elements: [],
  appState: {},
  files: {},
});

const cleanName = (name: unknown, fallback: string): string => {
  if (name === undefined || name === null) {
    return fallback;
  }
  if (typeof name !== "string") {
    throw new InvalidInputError("name must be a string");
  }
  const trimmed = name.trim().slice(0, MAX_NAME_LENGTH);
  return trimmed || fallback;
};

const checkElements = (elements: unknown): SceneElement[] => {
  if (!Array.isArray(elements)) {
    throw new InvalidInputError("elements must be an array");
  }
  for (const element of elements) {
    if (
      !element ||
      typeof element !== "object" ||
      typeof (element as SceneElement).id !== "string" ||
      !(element as SceneElement).id
    ) {
      throw new InvalidInputError("every element needs a string id");
    }
  }
  return elements as SceneElement[];
};

const checkFiles = (files: unknown): Record<string, SceneFile> => {
  if (files === undefined || files === null) {
    return {};
  }
  if (typeof files !== "object" || Array.isArray(files)) {
    throw new InvalidInputError("files must be an object keyed by file id");
  }
  return files as Record<string, SceneFile>;
};

const checkAppState = (appState: unknown): Record<string, unknown> | null => {
  if (appState === undefined || appState === null) {
    return null;
  }
  if (typeof appState !== "object" || Array.isArray(appState)) {
    throw new InvalidInputError("appState must be an object");
  }
  return appState as Record<string, unknown>;
};

/** keeps only files that some element (deleted ones too, for undo) uses */
const pruneFiles = (
  elements: SceneElement[],
  files: Record<string, SceneFile>,
): Record<string, SceneFile> => {
  const used = new Set(
    elements.map((element) => element.fileId).filter(Boolean) as string[],
  );
  return Object.fromEntries(
    Object.entries(files).filter(([id]) => used.has(id)),
  );
};

const writeJSON = async (file: string, data: unknown) => {
  const tmp = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data));
  await fs.rename(tmp, file);
};

const readJSON = async <T>(file: string): Promise<T> => {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      throw new NotFoundError("project not found");
    }
    throw error;
  }
};

export class ProjectStore {
  private readonly projectsDir: string;
  private readonly trashDir: string;
  /** one queue per project so read-modify-write steps don't interleave */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(root: string, private readonly now: () => number = Date.now) {
    this.projectsDir = path.join(root, "projects");
    this.trashDir = path.join(root, "trash");
  }

  private dir(id: string): string {
    if (typeof id !== "string" || !UUID_RE.test(id)) {
      throw new NotFoundError("project not found");
    }
    return path.join(this.projectsDir, id);
  }

  private serial<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    this.queues.set(id, next);
    next
      .catch(() => {})
      .finally(() => {
        if (this.queues.get(id) === next) {
          this.queues.delete(id);
        }
      });
    return next;
  }

  private async readMeta(id: string) {
    return readJSON<ProjectMeta>(path.join(this.dir(id), "project.json"));
  }

  private writeMeta(meta: ProjectMeta) {
    return writeJSON(path.join(this.dir(meta.id), "project.json"), meta);
  }

  private async readScene(id: string): Promise<Scene> {
    try {
      return {
        ...emptyScene(),
        ...(await readJSON<Scene>(this.scenePath(id))),
      };
    } catch (error) {
      if (error instanceof NotFoundError) {
        await this.readMeta(id);
        return emptyScene();
      }
      throw error;
    }
  }

  private scenePath(id: string) {
    return path.join(this.dir(id), "scene.excalidraw");
  }

  async list(): Promise<ProjectMeta[]> {
    let ids: string[];
    try {
      ids = await fs.readdir(this.projectsDir);
    } catch (error: any) {
      if (error?.code === "ENOENT") {
        return [];
      }
      throw error;
    }
    const metas = await Promise.all(
      ids
        .filter((id) => UUID_RE.test(id))
        .map((id) => this.readMeta(id).catch(() => null)),
    );
    return (metas.filter(Boolean) as ProjectMeta[]).sort(
      (a, b) => b.updatedAt - a.updatedAt,
    );
  }

  async create(input: {
    name?: unknown;
    elements?: unknown;
    appState?: unknown;
    files?: unknown;
  }): Promise<ProjectMeta> {
    const elements =
      input.elements === undefined ? [] : checkElements(input.elements);
    const files = checkFiles(input.files);
    const appState = checkAppState(input.appState) ?? {};
    const name = cleanName(input.name, "Untitled");
    const now = this.now();
    const meta: ProjectMeta = {
      id: randomUUID(),
      name,
      archived: false,
      createdAt: now,
      updatedAt: now,
      revision: 1,
    };
    await fs.mkdir(this.dir(meta.id), { recursive: true });
    await writeJSON(this.scenePath(meta.id), {
      ...emptyScene(),
      elements,
      appState,
      files: pruneFiles(elements, files),
    });
    await this.writeMeta(meta);
    return meta;
  }

  async get(id: string): Promise<ProjectMeta> {
    return this.readMeta(id);
  }

  update(
    id: string,
    patch: { name?: unknown; archived?: unknown },
  ): Promise<ProjectMeta> {
    return this.serial(id, async () => {
      const meta = await this.readMeta(id);
      if (patch.name !== undefined) {
        meta.name = cleanName(patch.name, meta.name);
      }
      if (patch.archived !== undefined) {
        if (typeof patch.archived !== "boolean") {
          throw new InvalidInputError("archived must be true or false");
        }
        meta.archived = patch.archived;
      }
      await this.writeMeta(meta);
      return meta;
    });
  }

  remove(id: string): Promise<void> {
    return this.serial(id, async () => {
      await this.readMeta(id);
      await fs.mkdir(this.trashDir, { recursive: true });
      await fs.rename(
        this.dir(id),
        path.join(this.trashDir, `${id}-${this.now()}`),
      );
    });
  }

  async getScene(id: string): Promise<{ meta: ProjectMeta; scene: Scene }> {
    return this.serial(id, async () => ({
      meta: await this.readMeta(id),
      scene: await this.readScene(id),
    }));
  }

  /**
   * Replaces the scene. `baseRevision` is the revision the caller last saw;
   * if someone saved since, nothing is written and RevisionConflictError
   * tells the caller to merge and try again. `files` only needs the files
   * the server doesn't have yet.
   */
  putScene(
    id: string,
    input: {
      baseRevision: unknown;
      elements: unknown;
      appState?: unknown;
      files?: unknown;
    },
  ): Promise<ProjectMeta> {
    return this.serial(id, async () => {
      if (typeof input.baseRevision !== "number") {
        throw new InvalidInputError("baseRevision must be a number");
      }
      const elements = checkElements(input.elements);
      const files = checkFiles(input.files);
      const appState = checkAppState(input.appState);
      const meta = await this.readMeta(id);
      if (input.baseRevision !== meta.revision) {
        throw new RevisionConflictError(meta.revision);
      }
      const scene = await this.readScene(id);
      await this.saveScene(meta, {
        ...scene,
        elements,
        appState: appState ?? scene.appState,
        files: pruneFiles(elements, { ...scene.files, ...files }),
      });
      return meta;
    });
  }

  /**
   * For agents: adds elements, or replaces an element that has the same id.
   * With mode "replace", every other element is deleted first.
   * Versions are bumped so open editors pick the change up when they merge.
   */
  addElements(
    id: string,
    input: { elements: unknown; mode?: unknown; files?: unknown },
  ): Promise<ProjectMeta> {
    return this.serial(id, async () => {
      const incoming = checkElements(input.elements);
      const files = checkFiles(input.files);
      const mode = input.mode ?? "append";
      if (mode !== "append" && mode !== "replace") {
        throw new InvalidInputError('mode must be "append" or "replace"');
      }
      const meta = await this.readMeta(id);
      const scene = await this.readScene(id);
      const incomingIds = new Set(incoming.map((element) => element.id));
      const existing = new Map(
        scene.elements.map((element) => [element.id, element]),
      );
      const now = this.now();

      let elements = scene.elements.filter(
        (element) => !incomingIds.has(element.id),
      );
      if (mode === "replace") {
        elements = elements.map((element) =>
          element.isDeleted ? element : this.tombstone(element, now),
        );
      }
      for (const element of incoming) {
        const previous = existing.get(element.id);
        elements.push({
          ...element,
          version: Math.max(previous?.version ?? 0, element.version ?? 0) + 1,
          versionNonce: randomInt(2 ** 31),
          isDeleted: false,
          updated: now,
        });
      }

      await this.saveScene(meta, {
        ...scene,
        elements,
        files: pruneFiles(elements, { ...scene.files, ...files }),
      });
      return meta;
    });
  }

  /** For agents: deletes elements by id (kept as deleted so editors merge). */
  deleteElements(id: string, input: { ids: unknown }): Promise<ProjectMeta> {
    return this.serial(id, async () => {
      if (
        !Array.isArray(input.ids) ||
        input.ids.some((value) => typeof value !== "string")
      ) {
        throw new InvalidInputError("ids must be an array of strings");
      }
      const ids = new Set(input.ids as string[]);
      const meta = await this.readMeta(id);
      const scene = await this.readScene(id);
      const now = this.now();
      const elements = scene.elements.map((element) =>
        ids.has(element.id) && !element.isDeleted
          ? this.tombstone(element, now)
          : element,
      );
      await this.saveScene(meta, { ...scene, elements });
      return meta;
    });
  }

  private tombstone(element: SceneElement, now: number): SceneElement {
    return {
      ...element,
      isDeleted: true,
      version: (element.version ?? 0) + 1,
      versionNonce: randomInt(2 ** 31),
      updated: now,
    };
  }

  private async saveScene(meta: ProjectMeta, scene: Scene) {
    await writeJSON(this.scenePath(meta.id), scene);
    meta.revision += 1;
    meta.updatedAt = this.now();
    await this.writeMeta(meta);
  }
}
