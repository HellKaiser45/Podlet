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

function stripBasePath(name: string, basePath: string): string | null {
  if (!basePath) return name;
  const prefixes = basePath.endsWith('/') ? [basePath] : [basePath, `${basePath}/`];
  for (const prefix of prefixes) {
    if (name.startsWith(prefix)) return name.slice(prefix.length);
  }
  return null;
}

/**
 * @param basePath when the entries of a nested level are still relative to the
 * root of the request, pass the folder being expanded so its own name is
 * stripped from every entry before the level is mounted.
 */
export function buildFileTree(files: FileItemLike[], basePath?: string): TreeNode[] {
  const root: TreeNode[] = [];
  // Every fullPath stays relative to the virtual root: the stripped basePath is
  // prepended again so `fetchLevel`/download can rebuild `<root>/<fullPath>`.
  const trimmedBase = (basePath ?? '').replace(/\/+$/, '');
  const pathPrefix = trimmedBase ? `${trimmedBase}/` : '';

  for (const entry of files) {
    const name = stripBasePath(entry.name, basePath ?? '');
    if (name === null) continue;
    const file = { ...entry, name };
    const segments = name.split('/').filter(Boolean);
    if (segments.length === 0) continue;
    let currentLevel = root;

    // A synthetic directory row (HEAVY build output) is a leaf folder: it
    // carries counts and size and has no children to build.
    if (file.isDir && typeof file.fileCount === 'number') {
      const last = segments.length - 1;
      for (let i = 0; i < last; i++) {
        const segment = segments[i];
        let folder = currentLevel.find(n => n.type === 'folder' && n.name === segment);
        if (!folder) {
          folder = {
            name: segment,
            fullPath: pathPrefix + segments.slice(0, i + 1).join('/'),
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
        fullPath: pathPrefix + segments.join('/'),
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

    // A real folder row has isDir but no fileCount: it is expandable, and its
    // children are fetched when it is first expanded.
    if (file.isDir) {
      for (let i = 0; i < segments.length; i++) {
        const segment = segments[i];
        const isLast = i === segments.length - 1;
        const fullPath = pathPrefix + segments.slice(0, i + 1).join('/');
        let folder = currentLevel.find(n => n.type === 'folder' && n.name === segment);
        if (!folder) {
          folder = {
            name: segment,
            fullPath,
            vpath: isLast ? file.vpath : '',
            type: 'folder',
            children: [],
          };
          currentLevel.push(folder);
        }
        if (isLast) {
          folder.vpath = file.vpath;
          folder.id = file.id;
          folder.unloaded = true;
        }
        currentLevel = folder.children;
      }
      continue;
    }

    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      const isFile = i === segments.length - 1;
      const fullPath = pathPrefix + segments.slice(0, i + 1).join('/');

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
