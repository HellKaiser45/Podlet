import { test, expect } from "bun:test";
import { buildFileTree, type FileItemLike } from "./file-tree";

const realFolder: FileItemLike = {
  name: "apps/",
  vpath: "workspace/apps/",
  id: "dir-apps",
  type: "text",
  isDir: true,
  bytes: 900,
};

const heavyRow: FileItemLike = {
  name: "web/",
  vpath: "workspace/web/",
  id: "heavy-web",
  type: "text",
  isDir: true,
  bytes: 2,
  fileCount: 2,
};

const file: FileItemLike = {
  name: "package.json",
  vpath: "workspace/package.json",
  id: "file-package-json",
  type: "text",
};

test("real folder (isDir, no fileCount) is an expandable unloaded folder", () => {
  const tree = buildFileTree([realFolder]);

  expect(tree).toHaveLength(1);
  const apps = tree[0]!;
  expect(apps.type).toBe("folder");
  expect(apps.name).toBe("apps");
  expect(apps.fullPath).toBe("apps");
  expect(apps.unloaded).toBe(true);
  expect(apps.isDir).toBeFalsy();
  expect(apps.fileCount).toBeUndefined();
  expect(apps.children).toHaveLength(0);

  // A nested real-folder row still marks the folder itself unloaded.
  const nested = buildFileTree([{ ...realFolder, name: "src/lib/" }])[0]!;
  expect(nested.name).toBe("src");
  expect(nested.children.map(n => n.name)).toEqual(["lib"]);
  expect(nested.children[0]!.unloaded).toBe(true);
  expect(nested.type).toBe("folder");
});

test("synthetic HEAVY row (isDir with fileCount) is a non-expandable leaf folder", () => {
  const tree = buildFileTree([heavyRow]);

  expect(tree).toHaveLength(1);
  const node = tree[0]!;
  expect(node.type).toBe("folder");
  expect(node.name).toBe("web");
  expect(node.fullPath).toBe("web");
  expect(node.isDir).toBe(true);
  expect(node.fileCount).toBe(2);
  expect(node.bytes).toBe(2);
  expect(node.unloaded).toBeFalsy();
  expect(node.children).toHaveLength(0);
});

test("file is a leaf and not expandable", () => {
  const tree = buildFileTree([file]);

  expect(tree).toHaveLength(1);
  const node = tree[0]!;
  expect(node.type).toBe("file");
  expect(node.name).toBe("package.json");
  expect(node.id).toBe("file-package-json");
  expect(node.unloaded).toBeFalsy();
  expect(node.children).toHaveLength(0);
});

test("nested level with basePath mounts relative to the expanded folder", () => {
  const entries: FileItemLike[] = [
    { ...realFolder, name: "Podlet/apps/" },
    { ...file, name: "Podlet/package.json" },
  ];

  const tree = buildFileTree(entries, "Podlet/");

  expect(tree.map(n => n.name)).toEqual(["apps", "package.json"]);
  expect(tree.some(n => n.name === "Podlet")).toBe(false);
});

test("basePath strips the name but keeps fullPath relative to the virtual root", () => {
  const tree = buildFileTree(
    [
      {
        name: "Podlet/apps/web/",
        isDir: true,
        vpath: "workspace/Podlet/apps/web/",
        id: "workspace/Podlet/apps/web/",
        type: "text",
      },
    ],
    "Podlet/apps/",
  );

  expect(tree).toHaveLength(1);
  const web = tree[0]!;
  expect(web.name).toBe("web");
  expect(web.fullPath).toBe("Podlet/apps/web");
  expect(web.unloaded).toBe(true);
});

test("basePath on a file keeps its fullPath relative to the virtual root", () => {
  const tree = buildFileTree(
    [
      {
        name: "Podlet/apps/package.json",
        vpath: "workspace/Podlet/apps/package.json",
        id: "workspace/Podlet/apps/package.json",
        type: "text",
      },
    ],
    "Podlet/apps/",
  );

  expect(tree).toHaveLength(1);
  const node = tree[0]!;
  expect(node.name).toBe("package.json");
  expect(node.fullPath).toBe("Podlet/apps/package.json");
  expect(node.vpath).toBe("workspace/Podlet/apps/package.json");
});

test("basePath without a trailing slash gives the same result", () => {
  const folder = buildFileTree(
    [
      {
        name: "Podlet/apps/web/",
        isDir: true,
        vpath: "workspace/Podlet/apps/web/",
        id: "workspace/Podlet/apps/web/",
        type: "text",
      },
    ],
    "Podlet/apps",
  )[0]!;
  expect(folder.name).toBe("web");
  expect(folder.fullPath).toBe("Podlet/apps/web");
  expect(folder.unloaded).toBe(true);

  const doc = buildFileTree(
    [
      {
        name: "Podlet/apps/package.json",
        vpath: "workspace/Podlet/apps/package.json",
        id: "workspace/Podlet/apps/package.json",
        type: "text",
      },
    ],
    "Podlet/apps",
  )[0]!;
  expect(doc.name).toBe("package.json");
  expect(doc.fullPath).toBe("Podlet/apps/package.json");
  expect(doc.vpath).toBe("workspace/Podlet/apps/package.json");
});

test("nested level without basePath keeps the old behaviour", () => {
  const entries: FileItemLike[] = [
    { ...realFolder, name: "Podlet/apps/" },
    { ...file, name: "Podlet/package.json" },
  ];

  const tree = buildFileTree(entries);

  expect(tree.map(n => n.name)).toEqual(["Podlet"]);
  const podlet = tree[0]!;
  expect(podlet.type).toBe("folder");
  expect(podlet.children.map(n => n.name)).toEqual(["apps", "package.json"]);
});