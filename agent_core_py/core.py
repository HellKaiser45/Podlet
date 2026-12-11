import base64
import hashlib
import json
import os
import tempfile
from datetime import datetime
from pathlib import Path
from typing import AsyncGenerator, Literal, Optional, Any
from dotenv import load_dotenv
from fastapi import APIRouter, File, Form, HTTPException, Query, UploadFile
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
    # Provider-executed tools (web search / code interpreter) requested by the
    # caller. None means "do not touch the provider payload" -- distinct from an
    # explicit False, which is only used as a lookup miss here.
    builtin_tools: Optional[dict[str, bool]] = None


class AgentRequest(BaseModel):
    system_prompt: str
    history: list[dict]
    tools: Optional[list[ChatCompletionFunctionTool]] = None
    response_format: Optional[dict] = None
    config: LLMConfig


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
        load_dotenv(Path(self.parameters.config.configpath) / ".env")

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
        # effort levels must not share a cached response. builtin_tools too:
        # toggling web search must not return the cached no-search answer.
        fingerprint = hashlib.sha256(
            json.dumps(
                [
                    self._strip_image_parts(messages),
                    self.parameters.config.reasoning_effort,
                    self.parameters.config.builtin_tools,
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

    # ---- provider tool detection -------------------------------------------
    @staticmethod
    def _detect_provider_tool(chunk: Any) -> Optional[dict]:
        """Detect provider-executed tool usage (web search) inside one chunk.

        Two shapes are handled because two families of providers report it:
        OpenAI-style ``delta.annotations`` url_citations, and DashScope-style
        ``search_info`` on the chunk or choice extra fields. Returns the event
        payload when the chunk carries tool output, else ``None``.
        """
        def _as_dict(obj: Any) -> dict:
            if isinstance(obj, dict):
                return obj
            dump = getattr(obj, "model_dump", None)
            return dump() if callable(dump) else {}

        # OpenAI-style annotations ------------------------------------------
        choices = getattr(chunk, "choices", None) or []
        if choices:
            delta = getattr(choices[0], "delta", None)
            annotations = getattr(delta, "annotations", None)
            if not annotations:
                annotations = (getattr(delta, "model_extra", None) or {}).get(
                    "annotations"
                )
            if annotations:
                citations = [
                    {
                        "url": (a.get("url_citation") or {}).get("url"),
                        "title": (a.get("url_citation") or {}).get("title"),
                    }
                    for a in (_as_dict(a) for a in annotations)
                ]
                return {"name": "web_search", "citations": citations}

        # DashScope-style search_info ---------------------------------------
        search_info = (getattr(chunk, "model_extra", None) or {}).get("search_info")
        if not search_info:
            for choice in choices:
                search_info = (getattr(choice, "model_extra", None) or {}).get(
                    "search_info"
                )
                if search_info:
                    break
        if search_info:
            citations = [
                {"url": _as_dict(s).get("url"), "title": _as_dict(s).get("title")}
                for s in (search_info.get("search_results") or [])
            ]
            return {"name": "web_search", "citations": citations}

        return None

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
            completion_kwargs["api_key"] = os.getenv(cfg.api_key_name, "")

        # Builtin provider tools ---------------------------------------------
        # DropScope (Alibaba) exposes web search and a code interpreter only via
        # extra_body flags; the registry never advertises them, so the caller
        # has to ask explicitly. Everything else goes through the OpenAI-style
        # native params.
        builtin_tools = cfg.builtin_tools or {}
        if builtin_tools.get("web_search"):
            if cfg.provider == "dashscope":
                completion_kwargs.setdefault("extra_body", {})["enable_search"] = True
                print(
                    f"Builtin tool applied: web_search via extra_body.enable_search "
                    f"({cfg.provider}/{cfg.model})"
                )
            else:
                completion_kwargs["web_search_options"] = {}
                print(
                    f"Builtin tool applied: web_search via web_search_options "
                    f"({cfg.provider}/{cfg.model})"
                )
        if builtin_tools.get("code_interpreter"):
            if cfg.provider == "dashscope":
                completion_kwargs.setdefault("extra_body", {})[
                    "enable_code_interpreter"
                ] = True
                print(
                    f"Builtin tool applied: code_interpreter via "
                    f"extra_body.enable_code_interpreter ({cfg.provider}/{cfg.model})"
                )
            else:
                print(
                    f"code_interpreter requested but not wired for provider "
                    f"{cfg.provider} -- not sent"
                )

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

        # Logging ------------------------------------------------------------
        print(
            f"{datetime.now():%Y-%m-%d %H:%M:%S} | "
            f"Stream started: {cfg.provider}/{cfg.model} | "
            f"conv={self._conversation_id} | "
            f"msg_count={len(messages)}"
        )

        emitted_tools: set[str] = set()
        try:
            response = await acompletion(**completion_kwargs)
            if not isinstance(response, CustomStreamWrapper):
                raise TypeError(
                    f"Expected CustomStreamWrapper, got {type(response).__name__}"
                )
            async for chunk in response:
                # Provider-executed tools (web search) arrive as extra fields on
                # an otherwise normal chunk; surface each tool at most once per
                # stream so the UI renders citations exactly once.
                tool_event = self._detect_provider_tool(chunk)
                if tool_event and tool_event["name"] not in emitted_tools:
                    emitted_tools.add(tool_event["name"])
                    yield {"type": "provider_tool", **tool_event}
                yield chunk
        except Exception as e:
            print(f"Stream error [{cfg.provider}/{cfg.model}]: {type(e).__name__}: {e}")
            raise
        finally:
            print(
                f"{datetime.now():%Y-%m-%d %H:%M:%S} | "
                f"Stream closed | conv={self._conversation_id}"
            )


# ---------------------------------------------------------------------------
# Model capabilities discovery (litellm registry only -- never a provider call)
# ---------------------------------------------------------------------------
capabilities_router = APIRouter()


# litellm helper -> registry key it mirrors
_CAPABILITY_HELPERS: dict[str, tuple[str, str]] = {
    "supports_vision": ("supports_vision", "supports_vision"),
    "supports_audio_input": ("supports_audio_input", "supports_audio_input"),
    "supports_audio_output": ("supports_audio_output", "supports_audio_output"),
    "supports_pdf_input": ("supports_pdf_input", "supports_pdf_input"),
    "supports_video_input": ("supports_video_input", "supports_video_input"),
    "supports_reasoning": ("supports_reasoning", "supports_reasoning"),
}


def _split_model_id(model_id: str) -> tuple[str, Optional[str]]:
    """Split a litellm-prefixed id (``openai/gpt-4o``) into (bare, provider).

    Custom model names may themselves contain slashes (``openrouter/a/b``), so
    only the first segment is treated as the provider prefix.
    """
    provider, sep, rest = model_id.partition("/")
    if not sep:
        return model_id, None
    return rest or model_id, provider or None


def _lookup_model_info(model_id: str) -> Optional[dict]:
    """Resolve registry info, tolerating custom/unknown providers.

    Unknown models raise, and models reached through a custom provider often
    need ``custom_llm_provider`` passed explicitly -- hence the fallbacks.
    """
    bare, prefix = _split_model_id(model_id)
    candidates: list[tuple[str, Optional[str]]] = [(model_id, None)]
    if prefix:
        candidates.append((bare, prefix))
        candidates.append((bare, None))
    for name, provider in candidates:
        try:
            info = litellm.get_model_info(name, custom_llm_provider=provider)
        except Exception:
            continue
        if info:
            return dict(info)
    return None


def _resolve_flag(
    helper_name: str, info: dict, bare: str, provider: Optional[str]
) -> bool:
    """Ask litellm's helper, falling back to the raw registry entry."""
    fn_key, info_key = _CAPABILITY_HELPERS[helper_name]
    fn = getattr(litellm, fn_key, None)
    if fn is not None:
        try:
            return bool(fn(model=bare, custom_llm_provider=provider))
        except Exception:
            pass
    return bool(info.get(info_key))


# Image/speech/video generation endpoint -> generation kind it enables
def _generation_payload(info: dict) -> dict:
    endpoints = info.get("supported_endpoints") or []
    return {
        "image": "/v1/images/generations" in endpoints,
        "speech": "/v1/audio/speech" in endpoints,
        "video": "/v1/videos" in endpoints,
    }


def _builtin_tools_payload(info: dict, provider: Optional[str]) -> list[str]:
    """Names of provider-executed tools this model can use.

    DashScope chat models are reported here unconditionally because the
    registry does not flag them, yet they expose web search (``enable_search``)
    and a code interpreter (``enable_code_interpreter``) through extra_body.
    """
    tools: list[str] = []
    if info.get("supports_web_search") is True or provider == "dashscope":
        tools.append("web_search")
    if provider == "dashscope":
        tools.append("code_interpreter")
    return tools


def _capabilities_payload(model_id: str) -> dict:
    bare, prefix = _split_model_id(model_id)
    info = _lookup_model_info(model_id)

    if info is None:
        return {
            "model": model_id,
            "provider": prefix or "unknown",
            "max_input_tokens": None,
            "max_output_tokens": None,
            "supports_vision": False,
            "supports_audio_input": False,
            "supports_audio_output": False,
            "supports_pdf_input": False,
            "supports_video_input": False,
            "supports_reasoning": False,
            "supported_modalities": ["text"],
            "supported_endpoints": [],
            "generation": {"image": False, "speech": False, "video": False},
            "builtin_tools": [],
            "source": "unknown",
        }

    provider = info.get("litellm_provider") or prefix or "unknown"
    flags = {
        name: _resolve_flag(name, info, bare, provider)
        for name in _CAPABILITY_HELPERS
    }

    modalities: list[str] = ["text"]
    if flags["supports_vision"]:
        modalities.append("image")
    if flags["supports_audio_input"]:
        modalities.append("audio")
    if flags["supports_pdf_input"]:
        modalities.append("pdf")
    if flags["supports_video_input"]:
        modalities.append("video")

    return {
        "model": model_id,
        "provider": provider,
        "max_input_tokens": info.get("max_input_tokens"),
        "max_output_tokens": info.get("max_output_tokens"),
        **flags,
        "supported_modalities": modalities,
        "supported_endpoints": list(info.get("supported_endpoints") or []),
        "generation": _generation_payload(info),
        "builtin_tools": _builtin_tools_payload(info, provider),
        "source": "registry",
    }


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
    load_dotenv(Path(req.configpath) / ".env")

    model = f"{req.provider}/{req.model}"

    common: dict[str, Any] = {}
    if req.base_url:
        common["api_base"] = req.base_url
    # Only pass an api_key when the configured env var actually resolves --
    # litellm should fall back to its own env lookup rather than receive "".
    if req.api_key_name:
        api_key = os.getenv(req.api_key_name, "")
        if api_key:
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


@capabilities_router.get("/capabilities")
def model_capabilities(model: str = Query(..., description="litellm-prefixed model id")) -> dict:
    """Return registry-derived capabilities for one model. Never raises."""
    try:
        return _capabilities_payload(model)
    except Exception as e:
        print(f"Capabilities error [{model}]: {type(e).__name__}: {e}")
        return {
            "model": model,
            "provider": "unknown",
            "max_input_tokens": None,
            "max_output_tokens": None,
            "supports_vision": False,
            "supports_audio_input": False,
            "supports_audio_output": False,
            "supports_pdf_input": False,
            "supports_video_input": False,
            "supports_reasoning": False,
            "supported_modalities": ["text"],
            "supported_endpoints": [],
            "generation": {"image": False, "speech": False, "video": False},
            "builtin_tools": [],
            "source": "unknown",
        }
