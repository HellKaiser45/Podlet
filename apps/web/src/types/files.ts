import { fetchFiles } from "../utils/api/file.api";

type FilesType = Awaited<ReturnType<typeof fetchFiles>>;
export type FileType = FilesType[number];


// The native part kinds the gateway can send natively (image → image_url,
// audio → input_audio, video → video_url). Everything else is "text": the
// gateway still accepts it, it just lands in the workspace instead of a native
// part, so the web app must never reject a file on this label.
export type AttachmentType = "text" | "image" | "audio" | "video";

export type Attachment = {
  name: string,
  type: AttachmentType,
  file: File,
}
