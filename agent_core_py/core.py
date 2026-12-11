import hashlib
import json
import os
from datetime import datetime
from pathlib import Path
from typing import AsyncGenerator, Literal, Optional, Any
from dotenv import load_dotenv
from fastapi import APIRouter, Query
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
        # effort levels must not share a cached response.
        fingerprint = hashlib.sha256(
            json.dumps(
                [self._strip_image_parts(messages), self.parameters.config.reasoning_effort],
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
    ) -> AsyncGenerator[ModelResponseStream, None]:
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

        try:
            response = await acompletion(**completion_kwargs)
            if not isinstance(response, CustomStreamWrapper):
                raise TypeError(
                    f"Expected CustomStreamWrapper, got {type(response).__name__}"
                )
            async for chunk in response:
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
        "source": "registry",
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
            "source": "unknown",
        }
