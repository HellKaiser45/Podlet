import asyncio
import base64
import hashlib
import json
import os
import random
import re
import tempfile
from datetime import datetime
from pathlib import Path
from typing import AsyncGenerator, Literal, Optional, Any, Union
from dotenv import load_dotenv
from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from fastapi.responses import JSONResponse
import httpx
from pydantic import BaseModel
import litellm
from litellm import acompletion, CustomStreamWrapper
from litellm.types.utils import ModelResponseStream
from openai.types.chat import ChatCompletionFunctionTool
from litellm.caching.caching import Cache
from litellm.types.caching import LiteLLMCacheType

# ---------------------------------------------------------------------------
# Global cache -- local in-memory. Replace with Redis for multi-process /
# production deployments (adds persistence and shared state across workers).
# ---------------------------------------------------------------------------
litellm.cache = Cache(type=LiteLLMCacheType.LOCAL, ttl=600)


# ---------------------------------------------------------------------------
# Reserved request_body keys
# ---------------------------------------------------------------------------
# Keys Podlet owns on the litellm call: a model's request_body may not set them,
# since overriding (say) messages or stream builds a request litellm cannot run.
RESERVED_REQUEST_BODY_KEYS = (
    "model",
    "messages",
    "stream",
    "tools",
    "functions",
    "input",
    "api_key",
    "api_base",
)


# ---------------------------------------------------------------------------
# Pydantic models
# ---------------------------------------------------------------------------
class LLMConfig(BaseModel):
    provider: str
    model: str
    configpath: str
    base_url: Optional[str] = None
    temperature: Optional[float] = None
    api_key_name: Optional[str] = None
    reasoning_effort: Optional[Literal["low", "medium", "high", "none"]] = None
    # Model-level escape hatch: extra litellm kwargs, shallow-merged per request.
    request_body: Optional[dict] = None

def _resolve_api_key(api_key_name: Optional[str]) -> Optional[str]:
    """api_key to pass to litellm, or None to let litellm resolve its own.

    No api_key_name -> None: litellm looks up the provider's own env var
    (e.g. OPENROUTER_API_KEY) when no api_key is passed. A named variable that
    is missing or empty raises instead of handing litellm an empty string,
    which would surface as an opaque provider 401.
    """
    if not api_key_name:
        return None
    value = os.getenv(api_key_name, "")
    if not value:
        raise ValueError(f"API key variable {api_key_name} is not set in .env")
    return value


class AgentRequest(BaseModel):
    system_prompt: str
    history: list[dict]
    tools: Optional[list[Union[ChatCompletionFunctionTool, dict]]] = None
    response_format: Optional[dict] = None
    config: LLMConfig


# ---------------------------------------------------------------------------
# Transient-error retry policy for streaming LLM calls
# ---------------------------------------------------------------------------
_DEFAULT_BAD_REQUEST_TRANSIENT_PATTERN = (
    r"temporary|timed?\s*out|timeout|try again|overloaded"
)
_DEFAULT_MAX_RETRIES = 2
_DEFAULT_RETRY_BASE_DELAY = 5.0
_DEFAULT_RETRY_BACKOFF_FACTOR = 3.0
_RETRY_MAX_DELAY = 30.0

# Checked before BadRequestError: litellm's ContentPolicyViolationError
# subclasses BadRequestError, and none of these should ever be retried.
_NEVER_RETRY_LLM_ERRORS = (
    litellm.AuthenticationError,
    litellm.NotFoundError,
    litellm.ContextWindowExceededError,
    litellm.ContentPolicyViolationError,
)

_RETRYABLE_LLM_ERRORS = (
    litellm.Timeout,
    litellm.APIConnectionError,
    litellm.RateLimitError,
    litellm.ServiceUnavailableError,
    litellm.InternalServerError,
)


def _get_max_retries() -> int:
    """Read ``PODLET_LLM_MAX_RETRIES`` at call time (tests patch os.environ).

    Invalid or negative values fall back to the default; ``0`` disables
    retrying entirely.
    """
    raw = os.environ.get("PODLET_LLM_MAX_RETRIES")
    if raw is None:
        return _DEFAULT_MAX_RETRIES
    try:
        value = int(raw.strip())
    except (TypeError, ValueError):
        return _DEFAULT_MAX_RETRIES
    if value < 0:
        return _DEFAULT_MAX_RETRIES
    return value


def _get_retry_base_delay() -> float:
    raw = os.environ.get("PODLET_LLM_RETRY_BASE_DELAY")
    if raw is None:
        return _DEFAULT_RETRY_BASE_DELAY
    try:
        return float(raw.strip())
    except (TypeError, ValueError):
        return _DEFAULT_RETRY_BASE_DELAY


def _get_retry_backoff_factor() -> float:
    """Read ``PODLET_LLM_RETRY_BACKOFF_FACTOR`` at call time.

    Missing, unparsable, or non-positive values fall back to the default.
    """
    raw = os.environ.get("PODLET_LLM_RETRY_BACKOFF_FACTOR")
    if raw is None:
        return _DEFAULT_RETRY_BACKOFF_FACTOR
    try:
        value = float(raw.strip())
    except (TypeError, ValueError):
        return _DEFAULT_RETRY_BACKOFF_FACTOR
    if value <= 0:
        return _DEFAULT_RETRY_BACKOFF_FACTOR
    return value


def _get_bad_request_transient_pattern() -> re.Pattern:
    raw = os.environ.get("PODLET_LLM_RETRY_BAD_REQUEST_PATTERN")
    if raw:
        try:
            return re.compile(raw, re.IGNORECASE)
        except re.error:
            print(
                "[llm-retry] invalid PODLET_LLM_RETRY_BAD_REQUEST_PATTERN "
                f"{raw!r}; falling back to default pattern"
            )
    return re.compile(_DEFAULT_BAD_REQUEST_TRANSIENT_PATTERN, re.IGNORECASE)


def _is_retryable_llm_error(exc: Exception) -> bool:
    """Whether a streaming-completion failure is worth retrying.

    Order matters: never-retry classes first, then BadRequestError (whose
    transient-ness depends on the message), then the always-retryable set.
    """
    if isinstance(exc, _NEVER_RETRY_LLM_ERRORS):
        return False
    if isinstance(exc, litellm.BadRequestError):
        return bool(_get_bad_request_transient_pattern().search(str(exc)))
    if isinstance(exc, _RETRYABLE_LLM_ERRORS):
        return True
    if isinstance(exc, litellm.APIError):
        return True
    return False


def _retry_delay(retry_number: int) -> float:
    """Exponential backoff with jitter for the 1-based ``retry_number``.

    ``base * factor ** (retry_number - 1)``, capped at ``_RETRY_MAX_DELAY``
    before the 0.5-1.5 jitter multiplier is applied.
    """
    base = _get_retry_base_delay()
    factor = _get_retry_backoff_factor()
    raw_delay = min(base * (factor ** (retry_number - 1)), _RETRY_MAX_DELAY)
    return raw_delay * random.uniform(0.5, 1.5)


# ---------------------------------------------------------------------------
# AgentConstructor
# ---------------------------------------------------------------------------
class AgentConstructor:
    """Orchestrates streaming LLM calls with multi-turn caching.

    On instantiation a stable *conversation id* is derived from the first
    non-system message so the same conversation is always grouped together
    in logs and cache namespaces.
    """

    def __init__(self, parameters: AgentRequest):
        self.parameters = parameters
        self._conversation_id = self._compute_conversation_id()
        self._setup_environment()

    # ---- helpers -----------------------------------------------------------
    def _setup_environment(self) -> None:
        # override=True: a key changed in .env applies without a service restart.
        load_dotenv(Path(self.parameters.config.configpath) / ".env", override=True)

    def _compute_conversation_id(self) -> str:
        """Stable 32-char hex id derived from the first non-system message.

        Remains constant across every turn within the same conversation.
        Falls back to ``"default"`` when the history is empty.
        """
        first_non_system = next(
            (msg for msg in self.parameters.history if msg.get("role") != "system"),
            None,
        )
        if first_non_system is None:
            return "default"
        content = first_non_system.get("content", "")
        if isinstance(content, list):
            # Flatten list-based content (e.g. OpenAI multimodal blocks)
            content = json.dumps(content, sort_keys=True, default=str)
        return hashlib.sha256(content.encode("utf-8")).hexdigest()[:32]

    def _is_opencode(self) -> bool:
        """OpenCode Go routes via an OpenAI-compatible provider (LiteLLM has
        no native 'opencode' prefix), so detect it by provider name OR by
        base_url pointing at opencode.ai."""
        cfg = self.parameters.config
        if cfg.provider == "opencode":
            return True
        return bool(cfg.base_url and "opencode.ai" in cfg.base_url)

    def _strip_image_parts(self, messages: list[dict]) -> list[dict]:
        """Return a copy of ``messages`` with image payloads removed.

        Hydrated ``see_image`` results put the full base64 image data into
        ``user`` message content arrays. Hashing several MB of base64 into the
        cache-key fingerprint on every request is wasteful, and identical text
        would otherwise produce different keys purely because the pixels
        differ. We keep the ``image_url`` part's *arity* (so adding an image
        still changes the key) but drop the payload.

        This sha256 fingerprint feeds litellm's ``cache_key``; the response
        cache itself is ``caching=True`` with ``ttl=600``. So the key should
        change exactly when the conversation changes, not when the bytes of a
        re-sent image change.

        Only the fingerprint uses this; the real ``messages`` sent to litellm
        are never modified.
        """
        stripped: list[dict] = []
        for msg in messages:
            content = msg.get("content")
            if isinstance(content, list):
                new_content = []
                for part in content:
                    if isinstance(part, dict) and part.get("type") == "image_url":
                        new_content.append(
                            {"type": "image_url", "image_url": {"url": "<image>"}}
                        )
                    else:
                        new_content.append(part)
                stripped.append({**msg, "content": new_content})
            else:
                stripped.append(msg)
        return stripped

    def _build_cache_key(self, messages: list[dict]) -> str:
        """Composite cache key: conversation id + message-content fingerprint.

        The conversation id keeps keys namespaced by conversation; the
        fingerprint ensures each *turn* gets its own cache slot (different
        messages = different key = no stale response returned).

        NOTE: this is passed to litellm as ``cache_key``, NOT
        ``preset_cache_key``. ``preset_cache_key`` is an internal litellm
        bookkeeping kwarg (used to avoid re-hashing between the pre-call
        cache lookup and the post-call cache write); passing it ourselves
        collides with litellm's own internal use of that name and raises
        ``got multiple values for keyword argument 'preset_cache_key'``.
        ``cache_key`` is the supported override -- litellm uses it as-is,
        with no hashing and no internal collision risk.
        """
        # reasoning_effort is part of the key: identical messages at different
        # effort levels must not share a cached response. tools too: toggling
        # tool definitions must not return the cached tool-less answer.
        fingerprint = hashlib.sha256(
            json.dumps(
                [
                    self._strip_image_parts(messages),
                    self.parameters.config.reasoning_effort,
                    self.parameters.tools,
                    self.parameters.config.request_body,
                ],
                sort_keys=True,
                default=str,
            ).encode("utf-8")
        ).hexdigest()[:16]
        return f"{self._conversation_id}:{fingerprint}"

    def _build_cache_control_injection_points(self, messages: list[dict]) -> list[dict]:
        """Return injection points for provider-level prompt caching.

        Strategy (stays within Anthropic's 4-breakpoint limit):
          - System message: always cached (rarely changes).
          - First user message (index 1 after system): anchor that repeats
            every turn.
          - Last message: creates a checkpoint the next turn can resume from.

        NOTE: ``drop_params=True`` only strips unsupported *top-level* params;
        it does NOT remove ``cache_control`` fields once litellm has injected
        them into message payloads. Strict upstream gateways (e.g. OpenCode)
        hard-reject those fields, so ``run_streaming`` only enables injection
        for providers that accept it (see the OpenCode guard there).
        """
        points: list[dict] = [
            {"location": "message", "role": "system"},
            {"location": "message", "index": -1},
        ]
        # Add first user message as an extra anchor if the conversation is
        # long enough to benefit (index 1 = first message after system).
        if len(messages) > 2:
            points.append({"location": "message", "index": 1})
        return points

    # ---- main entry point --------------------------------------------------
    async def run_streaming(
        self, history: list[dict]
    ) -> AsyncGenerator[ModelResponseStream | dict, None]:
        messages = list(history)

        # Ensure a system message is present
        if not any(msg.get("role") == "system" for msg in messages):
            messages.insert(
                0, {"role": "system", "content": self.parameters.system_prompt}
            )

        cfg = self.parameters.config

        # Build kwargs -------------------------------------------------------
        completion_kwargs: dict[str, Any] = {
            "model": f"{cfg.provider}/{cfg.model}",
            "messages": messages,
            "stream": True,
            # Provider-agnostic safety
            "drop_params": True,
            # LiteLLM response-cache layer
            "caching": True,
            "cache_key": self._build_cache_key(messages),
        }

        # Provider-level prompt-cache annotations (Anthropic / OpenAI).
        # NOT for OpenCode Go: its upstream gateway strictly validates the
        # request body and hard-rejects the injected ``cache_control`` fields
        # (drop_params cannot help here -- the fields are already embedded in
        # the message payloads by the time drop_params runs).
        if not self._is_opencode():
            completion_kwargs["cache_control_injection_points"] = (
                self._build_cache_control_injection_points(messages)
            )

        # Optional extras ----------------------------------------------------
        if self.parameters.tools:
            completion_kwargs["tools"] = self.parameters.tools
        if self.parameters.response_format:
            completion_kwargs["response_format"] = self.parameters.response_format
        if cfg.base_url:
            completion_kwargs["api_base"] = cfg.base_url
        if cfg.temperature is not None:
            completion_kwargs["temperature"] = cfg.temperature
        # OpenCode Go: its upstream gateway rejects native reasoning-control
        # params with a 400 ("native reasoning control reasoning_effort is
        # not allowed") -- the reasoning budget is managed server-side by
        # OpenCode. Since the endpoint is served to litellm as a generic
        # openai-compatible provider, litellm considers reasoning_effort a
        # valid OpenAI param and forwards it (drop_params cannot help), so
        # the guard must live here.
        if cfg.reasoning_effort is not None and not self._is_opencode():
            completion_kwargs["reasoning_effort"] = cfg.reasoning_effort
        if cfg.api_key_name:
            api_key = _resolve_api_key(cfg.api_key_name)
            if api_key is not None:
                completion_kwargs["api_key"] = api_key

        # Provider identification headers -----------------------------------
        extra_headers: dict[str, str] = {}
        if cfg.provider == "openrouter":
            # App attribution per OpenRouter specs
            extra_headers.update({
                "HTTP-Referer": "https://github.com/HellKaiser45/Podlet",
                "X-OpenRouter-Title": "Podlet",
            })
        if self._is_opencode():
            # OpenCode subscription compatibility: identify as this app
            # (not a generic SDK) and send a stable per-conversation session
            # id so routing/prompt caching can be optimized.
            extra_headers.update({
                "User-Agent": "Podlet/1.0",
                "x-opencode-session": f"ses_{self._conversation_id}",
            })
        if extra_headers:
            completion_kwargs["extra_headers"] = extra_headers

        # Model-level escape hatch, applied last so it can override what Podlet
        # sends: a top-level shallow merge, nested objects (extra_body) passed
        # through as given. Reserved keys are skipped here as defence in depth;
        # the gateway already rejects them with a 422.
        for key, value in (cfg.request_body or {}).items():
            if key in RESERVED_REQUEST_BODY_KEYS:
                print(
                    f"Ignoring reserved request_body key {key!r} "
                    f"for {cfg.provider}/{cfg.model}"
                )
                continue
            completion_kwargs[key] = value

        # Logging ------------------------------------------------------------
        print(
            f"{datetime.now():%Y-%m-%d %H:%M:%S} | "
            f"Stream started: {cfg.provider}/{cfg.model} | "
            f"conv={self._conversation_id} | "
            f"msg_count={len(messages)}"
        )

        max_retries = _get_max_retries()
        max_attempts = max_retries + 1
        attempt = 0

        try:
            while True:
                attempt += 1
                chunks_yielded = 0
                try:
                    response = await acompletion(**completion_kwargs)
                    if not isinstance(response, CustomStreamWrapper):
                        raise TypeError(
                            f"Expected CustomStreamWrapper, got {type(response).__name__}"
                        )
                    async for chunk in response:
                        chunks_yielded += 1
                        yield chunk
                    break
                except Exception as e:
                    log_line = (
                        f"[llm-retry] attempt {attempt}/{max_attempts} failed "
                        f"({type(e).__name__}): {str(e)[:200]}"
                    )
                    # Once text has reached the user we must not replay the
                    # request: a retry would duplicate the visible prefix.
                    if chunks_yielded > 0:
                        print(f"{log_line} -- not retrying (stream already started)")
                        print(
                            f"Stream error [{cfg.provider}/{cfg.model}]: "
                            f"{type(e).__name__}: {e}"
                        )
                        raise
                    if attempt <= max_retries and _is_retryable_llm_error(e):
                        delay = _retry_delay(attempt)
                        print(f"{log_line} -- retrying in {delay:.1f}s")
                        await asyncio.sleep(delay)
                        continue
                    print(
                        f"Stream error [{cfg.provider}/{cfg.model}]: "
                        f"{type(e).__name__}: {e}"
                    )
                    raise
        finally:
            print(
                f"{datetime.now():%Y-%m-%d %H:%M:%S} | "
                f"Stream closed | conv={self._conversation_id}"
            )


# ---------------------------------------------------------------------------
# Media generation (image / speech / video) -- one endpoint, three kinds
# ---------------------------------------------------------------------------
generation_router = APIRouter()


class GenerateRequest(BaseModel):
    kind: Literal["image", "speech", "video"]
    provider: str
    model: str
    configpath: str
    api_key_name: Optional[str] = None
    base_url: Optional[str] = None
    prompt: str
    voice: Optional[str] = None
    size: Optional[str] = None
    seconds: Optional[str] = None
    extra_body: Optional[dict] = None


async def _download_b64(url: str, default_mime: str) -> tuple[str, str]:
    """Fetch a provider-hosted asset and inline it as base64.

    Generation endpoints return either inline b64 or a short-lived URL; the
    frontend needs the bytes either way, so the URL is resolved server-side.
    """
    async with httpx.AsyncClient(timeout=300) as client:
        resp = await client.get(url)
        resp.raise_for_status()
    mime = resp.headers.get("content-type") or default_mime
    return base64.b64encode(resp.content).decode("utf-8"), mime


def _image_format(mime: str) -> str:
    return "jpeg" if ("jpeg" in mime or "jpg" in mime) else "png"


@generation_router.post("/generate")
async def generate(req: GenerateRequest):
    load_dotenv(Path(req.configpath) / ".env", override=True)

    model = f"{req.provider}/{req.model}"

    common: dict[str, Any] = {}
    if req.base_url:
        common["api_base"] = req.base_url
    # Only pass an api_key when the configured env var actually resolves --
    # litellm should fall back to its own env lookup rather than receive "".
    api_key = _resolve_api_key(req.api_key_name)
    if api_key is not None:
        common["api_key"] = api_key
    if req.extra_body:
        common["extra_body"] = req.extra_body

    try:
        if req.kind == "image":
            resp = await litellm.aimage_generation(
                prompt=req.prompt, model=model, **common
            )
            item = resp.data[0]
            b64 = getattr(item, "b64_json", None)
            if b64:
                mime = "image/png"
            elif getattr(item, "url", None):
                b64, mime = await _download_b64(item.url, "image/png")
            else:
                raise ValueError("image response has neither b64_json nor url")
            fmt = _image_format(mime)

        elif req.kind == "speech":
            speech_kwargs: dict[str, Any] = dict(common)
            speech_kwargs["model"] = model
            speech_kwargs["input"] = req.prompt
            if req.voice:
                speech_kwargs["voice"] = req.voice
            # HttpxBinaryResponseContent: .content is the raw audio bytes
            resp = await litellm.aspeech(**speech_kwargs)
            b64 = base64.b64encode(resp.content).decode("utf-8")
            mime = resp.headers.get("content-type") or "audio/mp3"
            fmt = mime.split("/")[1]

        else:  # video
            video_kwargs: dict[str, Any] = dict(common)
            video_kwargs["model"] = model
            video_kwargs["prompt"] = req.prompt
            if req.seconds:
                video_kwargs["seconds"] = req.seconds
            if req.size:
                video_kwargs["size"] = req.size
            resp = await litellm.avideo_generation(**video_kwargs)
            item = resp.data[0]
            content = getattr(item, "content", None)
            if isinstance(content, (bytes, bytearray)):
                b64 = base64.b64encode(bytes(content)).decode("utf-8")
                mime = "video/mp4"
            elif getattr(item, "url", None):
                b64, mime = await _download_b64(item.url, "video/mp4")
            else:
                raise ValueError("video response has neither bytes nor url")
            fmt = mime.split("/")[1]

    except Exception as e:
        # No retry and no model substitution: a broken generation must be
        # visible to the caller, not silently swapped for another model.
        print(f"Generation error [{req.kind} {model}]: {type(e).__name__}: {e}")
        return JSONResponse(
            status_code=502,
            content={"ok": False, "error": f"{type(e).__name__}: {e}"},
        )

    return {
        "ok": True,
        "kind": req.kind,
        "model": model,
        "mime": mime,
        "format": fmt,
        "b64": b64,
    }


# ---------------------------------------------------------------------------
# Speech-to-text (local faster-whisper on CPU)
# ---------------------------------------------------------------------------
transcription_router = APIRouter()

# Only these sizes are accepted; a typo'd model name must fail loudly instead of
# silently downloading a different one.
_ALLOWED_WHISPER_MODELS = ("tiny", "base", "small")

# One loaded WhisperModel per name, process lifetime. The `base` model is ~380MB
# resident and a cold load is ~0.8s -- loading it per request would make every
# utterance pay that again.
_whisper_models: dict[str, Any] = {}


def _get_whisper_model(name: str) -> Any:
    """Memoized WhisperModel for `name` (CPU / int8).

    Imported lazily so a missing/broken faster-whisper install surfaces as a 500
    on this endpoint instead of preventing the whole service from starting.
    """
    cached = _whisper_models.get(name)
    if cached is not None:
        return cached
    from faster_whisper import WhisperModel

    model = WhisperModel(name, device="cpu", compute_type="int8")
    _whisper_models[name] = model
    return model


@transcription_router.post("/transcribe")
async def transcribe(
    file: UploadFile = File(...),
    language: Optional[str] = Form(None),
    model: str = Form("base"),
):
    """Transcribe one uploaded audio file. Errors are returned, never swallowed."""
    if model not in _ALLOWED_WHISPER_MODELS:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Unsupported model {model!r}; allowed: "
                f"{', '.join(_ALLOWED_WHISPER_MODELS)}"
            ),
        )

    try:
        from faster_whisper import decode_audio
    except Exception as e:  # noqa: BLE001 -- surfaced verbatim to the caller
        print(f"Transcription unavailable: {type(e).__name__}: {e}")
        raise HTTPException(
            status_code=500,
            detail=f"faster-whisper is unavailable: {type(e).__name__}: {e}",
        )

    try:
        whisper = _get_whisper_model(model)
    except Exception as e:  # noqa: BLE001
        # Model download / load failure: a real 500, not an empty transcript.
        print(f"Whisper model load failed [{model}]: {type(e).__name__}: {e}")
        raise HTTPException(
            status_code=500,
            detail=f"Could not load whisper model {model!r}: {type(e).__name__}: {e}",
        )

    data = await file.read()
    tmp_path: Optional[str] = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".audio", delete=False) as tmp:
            tmp.write(data)
            tmp_path = tmp.name

        # faster-whisper decodes through PyAV itself (no ffmpeg subprocess);
        # undecodable input is the caller's fault -> 400.
        try:
            audio = decode_audio(tmp_path)
        except Exception as e:  # noqa: BLE001
            print(f"Audio decode failed: {type(e).__name__}: {e}")
            raise HTTPException(
                status_code=400,
                detail=f"Could not decode audio: {type(e).__name__}: {e}",
            )

        try:
            segments, info = whisper.transcribe(
                audio,
                language=language or None,
                beam_size=1,
                vad_filter=False,
            )
            # `segments` is a lazy generator -- iterate inside the try so a
            # decoding failure mid-stream is reported, not half-returned.
            text = "".join(segment.text for segment in segments).strip()
        except HTTPException:
            raise
        except Exception as e:  # noqa: BLE001
            print(f"Transcription failed [{model}]: {type(e).__name__}: {e}")
            raise HTTPException(
                status_code=500,
                detail=f"Transcription failed: {type(e).__name__}: {e}",
            )
    finally:
        if tmp_path is not None:
            try:
                os.remove(tmp_path)
            except OSError as e:
                print(f"Could not remove temp audio {tmp_path}: {e}")

    return {
        "text": text,
        "language": info.language,
        "language_probability": info.language_probability,
        "model": model,
        "duration_seconds": info.duration,
    }

