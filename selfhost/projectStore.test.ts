import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  InvalidInputError,
  NotFoundError,
  ProjectStore,
  RevisionConflictError,
} from "./projectStore";

let root: string;
let store: ProjectStore;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "projects-test-"));
  store = new ProjectStore(root);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const live = (elements: { isDeleted?: boolean }[]) =>
  elements.filter((element) => !element.isDeleted);

describe("ProjectStore", () => {
  it("creates projects with uuid ids and lists newest first", async () => {
    const first = await store.create({ name: "  First  " });
    const second = await store.create({});
    expect(first.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.name).toBe("First");
    expect(second.name).toBe("Untitled");
    expect(first.revision).toBe(1);
    await store.putScene(first.id, { baseRevision: 1, elements: [] });
    expect((await store.list()).map((p) => p.id)).toEqual([
      first.id,
      second.id,
    ]);
  });

  it("saves the scene as a regular .excalidraw file", async () => {
    const project = await store.create({
      name: "File",
      elements: [{ id: "a", type: "rectangle" }],
    });
    const file = JSON.parse(
      await fs.readFile(
        path.join(root, "projects", project.id, "scene.excalidraw"),
        "utf8",
      ),
    );
    expect(file.type).toBe("excalidraw");
    expect(file.elements).toEqual([{ id: "a", type: "rectangle" }]);
  });

  it("refuses a save based on an old revision", async () => {
    const project = await store.create({});
    const saved = await store.putScene(project.id, {
      baseRevision: 1,
      elements: [{ id: "a" }],
    });
    expect(saved.revision).toBe(2);
    await expect(
      store.putScene(project.id, { baseRevision: 1, elements: [] }),
    ).rejects.toBeInstanceOf(RevisionConflictError);
    const { scene } = await store.getScene(project.id);
    expect(scene.elements).toEqual([{ id: "a" }]);
  });

  it("keeps uploaded files only while an element uses them", async () => {
    const project = await store.create({});
    const file = { id: "f1", dataURL: "data:image/png;base64,AA" };
    await store.putScene(project.id, {
      baseRevision: 1,
      elements: [{ id: "img", type: "image", fileId: "f1" }],
      files: { f1: file },
    });
    // later saves don't need to resend the file
    await store.putScene(project.id, {
      baseRevision: 2,
      elements: [{ id: "img", type: "image", fileId: "f1", x: 5 }],
    });
    expect((await store.getScene(project.id)).scene.files).toEqual({
      f1: file,
    });
    await store.putScene(project.id, { baseRevision: 3, elements: [] });
    expect((await store.getScene(project.id)).scene.files).toEqual({});
  });

  it("adds agent elements with bumped versions, replacing by id", async () => {
    const project = await store.create({
      elements: [{ id: "a", type: "rectangle", version: 5 }],
    });
    await store.addElements(project.id, {
      elements: [
        { id: "a", type: "ellipse" },
        { id: "b", type: "text" },
      ],
    });
    const { meta, scene } = await store.getScene(project.id);
    expect(meta.revision).toBe(2);
    const byId = Object.fromEntries(scene.elements.map((e) => [e.id, e]));
    expect(byId.a.type).toBe("ellipse");
    expect(byId.a.version).toBe(6);
    expect(byId.b.version).toBe(1);
    expect(typeof byId.b.versionNonce).toBe("number");
  });

  it("replace mode keeps the old elements only as deleted ones", async () => {
    const project = await store.create({
      elements: [{ id: "old", type: "rectangle", version: 2 }],
    });
    await store.addElements(project.id, {
      elements: [{ id: "new", type: "text" }],
      mode: "replace",
    });
    const { scene } = await store.getScene(project.id);
    expect(live(scene.elements).map((e) => (e as any).id)).toEqual(["new"]);
    const old = scene.elements.find((e) => e.id === "old")!;
    expect(old.isDeleted).toBe(true);
    expect(old.version).toBe(3);
  });

  it("deletes elements by id", async () => {
    const project = await store.create({
      elements: [{ id: "a" }, { id: "b" }],
    });
    await store.deleteElements(project.id, { ids: ["a"] });
    const { scene } = await store.getScene(project.id);
    expect(live(scene.elements).map((e) => (e as any).id)).toEqual(["b"]);
  });

  it("renames, archives and moves deleted projects to trash", async () => {
    const project = await store.create({ name: "Old" });
    const updated = await store.update(project.id, {
      name: "New",
      archived: true,
    });
    expect(updated).toMatchObject({ name: "New", archived: true });
    await store.remove(project.id);
    expect(await store.list()).toEqual([]);
    const trash = await fs.readdir(path.join(root, "trash"));
    expect(trash[0].startsWith(project.id)).toBe(true);
    await expect(store.get(project.id)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("rejects bad ids and bad input", async () => {
    await expect(store.get("../../etc")).rejects.toBeInstanceOf(NotFoundError);
    const project = await store.create({});
    await expect(
      store.putScene(project.id, { baseRevision: 1, elements: [{}] }),
    ).rejects.toBeInstanceOf(InvalidInputError);
    await expect(
      store.addElements(project.id, { elements: [], mode: "merge" }),
    ).rejects.toBeInstanceOf(InvalidInputError);
    await expect(
      store.update(project.id, { archived: "yes" }),
    ).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("applies concurrent agent writes one after another", async () => {
    const project = await store.create({});
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        store.addElements(project.id, { elements: [{ id: `e${i}` }] }),
      ),
    );
    const { meta, scene } = await store.getScene(project.id);
    expect(meta.revision).toBe(11);
    expect(scene.elements).toHaveLength(10);
  });
});
