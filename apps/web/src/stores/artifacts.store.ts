import { createSignal } from "solid-js";

// Virtual paths of images the next generation should use as input ("Animate"
// on a finished image, or a manual reference chip). Lives here rather than in
// the composer because the artifact card sets it from inside the transcript.
const [referencePaths, setReferencePaths] = createSignal<string[]>([]);

export { referencePaths };

export function addReference(path: string): void {
  if (!path) return;
  setReferencePaths((prev) => (prev.includes(path) ? prev : [...prev, path]));
}

export function removeReference(path: string): void {
  setReferencePaths((prev) => prev.filter((p) => p !== path));
}

export function clearReferences(): void {
  setReferencePaths([]);
}
