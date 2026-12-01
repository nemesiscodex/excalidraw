import clsx from "clsx";
import { useMemo, useState } from "react";

import { useExcalidrawAPI } from "@excalidraw/excalidraw";
import ConfirmDialog from "@excalidraw/excalidraw/components/ConfirmDialog";
import DropdownMenu from "@excalidraw/excalidraw/components/dropdownMenu/DropdownMenu";
import {
  createIcon,
  DotsHorizontalIcon,
  pencilIcon,
  PlusIcon,
  TrashIcon,
} from "@excalidraw/excalidraw/components/icons";

import { useAtomValue } from "../app-jotai";

import {
  activeProjectIdAtom,
  projectsAtom,
  projectSync,
  saveStatusAtom,
} from "./projectSync";

import "./ProjectsPanel.scss";

import type { ProjectMeta } from "./projectsApi";

export const PROJECTS_SIDEBAR_TAB = "projects";

const iconProps = {
  width: 24,
  height: 24,
  fill: "none",
  strokeWidth: 1.5,
  stroke: "currentColor",
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;

export const projectsIcon = createIcon(
  <g>
    <path d="M5 4h4l3 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-11a2 2 0 0 1 2 -2" />
  </g>,
  iconProps,
);

const archiveIcon = createIcon(
  <g>
    <path d="M3 4m0 2a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v0a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2z" />
    <path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2 -2v-10" />
    <path d="M10 12l4 0" />
  </g>,
  iconProps,
);

const restoreIcon = createIcon(
  <g>
    <path d="M9 14l-4 -4l4 -4" />
    <path d="M5 10h11a4 4 0 1 1 0 8h-1" />
  </g>,
  iconProps,
);

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const formatEdited = (timestamp: number, now = Date.now()) => {
  const ago = now - timestamp;
  if (ago < MINUTE) {
    return "edited just now";
  }
  if (ago < HOUR) {
    return `edited ${Math.floor(ago / MINUTE)} min ago`;
  }
  if (ago < DAY) {
    return `edited ${Math.floor(ago / HOUR)} h ago`;
  }
  if (ago < 2 * DAY) {
    return "edited yesterday";
  }
  return `edited ${new Date(timestamp).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year:
      new Date(timestamp).getFullYear() === new Date(now).getFullYear()
        ? undefined
        : "numeric",
  })}`;
};

const useRunner = () => {
  const excalidrawAPI = useExcalidrawAPI();
  return async (task: () => Promise<unknown>) => {
    try {
      await task();
    } catch (error: any) {
      console.error(error);
      excalidrawAPI?.setToast({
        message: `Couldn't update projects: ${error?.message ?? error}`,
        closable: true,
        duration: 5000,
      });
    }
  };
};

const ProjectRow = ({
  project,
  isActive,
  onDelete,
}: {
  project: ProjectMeta;
  isActive: boolean;
  onDelete: (project: ProjectMeta) => void;
}) => {
  const run = useRunner();
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);

  const finishRename = (value: string) => {
    setRenaming(false);
    const name = value.trim();
    if (name && name !== project.name) {
      run(() => projectSync.rename(project.id, name));
    }
  };

  return (
    <li
      className={clsx("projects-panel__row", {
        "is-active": isActive,
        "is-archived": project.archived,
      })}
      data-testid={`project-row-${project.id}`}
    >
      {renaming ? (
        <input
          className="projects-panel__rename"
          defaultValue={project.name}
          autoFocus
          aria-label="Project name"
          onFocus={(event) => event.currentTarget.select()}
          onBlur={(event) => finishRename(event.currentTarget.value)}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Enter") {
              event.currentTarget.blur();
            } else if (event.key === "Escape") {
              setRenaming(false);
            }
          }}
        />
      ) : (
        <button
          type="button"
          className="projects-panel__open"
          onClick={() => run(() => projectSync.open(project.id))}
          aria-current={isActive ? "true" : undefined}
          title={isActive ? "Open now" : `Open ${project.name}`}
        >
          <span className="projects-panel__name">{project.name}</span>
          <span className="projects-panel__meta">
            {formatEdited(project.updatedAt)}
          </span>
        </button>
      )}
      <DropdownMenu open={menuOpen}>
        <DropdownMenu.Trigger
          className="projects-panel__menu-trigger"
          onToggle={() => setMenuOpen(!menuOpen)}
          title="Project actions"
        >
          {DotsHorizontalIcon}
        </DropdownMenu.Trigger>
        <DropdownMenu.Content
          className="projects-panel__menu"
          onClickOutside={() => setMenuOpen(false)}
          onSelect={() => setMenuOpen(false)}
        >
          <DropdownMenu.Item
            icon={pencilIcon}
            onSelect={() => setRenaming(true)}
          >
            Rename
          </DropdownMenu.Item>
          {project.archived ? (
            <DropdownMenu.Item
              icon={restoreIcon}
              onSelect={() =>
                run(() => projectSync.setArchived(project.id, false))
              }
            >
              Restore from archive
            </DropdownMenu.Item>
          ) : (
            <DropdownMenu.Item
              icon={archiveIcon}
              onSelect={() =>
                run(() => projectSync.setArchived(project.id, true))
              }
            >
              Archive
            </DropdownMenu.Item>
          )}
          <DropdownMenu.Item
            icon={TrashIcon}
            onSelect={() => onDelete(project)}
            className="projects-panel__delete"
          >
            Delete…
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu>
    </li>
  );
};

export const ProjectsPanel = () => {
  const run = useRunner();
  const projects = useAtomValue(projectsAtom);
  const activeId = useAtomValue(activeProjectIdAtom);
  const saveStatus = useAtomValue(saveStatusAtom);
  const [newName, setNewName] = useState("");
  const [query, setQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [toDelete, setToDelete] = useState<ProjectMeta | null>(null);

  const { open, archived } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = q
      ? projects.filter((p) => p.name.toLowerCase().includes(q))
      : projects;
    return {
      open: matches.filter((p) => !p.archived),
      archived: matches.filter((p) => p.archived),
    };
  }, [projects, query]);

  const create = (event: React.FormEvent) => {
    event.preventDefault();
    const name = newName.trim() || "Untitled";
    setNewName("");
    setQuery("");
    run(() => projectSync.create(name));
  };

  const renderRow = (project: ProjectMeta) => (
    <ProjectRow
      key={project.id}
      project={project}
      isActive={project.id === activeId}
      onDelete={setToDelete}
    />
  );

  return (
    <div className="projects-panel">
      <div className="projects-panel__header">
        <h2 className="projects-panel__title">Projects</h2>
        <span
          className={clsx("projects-panel__status", `is-${saveStatus}`)}
          role="status"
        >
          {saveStatus === "saving"
            ? "Saving…"
            : saveStatus === "offline"
            ? "Not saved: server unreachable"
            : "Saved"}
        </span>
      </div>

      <form className="projects-panel__create" onSubmit={create}>
        <input
          value={newName}
          onChange={(event) => setNewName(event.target.value)}
          onKeyDown={(event) => event.stopPropagation()}
          placeholder="New project name"
          aria-label="New project name"
        />
        <button type="submit" title="Create a project and open it">
          {PlusIcon}
          <span>Create</span>
        </button>
      </form>

      {projects.length > 6 && (
        <input
          className="projects-panel__search"
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => event.stopPropagation()}
          placeholder="Search projects"
          aria-label="Search projects"
        />
      )}

      <ul className="projects-panel__list">{open.map(renderRow)}</ul>
      {!open.length && (
        <p className="projects-panel__empty">
          {query ? "No projects match." : "No open projects."}
        </p>
      )}

      {archived.length > 0 && (
        <div className="projects-panel__archived">
          <button
            type="button"
            className="projects-panel__archived-toggle"
            aria-expanded={showArchived}
            onClick={() => setShowArchived(!showArchived)}
          >
            {showArchived ? "▾" : "▸"} Archived ({archived.length})
          </button>
          {showArchived && (
            <ul className="projects-panel__list">{archived.map(renderRow)}</ul>
          )}
        </div>
      )}

      {toDelete && (
        <ConfirmDialog
          title={`Delete "${toDelete.name}"?`}
          confirmText="Delete"
          onCancel={() => setToDelete(null)}
          onConfirm={() => {
            const project = toDelete;
            setToDelete(null);
            run(() => projectSync.remove(project.id));
          }}
        >
          <p>
            The project disappears from this list on every device. Its file is
            kept in the server's trash folder.
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
};

/** button with the open project's name; opens the projects panel */
export const ProjectsTrigger = ({ onOpen }: { onOpen: () => void }) => {
  const projects = useAtomValue(projectsAtom);
  const activeId = useAtomValue(activeProjectIdAtom);
  const active = projects.find((p) => p.id === activeId);
  if (!active) {
    return null;
  }
  return (
    <button
      type="button"
      className="projects-trigger"
      onClick={onOpen}
      title="Projects"
    >
      {projectsIcon}
      <span className="projects-trigger__name">{active.name}</span>
    </button>
  );
};
