export interface TreeNode {
  name: string;
  fullPath: string;
  vpath: string;
  type: 'folder' | 'file';
  id?: string;
  fileType?: 'text' | 'image';
  /** A synthetic directory row (HEAVY build output): never expanded client-side. */
  isDir?: boolean;
  fileCount?: number;
  bytes?: number;
  /** Real folder whose children were not delivered with this level. */
  unloaded?: boolean;
  children: TreeNode[];
}

export interface FileItemLike {
  name: string;
  vpath: string;
  id: string;
  type: 'text' | 'image';
  isDir?: boolean;
  fileCount?: number;
  bytes?: number;
}

export function buildFileTree(files: FileItemLike[]): TreeNode[] {
  const root: TreeNode[] = [];

  for (const file of files) {
    const segments = file.name.split('/').filter(Boolean);
    let currentLevel = root;

    // A synthetic directory row (HEAVY build output) is a leaf folder: it
    // carries counts and size and has no children to build.
    if (file.isDir) {
      const last = segments.length - 1;
      for (let i = 0; i < last; i++) {
        const segment = segments[i];
        let folder = currentLevel.find(n => n.type === 'folder' && n.name === segment);
        if (!folder) {
          folder = {
            name: segment,
            fullPath: segments.slice(0, i + 1).join('/'),
            vpath: '',
            type: 'folder',
            children: [],
          };
          currentLevel.push(folder);
        }
        currentLevel = folder.children;
      }
      currentLevel.push({
        name: segments[last] ?? file.name,
        fullPath: segments.join('/'),
        vpath: file.vpath,
        type: 'folder',
        id: file.id,
        isDir: true,
        fileCount: file.fileCount,
        bytes: file.bytes,
        children: [],
      });
      continue;
    }

    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      const isFile = i === segments.length - 1;
      const fullPath = segments.slice(0, i + 1).join('/');

      if (isFile) {
        currentLevel.push({
          name: segment,
          fullPath,
          vpath: file.vpath,
          type: 'file',
          id: file.id,
          fileType: file.type,
          children: [],
        });
      } else {
        let folder = currentLevel.find(n => n.type === 'folder' && n.name === segment);
        if (!folder) {
          folder = {
            name: segment,
            fullPath,
            vpath: '',
            type: 'folder',
            children: [],
          };
          currentLevel.push(folder);
        }
        currentLevel = folder.children;
      }
    }
  }

  return sortTree(root);
}

function sortTree(nodes: TreeNode[]): TreeNode[] {
  return nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
    return a.name.localeCompare(b.name);
  }).map(node => {
    if (node.type === 'folder') {
      return { ...node, children: sortTree(node.children) };
    }
    return node;
  });
}

/** `<root>/<fullPath>` for a folder node, the id used by the gateway routes. */
export function folderVPath(root: string, fullPath: string): string {
  return `${root}/${fullPath}`;
}

export function searchTree(nodes: TreeNode[], query: string): TreeNode[] {
  if (!query.trim()) return nodes;

  const lower = query.toLowerCase();
  const result: TreeNode[] = [];

  for (const node of nodes) {
    if (node.type === 'file') {
      if (node.name.toLowerCase().includes(lower) || node.fullPath.toLowerCase().includes(lower)) {
        result.push(node);
      }
    } else {
      const matchingChildren = searchTree(node.children, query);
      if (matchingChildren.length > 0 || node.name.toLowerCase().includes(lower)) {
        result.push({ ...node, children: matchingChildren });
      }
    }
  }

  return result;
}

export function countFiles(nodes: TreeNode[]): number {
  let count = 0;
  for (const node of nodes) {
    if (node.type === 'file') count++;
    else count += countFiles(node.children);
  }
  return count;
}
