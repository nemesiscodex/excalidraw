/** Client for the self-hosted projects API (see selfhost/server.ts). */

import type { ExcalidrawElement } from "@excalidraw/element/types";
import type { AppState, BinaryFiles } from "@excalidraw/excalidraw/types";

export type ProjectMeta = {
  id: string;
  name: string;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  revision: number;
};

export type ProjectScene = {
  elements: ExcalidrawElement[];
  appState: Partial<AppState>;
  files: BinaryFiles;
};

export class ProjectsApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const API_BASE = "/api";

const request = async <T>(
  path: string,
  opts: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<T> => {
  const controller = new AbortController();
  const timer = opts.timeoutMs
    ? setTimeout(() => controller.abort(), opts.timeoutMs)
    : null;
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      method: opts.method ?? "GET",
      headers:
        opts.body === undefined
          ? undefined
          : { "content-type": "application/json" },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: controller.signal,
      cache: "no-store",
    });
    const isJSON = res.headers
      .get("content-type")
      ?.startsWith("application/json");
    const data = isJSON ? await res.json() : null;
    if (!res.ok || !isJSON) {
      throw new ProjectsApiError(
        res.status,
        data?.error ?? `request failed (${res.status})`,
        data ?? {},
      );
    }
    return data as T;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
};

export const projectsApi = {
  list: (timeoutMs?: number) =>
    request<{ projects: ProjectMeta[] }>("/projects", { timeoutMs }).then(
      (data) => data.projects,
    ),
  create: (body: {
    name?: string;
    elements?: readonly ExcalidrawElement[];
    appState?: Partial<AppState>;
    files?: BinaryFiles;
  }) => request<ProjectMeta>("/projects", { method: "POST", body }),
  update: (id: string, body: { name?: string; archived?: boolean }) =>
    request<ProjectMeta>(`/projects/${id}`, { method: "PATCH", body }),
  remove: (id: string) =>
    request<{ ok: true }>(`/projects/${id}`, { method: "DELETE" }),
  getScene: (id: string) =>
    request<{ project: ProjectMeta; scene: ProjectScene }>(
      `/projects/${id}/scene`,
    ),
  putScene: (
    id: string,
    body: {
      baseRevision: number;
      elements: readonly ExcalidrawElement[];
      appState: Partial<AppState>;
      files: BinaryFiles;
    },
  ) => request<ProjectMeta>(`/projects/${id}/scene`, { method: "PUT", body }),
};
