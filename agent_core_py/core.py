import asyncio
import base64
import hashlib
import json
import os
import random
import re
import tempfile
import time
import httpx
from datetime import datetime
from pathlib import Path
from typing import AsyncGenerator, Literal, Optional, Any, Union
from urllib.parse import urlsplit
from dotenv import load_dotenv
from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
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


# ---------------------------------------------------------------------------
# Model kind detection
# ---------------------------------------------------------------------------
model_info_router = APIRouter()

# litellm's `mode` for a model -> the kinds the web editor offers. Every other
# mode (chat, embedding, audio_transcription, rerank, ...) is not a generator,
# so it maps to no kind and the caller keeps Chat selected.
KIND_BY_MODE = {
    "image_generation": "image",
    "video_generation": "video",
    "audio_speech": "speech",
}


class ModelInfoRequest(BaseModel):
    provider: str
    model: str
    base_url: Optional[str] = None


@model_info_router.post("/model_info")
async def model_info(req: ModelInfoRequest):
    """Kind and raw litellm mode for one provider/model pair.

    Detection has exactly one source: litellm's bundled price map. No provider
    is probed and no request is made, so `base_url` is accepted for symmetry
    with the chat call but is not used here. `get_model_info` raises for a
    model it does not know; that is a normal answer (null/null), not an error.
    """
    try:
        info = litellm.get_model_info(
            model=f"{req.provider}/{req.model}",
            custom_llm_provider=req.provider,
        )
    except Exception as e:  # noqa: BLE001 -- unknown model is a valid outcome
        print(
            f"model_info: litellm has no entry for "
            f"{req.provider}/{req.model}: {type(e).__name__}: {e}"
        )
        return {"kind": None, "mode": None}

    mode = info.get("mode") if info else None
    if not isinstance(mode, str):
        return {"kind": None, "mode": None}
    return {"kind": KIND_BY_MODE.get(mode), "mode": mode}


# ---------------------------------------------------------------------------
# Media generation (image / speech / video)
# ---------------------------------------------------------------------------
# One generic route: litellm is called with `{provider}/{model}` exactly as for
# chat. There is no provider name and no provider branch anywhere below -- what
# litellm supports works, what it does not raises litellm's own error, which is
# passed to the client verbatim.
generation_router = APIRouter()

# Same 15s idle timeout as /chat/stream: the gateway reads these streams with
# Bun's fetch, whose default idle timeout would otherwise kill a slow provider
# wait before the first real event.
_GENERATION_KEEPALIVE_SECONDS = 15

# Keys this route owns on the litellm call. A model's request_body may not set
# them: overriding prompt/model/api_key would build a different request.
RESERVED_GENERATION_KEYS = {
    "model",
    "prompt",
    "input",
    "input_reference",
    "image",
    "api_key",
    "api_base",
    "drop_params",
    "timeout",
}

# Video jobs are asynchronous: generation returns a job, the bytes are only
# available once the provider reports a terminal status. These are litellm's
# *normalized* status strings -- every provider config maps its own vocabulary
# onto them (see llms/*/videos/transformation.py). Non-terminal: "queued",
# "in_progress", "processing".
_VIDEO_SUCCESS_STATUSES = frozenset({"completed"})
_VIDEO_FAILURE_STATUSES = frozenset({"failed"})

_VIDEO_POLL_START_DELAY = 5
_VIDEO_POLL_MAX_DELAY = 15
_VIDEO_POLL_MAX_SECONDS = 600  # hard cap, matches avideo_generation's default timeout

_IMAGE_MIME_BY_FORMAT = {
    "png": "image/png",
    "jpeg": "image/jpeg",
    "jpg": "image/jpeg",
    "webp": "image/webp",
    "gif": "image/gif",
}


class GenerateRequest(BaseModel):
    kind: Literal["image", "video", "speech"]
    provider: str
    model: str
    prompt: str
    configpath: str = "./config"
    api_key_name: Optional[str] = None
    base_url: Optional[str] = None
    # Model-level escape hatch, same as chat: extra litellm kwargs.
    request_body: Optional[dict] = None
    # Absolute local file paths (image references).
    references: list[str] = []
    # Images from EARLIER turns of the conversation, newest first: absolute
    # local file paths or `data:image/...;base64,` strings. Sent after (in
    # addition to) `references`; unlike `references` they are dropped and the
    # call retried once if the provider rejects them.
    history_references: list[str] = []
    # Absolute local file paths (audio inputs for video).
    audio_references: list[str] = []
    size: Optional[str] = None
    # Whole seconds only: a fractional or non-positive value is rejected here
    # so the client gets a 422 instead of a silently dropped parameter.
    seconds: Optional[int] = Field(default=None, ge=1)
    # Image count; forwarded to litellm as `n` for images only.
    count: Optional[int] = Field(default=None, ge=1)
    voice: Optional[str] = None
    # Absolute; the route writes the result here (creating the parent dir).
    out_path: str


def _generation_kwargs(req: GenerateRequest) -> dict[str, Any]:
    """Shared litellm kwargs for every kind.

    `drop_params=True` keeps one code path provider-agnostic: litellm strips
    whatever the target provider does not accept. `request_body` is applied
    last so it can override, except for the keys this route owns.
    """
    kwargs: dict[str, Any] = {"drop_params": True}
    if req.base_url:
        kwargs["api_base"] = req.base_url
    api_key = _resolve_api_key(req.api_key_name)
    if api_key is not None:
        kwargs["api_key"] = api_key
    for key, value in (req.request_body or {}).items():
        if key in RESERVED_GENERATION_KEYS:
            print(
                f"Ignoring reserved request_body key {key!r} "
                f"for {req.provider}/{req.model}"
            )
            continue
        kwargs[key] = value
    return kwargs


def _stage_event(
    started_at: float,
    stage: str,
    *,
    job_id: Optional[str] = None,
    provider_status: Optional[str] = None,
    pct: Optional[int] = None,
    note: Optional[str] = None,
) -> dict:
    """One stage frame.

    `pct` is only ever a number the provider actually reported; video APIs
    usually do not, in which case it stays None rather than being invented.
    `note` is only added when the caller supplies one, so frames from the
    regular flows are unchanged.
    """
    event = {
        "type": "stage",
        "stage": stage,
        "elapsed_s": int(time.monotonic() - started_at),
        "job_id": job_id,
        "provider_status": provider_status,
        "pct": pct,
    }
    if note is not None:
        event["note"] = note
    return event


def _describe_error(e: Exception) -> str:
    """``str(e)`` plus the request URL and the host's own answer when available.

    litellm's provider errors subclass openai's, which carry the failing
    ``httpx.Response`` as ``.response``; ``.body`` holds the parsed error JSON.
    Without this a bare 404 says nothing about which URL was called. Any
    failure while building the suffix falls back to ``str(e)``.
    """
    try:
        response = getattr(e, "response", None)
        if response is None:
            return str(e)
        request = getattr(response, "request", None)
        if request is None:
            return str(e)
        url = str(request.url)
        # litellm sets e.response to a placeholder httpx.Response when it raises
        # its own error without a real HTTP response. Two placeholder requests
        # exist (see litellm/exceptions.py): GET https://litellm.ai for
        # openai-style exceptions, and https://docs.litellm.ai/docs for the
        # provider-reply fallback (_PROVIDER_REPLY_FALLBACK_URL). So any host
        # that is litellm.ai or a subdomain of it is a placeholder. Reporting
        # such a URL would claim a call the host never received, so drop the
        # suffix.
        hostname = urlsplit(url).hostname or ""
        if hostname == "litellm.ai" or hostname.endswith(".litellm.ai"):
            return str(e)
        status = getattr(response, "status_code", None)
        method = getattr(request, "method", None) or "POST"
        body = getattr(e, "body", None)
        if body is None:
            body = getattr(response, "text", None)
        if not isinstance(body, str):
            body = json.dumps(body, default=str)
        body = body.strip()[:300]
        if body:
            return f"{e} [{method} {url} -> {status}: {body}]"
        return f"{e} [{method} {url} -> {status}]"
    except Exception:  # noqa: BLE001 -- enrichment must never mask the error
        return str(e)


def _write_out(out_path: str, data: bytes) -> None:
    """Write bytes to the caller-owned path.

    The path is not renamed or re-suffixed even when the mime does not match
    its extension -- the caller owns it.
    """
    path = Path(out_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def _sniff_image_mime(data: bytes) -> Optional[str]:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


def _image_mime_from_format(output_format: Optional[str]) -> Optional[str]:
    if not output_format:
        return None
    return _IMAGE_MIME_BY_FORMAT.get(output_format.lower())


def _strip_content_type(content_type: Optional[str]) -> Optional[str]:
    if not content_type:
        return None
    return content_type.split(";", 1)[0].strip() or None


async def _download_bytes(url: str) -> tuple[bytes, Optional[str]]:
    """Fetch a generated image URL. Returns (bytes, content-type).

    Follows redirects (providers hand out expiring CDN links that redirect) and
    uses a generous timeout so a slow CDN does not fail an otherwise done job.
    """
    async with httpx.AsyncClient(timeout=120, follow_redirects=True) as client:
        response = await client.get(url)
        response.raise_for_status()
        return response.content, response.headers.get("content-type")


# Params that only the images endpoint understands; a chat-completions call
# carrying them either 400s or is silently misread by the host.
_IMAGE_ENDPOINT_ONLY_PARAMS = ("size", "n", "quality", "response_format", "style")


def _field(obj: Any, key: str) -> Any:
    """Read ``key`` from a dict or an object; ``None`` when absent."""
    if isinstance(obj, dict):
        return obj.get(key)
    return getattr(obj, key, None)


def _chat_message_image_urls(message: Any) -> list[str]:
    """Image URLs a chat completion returned, in order, de-duplicated.

    Hosts serve image models over /chat/completions in two shapes: the
    OpenRouter-style ``message.images`` list of ``{type, image_url:{url}}``,
    and ``message.content`` parts with ``type == "image_url"``.
    """
    urls: list[str] = []
    images = _field(message, "images") or []
    if isinstance(images, list):
        for item in images:
            url = _field(_field(item, "image_url"), "url")
            if isinstance(url, str) and url:
                urls.append(url)
    content = _field(message, "content")
    if isinstance(content, list):
        for part in content:
            if _field(part, "type") != "image_url":
                continue
            url = _field(_field(part, "image_url"), "url")
            if isinstance(url, str) and url:
                urls.append(url)
    unique: list[str] = []
    seen: set[str] = set()
    for url in urls:
        if url not in seen:
            seen.add(url)
            unique.append(url)
    return unique


def _chat_message_text(message: Any) -> str:
    """Plain text of a chat message (string content or ``text`` parts)."""
    content = _field(message, "content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = [
            text
            for text in (_field(part, "text") for part in content)
            if isinstance(text, str) and text
        ]
        return "\n".join(parts)
    return ""


def _decode_data_url(url: str) -> tuple[bytes, Optional[str]]:
    """Split ``data:<mime>;base64,<payload>`` into (bytes, mime)."""
    header, _, payload = url.partition(",")
    meta = header[len("data:"):] if header.startswith("data:") else header
    mime = meta.split(";", 1)[0].strip() or None
    return base64.b64decode(payload), mime


def _sibling_out_path(out_path: str, number: int) -> str:
    """``<stem>-<number><ext>`` next to ``out_path``."""
    path = Path(out_path)
    return str(path.with_name(f"{path.stem}-{number}{path.suffix}"))


_AUDIO_MIME_BY_SUFFIX = {
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".m4a": "audio/mp4",
    ".flac": "audio/flac",
}


def _audio_data_url(path: str) -> str:
    """A local audio file as a ``data:<mime>;base64,<payload>`` URL.

    litellm handlers that accept an audio input take it as `audio_url`; others
    drop it (`drop_params=True` is already set).
    """
    audio = Path(path).read_bytes()
    mime = _AUDIO_MIME_BY_SUFFIX.get(
        Path(path).suffix.lower(), "application/octet-stream"
    )
    return f"data:{mime};base64,{base64.b64encode(audio).decode()}"


def _image_reference_values(references: list[str]) -> list[str]:
    """Reference images as litellm `image` values, in the given order.

    A local file is inlined as a data URL: litellm's `image_to_data_url`
    returns a `str` unchanged, so a bare path would reach the provider as the
    image value and be rejected (providers want a public URL or base64 data).
    """
    values: list[str] = []
    for reference in references:
        if os.path.isfile(reference):
            reference_bytes = Path(reference).read_bytes()
            mime = _sniff_image_mime(reference_bytes) or "image/png"
            values.append(
                f"data:{mime};base64,{base64.b64encode(reference_bytes).decode()}"
            )
        else:
            # Not a local file: an http(s) URL or an existing data URL.
            values.append(reference)
    return values


async def _image_via_chat(
    req: GenerateRequest, model: str, kwargs: dict[str, Any], started_at: float
):
    """Image generation through /chat/completions with image modalities.

    Many OpenAI-compatible hosts do not serve /images/generations at all and
    only return images as chat output. ``drop_params`` is dropped here on
    purpose: it would let a host silently ignore ``modalities`` and answer in
    text instead of failing loudly.
    """
    chat_kwargs = dict(kwargs)
    chat_kwargs.pop("drop_params", None)
    for key in _IMAGE_ENDPOINT_ONLY_PARAMS:
        chat_kwargs.pop(key, None)

    response = await litellm.acompletion(
        model=model,
        messages=[{"role": "user", "content": req.prompt}],
        modalities=["image", "text"],
        stream=False,
        **chat_kwargs,
    )

    choices = getattr(response, "choices", None) or []
    message = getattr(choices[0], "message", None) if choices else None
    if message is None:
        raise RuntimeError(f"Chat completion for {model} returned no choices")

    urls = _chat_message_image_urls(message)
    if not urls:
        text = _chat_message_text(message)
        detail = text[:300] if text else "<no content>"
        raise RuntimeError(
            f"Model {model} answered in text instead of an image "
            f"via chat completions: {detail}"
        )

    written: list[str] = []
    first_bytes = b""
    first_mime = "image/png"
    for index, url in enumerate(urls):
        if url.startswith("data:"):
            image_bytes, data_mime = _decode_data_url(url)
            mime = data_mime or _sniff_image_mime(image_bytes) or "image/png"
        else:
            yield _stage_event(started_at, "downloading")
            image_bytes, content_type = await _download_bytes(url)
            mime = (
                _strip_content_type(content_type)
                or _sniff_image_mime(image_bytes)
                or "image/png"
            )
        out_path = req.out_path if index == 0 else _sibling_out_path(req.out_path, index + 1)
        _write_out(out_path, image_bytes)
        written.append(out_path)
        if index == 0:
            first_bytes, first_mime = image_bytes, mime

    yield {
        "type": "done",
        "path": req.out_path,
        "mime": first_mime,
        "bytes": len(first_bytes),
        "paths": written,
    }


async def _run_image(req: GenerateRequest, started_at: float):
    """Image flow: b64 bytes or a URL to download. Yields event dicts."""
    model = f"{req.provider}/{req.model}"
    kwargs = _generation_kwargs(req)
    if req.size:
        kwargs["size"] = req.size

    yield _stage_event(started_at, "submitted")

    # Explicit references for this request come first, then images carried over
    # from earlier turns of the conversation.
    response = None
    use_generation = not (req.references or req.history_references)
    if not use_generation:
        edit_kwargs = dict(kwargs)
        if req.count is not None:
            edit_kwargs["n"] = req.count
        image_refs = _image_reference_values(req.references) + _image_reference_values(
            req.history_references
        )
        try:
            response = await litellm.aimage_edit(
                model=model, prompt=req.prompt, image=image_refs, **edit_kwargs
            )
        except litellm.BadRequestError:
            # Not every model accepts (several) input images. Only a request
            # that carried earlier-turn images is retried, and only the earlier
            # turns are dropped: the current message's attachments are the
            # point of the request.
            if not req.history_references:
                raise
            print(
                f"[generation] edit rejected the earlier-turn input images for "
                f"{model}; retrying without them"
            )
            yield _stage_event(
                started_at,
                "submitted",
                note="input images from earlier turns were rejected, retrying without them",
            )
            if req.references:
                response = await litellm.aimage_edit(
                    model=model,
                    prompt=req.prompt,
                    image=_image_reference_values(req.references),
                    **edit_kwargs,
                )
            else:
                # Nothing explicit left to edit with: fall through to the
                # plain generation path below.
                use_generation = True

    if use_generation:
        # `n` (count) is an images-endpoint parameter: it is passed here and
        # on the edit call above, and `_IMAGE_ENDPOINT_ONLY_PARAMS` strips it
        # from the chat-completions fallback.
        generation_kwargs = dict(kwargs)
        if req.count is not None:
            generation_kwargs["n"] = req.count
        # litellm 1.113.1's aimage_generation reads args[0] as the model, so the
        # prompt must be passed as a keyword or it is used as the model name.
        try:
            response = await litellm.aimage_generation(
                prompt=req.prompt, model=model, **generation_kwargs
            )
        except litellm.NotFoundError as original:
            # Only a 404 falls back: the host has no images endpoint. Any other
            # error (401, 400, timeout) propagates unchanged.
            print(
                f"[generation] images endpoint returned 404 for {model}; "
                "retrying via chat completions with image modalities"
            )
            yield _stage_event(
                started_at,
                "submitted",
                note="images endpoint not found, retrying via chat completions",
            )
            try:
                async for event in _image_via_chat(req, model, kwargs, started_at):
                    yield event
            except Exception as chat_err:  # noqa: BLE001 -- reported to the client
                # Without this the images-endpoint error would only reach the
                # server log and the client would see just the chat failure.
                raise RuntimeError(
                    f"Image generation failed both ways. "
                    f"Images endpoint: {_describe_error(original)}. "
                    f"Chat completions: {_describe_error(chat_err)}"
                ) from chat_err
            return

    data = getattr(response, "data", None) or []
    if not data:
        raise RuntimeError("Image response contained no data")
    output_format = getattr(response, "output_format", None)

    # One stage frame at most, before any download starts.
    if any(
        not getattr(item, "b64_json", None) and getattr(item, "url", None)
        for item in data
    ):
        yield _stage_event(started_at, "downloading")

    written: list[str] = []
    first_bytes = b""
    first_mime = "image/png"
    for index, image in enumerate(data):
        b64_json = getattr(image, "b64_json", None)
        url = getattr(image, "url", None)
        if b64_json:
            image_bytes = base64.b64decode(b64_json)
            mime = (
                _image_mime_from_format(output_format)
                or _sniff_image_mime(image_bytes)
                or "image/png"
            )
        elif url:
            image_bytes, content_type = await _download_bytes(url)
            mime = (
                _image_mime_from_format(output_format)
                or _strip_content_type(content_type)
                or _sniff_image_mime(image_bytes)
                or "image/png"
            )
        else:
            print(
                f"[generation] skipping image {index} for {model}: "
                "response carried neither b64_json nor url"
            )
            continue

        out_path = req.out_path if index == 0 else _sibling_out_path(req.out_path, index + 1)
        _write_out(out_path, image_bytes)
        written.append(out_path)
        if index == 0:
            first_bytes, first_mime = image_bytes, mime

    if not written:
        raise RuntimeError("Image response carried neither b64_json nor url")

    yield {
        "type": "done",
        "path": written[0],
        "mime": first_mime,
        "bytes": len(first_bytes),
        "paths": written,
    }


async def _run_speech(req: GenerateRequest, started_at: float):
    """Speech flow: aspeech returns a binary response; mime from its headers."""
    model = f"{req.provider}/{req.model}"
    kwargs = _generation_kwargs(req)
    if req.voice:
        kwargs["voice"] = req.voice

    yield _stage_event(started_at, "submitted")

    response = await litellm.aspeech(model, input=req.prompt, **kwargs)
    audio = response.content
    headers = getattr(response, "headers", None)
    content_type = headers.get("content-type") if headers else None
    mime = _strip_content_type(content_type) or "audio/mpeg"

    _write_out(req.out_path, audio)
    yield {
        "type": "done",
        "path": req.out_path,
        "mime": mime,
        "bytes": len(audio),
        "paths": [req.out_path],
    }


async def _run_video(req: GenerateRequest, started_at: float):
    """Video flow: create a job, poll to a terminal status, then download."""
    model = f"{req.provider}/{req.model}"
    kwargs = _generation_kwargs(req)
    if req.seconds is not None:
        kwargs["seconds"] = req.seconds
    if req.size:
        kwargs["size"] = req.size
    # litellm handlers that accept an audio input take it as `audio_url`;
    # others drop it (`drop_params=True` is already set).
    audio_path = next(
        (path for path in req.audio_references if os.path.isfile(path)), None
    )
    if audio_path is not None:
        kwargs["audio_url"] = _audio_data_url(audio_path)

    yield _stage_event(started_at, "submitted")

    # A local reference is handed to litellm as an open binary file (it
    # base64-encodes bytes / file objects into a data URL); a bare string is
    # treated as a URL the provider fetches itself, never as a local path. The
    # handle must stay open until the call returns.
    reference_handle = None
    input_reference: Any = None
    # An explicit reference wins; otherwise an image carried over from an
    # earlier turn of the conversation is used, but it is the one that gets
    # dropped if the provider rejects it.
    reference_from_history = False
    first_reference: Optional[str] = None
    if req.references:
        first_reference = req.references[0]
    elif req.history_references:
        first_reference = req.history_references[0]
        reference_from_history = True
    if first_reference is not None:
        if os.path.isfile(first_reference):
            reference_handle = open(first_reference, "rb")
            input_reference = (Path(first_reference).name, reference_handle)
        else:
            input_reference = first_reference

    try:
        try:
            response = await litellm.avideo_generation(
                req.prompt,
                model,
                input_reference=input_reference,
                timeout=600,
                **kwargs,
            )
        except litellm.BadRequestError:
            if not reference_from_history:
                raise
            # Retry once without the earlier-turn image: it is a convenience,
            # not something the user just asked for.
            if reference_handle is not None:
                reference_handle.close()
                reference_handle = None
            print(
                f"[generation] video rejected the earlier-turn input image for "
                f"{model}; retrying without it"
            )
            yield _stage_event(
                started_at,
                "submitted",
                note="input images from earlier turns were rejected, retrying without them",
            )
            response = await litellm.avideo_generation(
                req.prompt,
                model,
                input_reference=None,
                timeout=600,
                **kwargs,
            )
    finally:
        if reference_handle is not None:
            reference_handle.close()
    job_id = getattr(response, "id", None)
    provider_status = getattr(response, "status", None)

    # The provider job id is provider-encoded by litellm, so status/content
    # calls resolve the provider themselves; only auth/base_url ride along.
    poll_kwargs = {"video_id": job_id, "model": model}
    if req.base_url:
        poll_kwargs["api_base"] = req.base_url
    api_key = _resolve_api_key(req.api_key_name)
    if api_key is not None:
        poll_kwargs["api_key"] = api_key
    for key, value in (req.request_body or {}).items():
        if key in RESERVED_GENERATION_KEYS:
            continue
        poll_kwargs[key] = value

    deadline = time.monotonic() + _VIDEO_POLL_MAX_SECONDS
    delay = _VIDEO_POLL_START_DELAY
    while True:
        if time.monotonic() >= deadline:
            raise TimeoutError(
                f"Video job {job_id} did not finish within "
                f"{_VIDEO_POLL_MAX_SECONDS}s (last status {provider_status!r})"
            )
        await asyncio.sleep(delay)
        status_obj = await litellm.avideo_status(**poll_kwargs)
        provider_status = getattr(status_obj, "status", None)
        pct = getattr(status_obj, "progress", None)
        if not isinstance(pct, int):
            pct = None
        if provider_status in _VIDEO_SUCCESS_STATUSES:
            break
        if provider_status in _VIDEO_FAILURE_STATUSES:
            reason = getattr(status_obj, "error", None)
            detail = f" ({reason})" if reason else ""
            raise RuntimeError(
                f"Video job {job_id} failed with provider status "
                f"{provider_status!r}{detail}"
            )
        yield _stage_event(
            started_at,
            "rendering",
            job_id=job_id,
            provider_status=provider_status,
            pct=pct,
        )
        delay = min(delay + 3, _VIDEO_POLL_MAX_DELAY)

    yield _stage_event(
        started_at, "downloading", job_id=job_id, provider_status=provider_status
    )

    content = await litellm.avideo_content(**poll_kwargs)
    # avideo_content returns raw bytes in litellm 1.113.1.
    video_bytes = content if isinstance(content, (bytes, bytearray)) else content.data

    mime = "video/mp4"
    _write_out(req.out_path, video_bytes)
    yield {
        "type": "done",
        "path": req.out_path,
        "mime": mime,
        "bytes": len(video_bytes),
        "paths": [req.out_path],
    }


@generation_router.post("/generate/stream")
async def generate_stream(req: GenerateRequest):
    """Generic media generation as SSE: stage frames, one done/error, [DONE]."""
    # A named api key is read from this config dir's .env, same as chat.
    load_dotenv(Path(req.configpath) / ".env", override=True)
    started_at = time.monotonic()

    if req.kind == "image":
        source = _run_image(req, started_at)
    elif req.kind == "speech":
        source = _run_speech(req, started_at)
    else:
        source = _run_video(req, started_at)

    async def event_generator():
        last_job_id: Optional[str] = None
        iterator = source.__aiter__()
        # Hoisted out of the loop: on cancellation it holds the step that was
        # still in flight, which the except branch below must cancel.
        pending: Optional[asyncio.Future] = None
        try:
            while True:
                # Drive __anext__ as a Task so a keep-alive frame can be sent
                # while it is pending. wait_for() would cancel the in-flight
                # litellm call on timeout, which is wrong here.
                pending = asyncio.ensure_future(iterator.__anext__())
                while True:
                    done, _ = await asyncio.wait(
                        {pending}, timeout=_GENERATION_KEEPALIVE_SECONDS
                    )
                    if done:
                        break
                    yield ": keep-alive\n\n"
                try:
                    event = pending.result()
                except StopAsyncIteration:
                    break
                if event.get("job_id"):
                    last_job_id = event["job_id"]
                yield f"data: {json.dumps(event)}\n\n"
        except asyncio.CancelledError:
            # The client disconnected. Cancel the step still in flight so the
            # local litellm call stops: no image is downloaded and written to
            # out_path and video polling stops. A video job already submitted
            # to the provider may still run (and be billed) server-side, which
            # cannot be cancelled from here.
            if pending is not None and not pending.done():
                # Never let a cancel failure swallow the re-raise below.
                try:
                    pending.cancel()
                except Exception as cancel_err:  # noqa: BLE001 -- best effort
                    print(
                        f"Could not cancel in-flight generation step: "
                        f"{type(cancel_err).__name__}: {cancel_err}"
                    )
            print(
                f"Generation cancelled: kind={req.kind} "
                f"provider={req.provider} model={req.model} job_id={last_job_id}"
            )
            raise
        except Exception as e:  # noqa: BLE001 -- reported verbatim to the client
            # litellm's own error text is passed through untouched; no fallback,
            # no retry. The URL and the host's answer are appended when the
            # exception carries them.
            message = _describe_error(e)
            # Some litellm provider handlers derive their own endpoint for
            # image/video/speech and can send the request to a different host
            # than base_url, where the key is then rejected. Point the user at
            # the base URL without naming any provider.
            if req.base_url and isinstance(
                e, (litellm.AuthenticationError, litellm.PermissionDeniedError)
            ):
                message = (
                    f"{message} Request was built from base URL {req.base_url}. "
                    "Providers do not always serve chat, image, video and speech "
                    "generation on the same host; if this model lives on a "
                    "different endpoint, enter that full endpoint as this model's "
                    "base URL."
                )
            error_data = json.dumps(
                {
                    "type": "error",
                    "message": message,
                    "error_type": type(e).__name__,
                }
            )
            yield f"data: {error_data}\n\n"
            yield "data: [DONE]\n\n"
        else:
            yield "data: [DONE]\n\n"

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )

