/**
 * Keeps the open project in step with the self-hosted server.
 *
 * The server is the source of truth. The editor saves to it a moment after
 * each change, and checks every few seconds for changes made elsewhere
 * (another device, or an agent through the MCP server). Changes from both
 * sides are merged element by element, the same way live collaboration does.
 *
 * When the server can't be reached at start-up, projects stay off and the
 * app keeps its usual single canvas in browser storage.
 */

import { CaptureUpdateAction, reconcileElements } from "@excalidraw/excalidraw";
import {
  clearAppStateForDatabase,
  getDefaultAppState,
} from "@excalidraw/excalidraw/appState";
import {
  restoreAppState,
  restoreElements,
} from "@excalidraw/excalidraw/data/restore";
import {
  getCommonBounds,
  getNonDeletedElements,
  hashElementsVersion,
  isInitializedImageElement,
} from "@excalidraw/element";

import type { RemoteExcalidrawElement } from "@excalidraw/excalidraw/data/reconcile";
import type { ExcalidrawElement, FileId } from "@excalidraw/element/types";
import type {
  AppState,
  BinaryFileData,
  BinaryFiles,
  ExcalidrawImperativeAPI,
} from "@excalidraw/excalidraw/types";

import { appJotaiStore, atom } from "../app-jotai";
import { saveFilesToBrowserStorage } from "../data/LocalData";
import { importFromLocalStorage } from "../data/localStorage";

import { ProjectsApiError, projectsApi } from "./projectsApi";

import type { ProjectMeta, ProjectScene } from "./projectsApi";

/** "off": no projects server; the app works as a single canvas */
export type ProjectsStatus = "off" | "loading" | "ready";
export type SaveStatus = "saved" | "saving" | "offline";

export const projectsStatusAtom = atom<ProjectsStatus>("off");
export const projectsAtom = atom<ProjectMeta[]>([]);
export const activeProjectIdAtom = atom<string | null>(null);
export const saveStatusAtom = atom<SaveStatus>("saved");

const URL_PARAM = "project";
/** the project this tab has open (survives reloads of this tab) */
const TAB_PROJECT_KEY = "excalidraw-tab-project";
/** the project opened last in any tab (used by new tabs) */
const LAST_PROJECT_KEY = "excalidraw-last-project";
/** set once this browser's pre-projects canvas has become a project */
const MIGRATED_KEY = "excalidraw-projects-migrated";
/** edits that hadn't reached the server when the page was hidden */
const PENDING_KEY = "excalidraw-project-pending";

const PUSH_DELAY = 600;
const RETRY_DELAY = 5000;
const POLL_INTERVAL = 3000;
const START_TIMEOUT = 4000;

type PendingEdits = {
  projectId: string;
  elements: readonly ExcalidrawElement[];
};

type LoadedScene = {
  elements: readonly ExcalidrawElement[];
  appState: Partial<AppState>;
  files: BinaryFiles;
  /** false when the project has no saved viewport yet */
  hasViewport: boolean;
};

const storage = {
  get(store: Storage, key: string) {
    try {
      return store.getItem(key);
    } catch {
      return null;
    }
  },
  set(store: Storage, key: string, value: string | null) {
    try {
      if (value === null) {
        store.removeItem(key);
      } else {
        store.setItem(key, value);
      }
    } catch {
      // storage can be unavailable (private mode) or full
    }
  },
};

/** the parts of appState saved with a project */
const projectAppState = (
  appState: Pick<AppState, "scrollX" | "scrollY" | "zoom"> & Partial<AppState>,
): Partial<AppState> => ({
  ...clearAppStateForDatabase(appState),
  scrollX: appState.scrollX,
  scrollY: appState.scrollY,
  zoom: appState.zoom,
});

const hasViewport = (appState: Partial<AppState>) =>
  typeof appState.scrollX === "number" && typeof appState.scrollY === "number";

const projectFromUrl = () =>
  new URLSearchParams(window.location.search).get(URL_PARAM);

const removeProjectFromUrl = () => {
  const url = new URL(window.location.href);
  if (url.searchParams.has(URL_PARAM)) {
    url.searchParams.delete(URL_PARAM);
    window.history.replaceState(window.history.state, "", url.toString());
  }
};

export const sortProjects = (projects: readonly ProjectMeta[]) =>
  [...projects].sort((a, b) => b.updatedAt - a.updatedAt);

class ProjectSync {
  private api: ExcalidrawImperativeAPI | null = null;
  private isCollaborating: () => boolean = () => false;

  private project: ProjectMeta | null = null;
  private baseRevision = 0;
  private serverFileIds = new Set<string>();
  /** hash of the elements as the server has them; null = must save */
  private syncedHash: number | null = null;
  private syncedAppState = "";
  /** take the hash from the next editor change (after a load) */
  private hashFromNextChange = false;

  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  private pushing: Promise<void> | null = null;
  private pushQueued = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  /** a project is being opened; editor changes are not saved */
  private switching = false;

  get enabled() {
    return appJotaiStore.get(projectsStatusAtom) !== "off";
  }

  get activeProject() {
    return this.project;
  }

  attach(api: ExcalidrawImperativeAPI, isCollaborating: () => boolean) {
    this.api = api;
    this.isCollaborating = isCollaborating;
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => this.poll(), POLL_INTERVAL);
      document.addEventListener("visibilitychange", this.onVisibilityChange);
      window.addEventListener("pagehide", this.savePendingEdits);
      window.addEventListener("focus", this.poll);
    }
  }

  detach() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    window.removeEventListener("pagehide", this.savePendingEdits);
    window.removeEventListener("focus", this.poll);
    this.api = null;
  }

  /**
   * Picks the project to open and returns its scene, or null when there is
   * no projects server. `newProjectName` opens a new empty project instead,
   * used when a shared link is imported.
   *
   * The app can start loading twice in a row; the second call gets the
   * first call's result, so nothing is created twice.
   */
  load(opts: { newProjectName?: string } = {}): Promise<LoadedScene | null> {
    if (!this.loading) {
      this.loading = this.loadOnce(opts)
        .catch((error) => {
          // fall back to the canvas in browser storage, without syncing
          console.error("loading projects failed", error);
          this.project = null;
          appJotaiStore.set(projectsStatusAtom, "off");
          return null;
        })
        .finally(() => {
          this.loading = null;
        });
    }
    return this.loading;
  }

  private loading: Promise<LoadedScene | null> | null = null;

  private async loadOnce(opts: {
    newProjectName?: string;
  }): Promise<LoadedScene | null> {
    let projects: ProjectMeta[];
    try {
      projects = await projectsApi.list(START_TIMEOUT);
    } catch (error) {
      // no projects server (or it is down): use the canvas in browser storage
      console.info("projects unavailable", error);
      return null;
    }
    appJotaiStore.set(projectsStatusAtom, "loading");
    if (this.project) {
      await this.flush();
    }

    // first time this browser sees projects: the canvas it had before
    // becomes a project of its own, and opens unless a link asks otherwise
    let migrated: ProjectMeta | undefined;
    if (!storage.get(localStorage, MIGRATED_KEY)) {
      // set first: other tabs may be starting at the same moment
      storage.set(localStorage, MIGRATED_KEY, "1");
      const local = importFromLocalStorage();
      if (getNonDeletedElements(local.elements).length) {
        try {
          migrated = await projectsApi.create({
            name: "My canvas",
            elements: local.elements,
            appState: local.appState ? projectAppState(local.appState) : {},
          });
        } catch (error) {
          // try again next time
          storage.set(localStorage, MIGRATED_KEY, null);
          throw error;
        }
        projects = [migrated, ...projects];
      }
    }

    let project: ProjectMeta | undefined;
    if (opts.newProjectName) {
      project = await projectsApi.create({ name: opts.newProjectName });
      projects = [project, ...projects];
    } else {
      const wanted = [
        projectFromUrl(),
        migrated?.id,
        this.project?.id,
        storage.get(sessionStorage, TAB_PROJECT_KEY),
        storage.get(localStorage, LAST_PROJECT_KEY),
      ];
      project =
        wanted
          .map((id) => id && projects.find((p) => p.id === id))
          .find(Boolean) || sortProjects(projects).find((p) => !p.archived);
    }
    if (!project) {
      project = await projectsApi.create({ name: "Untitled" });
      projects = [project, ...projects];
    }
    removeProjectFromUrl();

    const { project: meta, scene } = await projectsApi.getScene(project.id);
    await saveFilesToBrowserStorage(Object.values(scene.files));

    let elements: readonly ExcalidrawElement[] = scene.elements;
    const pending = this.readPendingEdits();
    if (pending?.projectId === meta.id) {
      elements = reconcileElements(
        restoreElements(pending.elements, null),
        restoreElements(scene.elements, null) as RemoteExcalidrawElement[],
        getDefaultAppState() as AppState,
      );
    }

    this.setProject(meta, scene);
    appJotaiStore.set(
      projectsAtom,
      sortProjects(projects.map((p) => (p.id === meta.id ? meta : p))),
    );
    appJotaiStore.set(projectsStatusAtom, "ready");
    // The editor restores elements on load, so the first change it reports
    // is what the server has. Not so for recovered edits or an imported
    // link: the editor then shows content the server doesn't have yet.
    const differsFromServer = !!pending || !!opts.newProjectName;
    this.hashFromNextChange = !differsFromServer;
    this.syncedHash = null;
    if (differsFromServer) {
      this.schedulePush(0);
    }

    return {
      elements,
      appState: { ...scene.appState, name: meta.name },
      files: scene.files,
      hasViewport: hasViewport(scene.appState),
    };
  }

  /** call from the editor's onChange */
  onSceneChange(appState: AppState) {
    if (
      !this.enabled ||
      !this.api ||
      !this.project ||
      this.switching ||
      appState.isLoading ||
      this.isCollaborating()
    ) {
      return;
    }
    const hash = hashElementsVersion(
      this.api.getSceneElementsIncludingDeleted(),
    );
    if (this.hashFromNextChange) {
      this.hashFromNextChange = false;
      this.syncedHash = hash;
      this.syncedAppState = JSON.stringify(projectAppState(appState));
      if (this.missingFiles().length) {
        this.schedulePush();
      }
      return;
    }
    // images load after the elements, so check for unsent files too
    if (hash !== this.syncedHash || this.missingFiles().length) {
      this.schedulePush();
    }
  }

  // ---------------------------------------------------------------------------
  // project actions (used by the projects panel)
  // ---------------------------------------------------------------------------

  async open(id: string) {
    if (!this.api || this.switching || id === this.project?.id) {
      return;
    }
    this.switching = true;
    try {
      await this.flush();
      const { project, scene } = await projectsApi.getScene(id);
      await saveFilesToBrowserStorage(Object.values(scene.files));
      this.setProject(project, scene);
      this.upsertProject(project);

      const api = this.api;
      const elements = restoreElements(scene.elements, null, {
        repairBindings: true,
        deleteInvisibleElements: true,
      });
      const appState = restoreAppState(
        { ...scene.appState, name: project.name },
        api.getAppState(),
      );
      api.updateScene({
        elements,
        appState: {
          ...appState,
          selectedElementIds: {},
          selectedGroupIds: {},
          editingGroupId: null,
          editingTextElement: null,
          ...(hasViewport(scene.appState)
            ? {}
            : { scrollX: 0, scrollY: 0, zoom: getDefaultAppState().zoom }),
        },
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      api.addFiles(Object.values(scene.files));
      api.history.clear();
      // and again once the editor has settled, so undo can't reach the
      // project that was open before
      requestAnimationFrame(() => api.history.clear());

      const visible = getNonDeletedElements(elements);
      if (!hasViewport(scene.appState) && visible.length) {
        api.setViewport({
          target: getCommonBounds(visible),
          fit: "scale-down",
          animation: false,
        });
      }
      this.syncedHash = hashElementsVersion(
        api.getSceneElementsIncludingDeleted(),
      );
      this.syncedAppState = JSON.stringify(projectAppState(api.getAppState()));
    } finally {
      this.switching = false;
    }
  }

  async create(name: string) {
    await this.flush();
    const project = await projectsApi.create({ name });
    this.upsertProject(project);
    await this.open(project.id);
    return project;
  }

  async rename(id: string, name: string) {
    const project = await projectsApi.update(id, { name });
    this.upsertProject(project);
    if (id === this.project?.id) {
      this.project = project;
      this.api?.updateScene({
        appState: { name: project.name },
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      document.title = `${project.name} - Excalidraw`;
    }
  }

  async setArchived(id: string, archived: boolean) {
    const project = await projectsApi.update(id, { archived });
    this.upsertProject(project);
    if (archived && id === this.project?.id) {
      await this.openAnother(id);
    }
  }

  async remove(id: string) {
    if (id === this.project?.id) {
      await this.openAnother(id);
    }
    await projectsApi.remove(id);
    appJotaiStore.set(
      projectsAtom,
      appJotaiStore.get(projectsAtom).filter((p) => p.id !== id),
    );
  }

  /** leaves project `id` for the most recent other open project */
  private async openAnother(id: string) {
    const next = sortProjects(appJotaiStore.get(projectsAtom)).find(
      (p) => p.id !== id && !p.archived,
    );
    if (next) {
      await this.open(next.id);
    } else {
      await this.create("Untitled");
    }
  }

  // ---------------------------------------------------------------------------
  // saving
  // ---------------------------------------------------------------------------

  private schedulePush(delay = PUSH_DELAY) {
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
    }
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      this.push();
    }, delay);
  }

  /** saves now if anything changed */
  flush() {
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    return this.push();
  }

  private missingFiles(): BinaryFileData[] {
    if (!this.api) {
      return [];
    }
    const files = this.api.getFiles();
    const missing = new Map<FileId, BinaryFileData>();
    for (const element of this.api.getSceneElements()) {
      if (
        isInitializedImageElement(element) &&
        !this.serverFileIds.has(element.fileId) &&
        files[element.fileId]
      ) {
        missing.set(element.fileId, files[element.fileId]);
      }
    }
    return [...missing.values()];
  }

  private collectChanges() {
    if (!this.api || !this.project || this.isCollaborating()) {
      return null;
    }
    const elements = this.api.getSceneElementsIncludingDeleted();
    const hash = hashElementsVersion(elements);
    const appState = projectAppState(this.api.getAppState());
    const appStateKey = JSON.stringify(appState);
    const files = this.missingFiles();
    if (
      hash === this.syncedHash &&
      appStateKey === this.syncedAppState &&
      !files.length
    ) {
      return null;
    }
    return { elements, hash, appState, appStateKey, files };
  }

  private push(): Promise<void> {
    if (this.pushing) {
      this.pushQueued = true;
      return this.pushing;
    }
    if (!this.enabled || this.hashFromNextChange) {
      return Promise.resolve();
    }
    this.pushing = (async () => {
      for (let attempt = 0; attempt < 4; attempt++) {
        const project = this.project;
        const changes = this.collectChanges();
        if (!project || !changes) {
          appJotaiStore.set(saveStatusAtom, "saved");
          return;
        }
        appJotaiStore.set(saveStatusAtom, "saving");
        try {
          const meta = await projectsApi.putScene(project.id, {
            baseRevision: this.baseRevision,
            elements: changes.elements,
            appState: changes.appState,
            files: Object.fromEntries(changes.files.map((f) => [f.id, f])),
          });
          if (this.project?.id !== project.id) {
            return;
          }
          this.baseRevision = meta.revision;
          this.syncedHash = changes.hash;
          this.syncedAppState = changes.appStateKey;
          changes.files.forEach((file) => this.serverFileIds.add(file.id));
          this.project = meta;
          this.upsertProject(meta);
          this.clearPendingEdits();
          appJotaiStore.set(saveStatusAtom, "saved");
          return;
        } catch (putError) {
          let error = putError;
          if (error instanceof ProjectsApiError && error.status === 409) {
            // saved elsewhere since we last looked: merge, then try again
            try {
              await this.pull();
              continue;
            } catch (pullError) {
              error = pullError;
            }
          }
          if (error instanceof ProjectsApiError && error.status === 404) {
            // deleted elsewhere; the next poll opens another project
            return;
          }
          console.error("saving project failed", error);
          appJotaiStore.set(saveStatusAtom, "offline");
          this.schedulePush(RETRY_DELAY);
          return;
        }
      }
    })().finally(() => {
      this.pushing = null;
      if (this.pushQueued) {
        this.pushQueued = false;
        this.schedulePush(0);
      }
    });
    return this.pushing;
  }

  // ---------------------------------------------------------------------------
  // changes from elsewhere
  // ---------------------------------------------------------------------------

  /** merges the server's newer elements into the editor */
  private async pull() {
    const api = this.api;
    const current = this.project;
    if (!api || !current) {
      return;
    }
    const { project, scene } = await projectsApi.getScene(current.id);
    if (
      this.project?.id !== project.id ||
      project.revision <= this.baseRevision
    ) {
      return;
    }
    const local = api.getSceneElementsIncludingDeleted();
    const hadLocalChanges = hashElementsVersion(local) !== this.syncedHash;
    const merged = reconcileElements(
      local,
      restoreElements(scene.elements, null) as RemoteExcalidrawElement[],
      api.getAppState(),
    );

    const known = api.getFiles();
    const newFiles = Object.values(scene.files).filter((f) => !known[f.id]);
    if (newFiles.length) {
      await saveFilesToBrowserStorage(newFiles);
      api.addFiles(newFiles);
    }

    this.baseRevision = project.revision;
    this.serverFileIds = new Set(Object.keys(scene.files));
    this.project = project;
    this.upsertProject(project);
    api.updateScene({
      elements: merged,
      captureUpdate: CaptureUpdateAction.NEVER,
    });
    if (hadLocalChanges) {
      this.syncedHash = null;
      this.schedulePush(0);
    } else {
      this.syncedHash = hashElementsVersion(
        api.getSceneElementsIncludingDeleted(),
      );
    }
  }

  private poll = async () => {
    if (
      !this.enabled ||
      !this.api ||
      !this.project ||
      document.hidden ||
      this.polling ||
      this.switching ||
      this.pushing ||
      this.isCollaborating()
    ) {
      return;
    }
    this.polling = true;
    try {
      const projects = await projectsApi.list();
      appJotaiStore.set(projectsAtom, sortProjects(projects));
      const current = projects.find((p) => p.id === this.project?.id);
      if (!current) {
        this.api.setToast({
          message: `"${this.project.name}" was deleted elsewhere`,
        });
        await this.openAnother(this.project.id);
      } else if (current.revision > this.baseRevision) {
        await this.pull();
      } else if (current.name !== this.project.name) {
        this.project = current;
        this.api.updateScene({
          appState: { name: current.name },
          captureUpdate: CaptureUpdateAction.NEVER,
        });
        document.title = `${current.name} - Excalidraw`;
      }
      if (appJotaiStore.get(saveStatusAtom) === "offline") {
        this.schedulePush(0);
      }
    } catch (error) {
      appJotaiStore.set(saveStatusAtom, "offline");
    } finally {
      this.polling = false;
    }
  };

  // ---------------------------------------------------------------------------
  // helpers
  // ---------------------------------------------------------------------------

  private onVisibilityChange = () => {
    if (document.hidden) {
      this.savePendingEdits();
    } else {
      this.poll();
    }
  };

  /** keeps unsaved edits in browser storage until the server has them */
  private savePendingEdits = () => {
    if (!this.api || !this.project || !this.enabled || this.switching) {
      return;
    }
    const changes = this.collectChanges();
    if (!changes || changes.hash === this.syncedHash) {
      return;
    }
    const pending: PendingEdits = {
      projectId: this.project.id,
      elements: changes.elements,
    };
    storage.set(localStorage, PENDING_KEY, JSON.stringify(pending));
    this.flush();
  };

  private readPendingEdits(): PendingEdits | null {
    try {
      const value = storage.get(localStorage, PENDING_KEY);
      return value ? (JSON.parse(value) as PendingEdits) : null;
    } catch {
      return null;
    }
  }

  private clearPendingEdits() {
    storage.set(localStorage, PENDING_KEY, null);
  }

  private setProject(project: ProjectMeta, scene: ProjectScene) {
    if (this.project?.id !== project.id) {
      this.clearPendingEdits();
    }
    this.project = project;
    this.baseRevision = project.revision;
    this.serverFileIds = new Set(Object.keys(scene.files));
    storage.set(sessionStorage, TAB_PROJECT_KEY, project.id);
    storage.set(localStorage, LAST_PROJECT_KEY, project.id);
    appJotaiStore.set(activeProjectIdAtom, project.id);
    appJotaiStore.set(saveStatusAtom, "saved");
    document.title = `${project.name} - Excalidraw`;
  }

  private upsertProject(project: ProjectMeta) {
    const projects = appJotaiStore.get(projectsAtom);
    appJotaiStore.set(
      projectsAtom,
      sortProjects([project, ...projects.filter((p) => p.id !== project.id)]),
    );
  }
}

export const projectSync = new ProjectSync();
