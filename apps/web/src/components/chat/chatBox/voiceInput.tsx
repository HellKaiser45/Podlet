import { createSignal, onCleanup, Show } from "solid-js";
import IconWrapper from "../../ui/iconWrapper";
import { state } from "../../../stores/chat.store";
import { setAttachmentError } from "../../../stores/attachements.store";
import { appendToDraft } from "../../../stores/composer.store";
import { api } from "../../../utils/api/share.api";
import { asJson } from "../../../utils/api/http";

// First entry the browser supports wins. Firefox gives webm/opus, Safari mp4;
// the Web Speech API is deliberately not used (it needs a cloud service and is
// unsupported in several of these browsers).
const MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
  "audio/ogg;codecs=opus",
];

type Phase = "idle" | "recording" | "transcribing";

function extensionFor(mime: string): string {
  if (mime.startsWith("audio/mp4")) return "mp4";
  if (mime.startsWith("audio/ogg")) return "ogg";
  return "webm";
}

function formatElapsed(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export default function VoiceInput() {
  const [phase, setPhase] = createSignal<Phase>("idle");
  const [elapsed, setElapsed] = createSignal(0);

  let recorder: MediaRecorder | null = null;
  let stream: MediaStream | null = null;
  let chunks: Blob[] = [];
  let timer: number | undefined;

  function clearTimer() {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  /** Release the microphone. Safe to call repeatedly. */
  function releaseMic() {
    clearTimer();
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
    recorder = null;
    chunks = [];
  }

  onCleanup(releaseMic);

  function pickMime(): string | undefined {
    if (typeof MediaRecorder === "undefined") return undefined;
    return MIME_CANDIDATES.find((mime) => MediaRecorder.isTypeSupported(mime));
  }

  async function startRecording() {
    setAttachmentError(null);

    if (window.isSecureContext === false || !navigator.mediaDevices) {
      setAttachmentError(
        "Voice input needs a secure (HTTPS) connection. On the computer running Podlet open the \"Use on your phone\" panel and scan the HTTPS link instead — accept the browser warning once.",
      );
      return;
    }

    if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices.getUserMedia) {
      setAttachmentError(
        "This browser cannot record audio: MediaRecorder/getUserMedia is unavailable",
      );
      return;
    }

    const mime = pickMime();
    if (!mime) {
      setAttachmentError(
        `No supported recording format — this browser rejected all of: ${MIME_CANDIDATES.join(", ")}`,
      );
      return;
    }

    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      // Permission denied / no device: report the real reason, don't throw.
      releaseMic();
      setAttachmentError(`Microphone unavailable: ${messageOf(err)}`);
      return;
    }

    try {
      chunks = [];
      const rec = new MediaRecorder(stream, { mimeType: mime });
      recorder = rec;
      rec.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      };
      rec.onerror = (event) => {
        releaseMic();
        setPhase("idle");
        const cause = event instanceof ErrorEvent ? event.error : event;
        setAttachmentError(`Recording failed: ${messageOf(cause)}`);
      };
      rec.onstop = () => {
        void transcribe(mime);
      };
      rec.start();
      setElapsed(0);
      setPhase("recording");
      timer = window.setInterval(() => setElapsed((s) => s + 1), 1000);
    } catch (err) {
      releaseMic();
      setPhase("idle");
      setAttachmentError(`Could not start recording: ${messageOf(err)}`);
    }
  }

  function stopRecording() {
    clearTimer();
    const rec = recorder;
    if (!rec || rec.state === "inactive") {
      releaseMic();
      setPhase("idle");
      return;
    }
    setPhase("transcribing");
    // onstop fires once the last chunk has been delivered, which is where
    // transcription is kicked off.
    rec.stop();
  }

  async function transcribe(mime: string) {
    const blob = new Blob(chunks, { type: mime });
    const activeStream = stream;
    try {
      if (blob.size === 0) {
        setAttachmentError("Recording produced no audio data");
        return;
      }

      // The gateway takes `file` as a multipart part; Eden builds the
      // FormData itself when the body carries a File.
      const audio = new File([blob], `recording.${extensionFor(mime)}`, { type: mime });
      const { data, error } = await api.transcribe.post({ file: audio });

      if (error) {
        // Real server error, verbatim (FastAPI uses `detail`, the gateway `error`).
        const payload = asJson(error.value);
        const detail = payload ? (payload.error ?? payload.detail) : null;
        const status = typeof error.status === "number" ? error.status : 0;
        setAttachmentError(
          typeof detail === "string" ? detail : `Transcription failed (HTTP ${status})`,
        );
        return;
      }

      const text = asJson(data)?.text;
      if (typeof text !== "string") {
        setAttachmentError(
          `Unexpected transcription response: ${JSON.stringify(data).slice(0, 200)}`,
        );
        return;
      }

      const transcript = text.trim();
      if (transcript === "") {
        setAttachmentError("Transcription returned no speech — the recording may be silent");
        return;
      }

      // Insert, never send: the user reviews the text before hitting ENTER.
      appendToDraft(transcript);
    } catch (err) {
      setAttachmentError(`Transcription request failed: ${messageOf(err)}`);
    } finally {
      activeStream?.getTracks().forEach((track) => track.stop());
      releaseMic();
      setPhase("idle");
    }
  }

  function toggle() {
    if (state.status === "running") return;
    if (phase() === "recording") {
      stopRecording();
      return;
    }
    if (phase() === "transcribing") return;
    void startRecording();
  }

  const title = () => {
    if (phase() === "recording") return "Stop recording and transcribe";
    if (phase() === "transcribing") return "Transcribing the recording";
    return "Record a voice message and insert the transcript";
  };

  return (
    <button
      type="button"
      onClick={toggle}
      disabled={state.status === "running"}
      title={title()}
      class="btn btn-outline btn-secondary btn-sm shrink-0"
      classList={{
        "btn-circle": phase() !== "transcribing",
        "btn-error": phase() === "recording",
        "px-2": phase() === "transcribing",
        "btn-disabled": state.status === "running",
      }}
    >
      <Show
        when={phase() === "recording"}
        fallback={
          <Show
            when={phase() === "transcribing"}
            fallback={
              <IconWrapper class="size-4">
                <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <path
                    d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Z"
                    fill="currentColor"
                  />
                  <path
                    d="M18 12a6 6 0 0 1-12 0H4a8 8 0 0 0 7 7.93V22h2v-2.07A8 8 0 0 0 20 12h-2Z"
                    fill="currentColor"
                  />
                </svg>
              </IconWrapper>
            }
          >
            <span class="text-[8px] leading-none tracking-tight font-mono">TRANSCRIBING…</span>
          </Show>
        }
      >
        <span class="flex flex-col items-center leading-none">
          <IconWrapper class="size-4">
            <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
              <path
                d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Z"
                fill="currentColor"
              />
              <path
                d="M18 12a6 6 0 0 1-12 0H4a8 8 0 0 0 7 7.93V22h2v-2.07A8 8 0 0 0 20 12h-2Z"
                fill="currentColor"
              />
            </svg>
          </IconWrapper>
          <span class="text-[8px] font-mono mt-0.5">{formatElapsed(elapsed())}</span>
        </span>
      </Show>
    </button>
  );
}