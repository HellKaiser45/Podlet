"""Tests for the transient-error retry loop in ``core.run_streaming``.

Run with:  cd artifacts/Podlet/agent_core_py && python3 -m unittest test_retry -v
"""

import asyncio
import os
import sys
import types
import unittest
from unittest import mock

# ---------------------------------------------------------------------------
# litellm: use the real package when importable, otherwise stub it in
# sys.modules before importing ``core``.
# ---------------------------------------------------------------------------
try:
    import litellm  # noqa: F401
except ImportError:  # pragma: no cover - exercised only without litellm
    litellm = types.ModuleType("litellm")

    class _LLMError(Exception):
        def __init__(self, message, model=None, llm_provider=None, **kwargs):
            super().__init__(message)
            self.message = message
            self.model = model
            self.llm_provider = llm_provider

    class APIError(_LLMError):
        pass

    class BadRequestError(_LLMError):
        pass

    class AuthenticationError(_LLMError):
        pass

    class NotFoundError(_LLMError):
        pass

    class ContextWindowExceededError(_LLMError):
        pass

    class ContentPolicyViolationError(BadRequestError):
        pass

    class Timeout(_LLMError):
        pass

    class APIConnectionError(_LLMError):
        pass

    class RateLimitError(_LLMError):
        pass

    class ServiceUnavailableError(_LLMError):
        pass

    class InternalServerError(_LLMError):
        pass

    class CustomStreamWrapper:
        pass

    for _name, _obj in {
        "APIError": APIError,
        "BadRequestError": BadRequestError,
        "AuthenticationError": AuthenticationError,
        "NotFoundError": NotFoundError,
        "ContextWindowExceededError": ContextWindowExceededError,
        "ContentPolicyViolationError": ContentPolicyViolationError,
        "Timeout": Timeout,
        "APIConnectionError": APIConnectionError,
        "RateLimitError": RateLimitError,
        "ServiceUnavailableError": ServiceUnavailableError,
        "InternalServerError": InternalServerError,
        "CustomStreamWrapper": CustomStreamWrapper,
        "cache": None,
    }.items():
        setattr(litellm, _name, _obj)

    async def _stub_acompletion(**kwargs):
        raise NotImplementedError

    litellm.acompletion = _stub_acompletion

    _types = types.ModuleType("litellm.types")
    _types_utils = types.ModuleType("litellm.types.utils")
    _types_utils.ModelResponseStream = object
    _types_caching = types.ModuleType("litellm.types.caching")
    _types_caching.LiteLLMCacheType = type("LiteLLMCacheType", (), {"LOCAL": "local"})
    _caching = types.ModuleType("litellm.caching")
    _caching_caching = types.ModuleType("litellm.caching.caching")
    _caching_caching.Cache = type("Cache", (), {"__init__": lambda self, **kw: None})
    litellm.types = _types
    litellm.caching = _caching
    sys.modules["litellm"] = litellm
    sys.modules["litellm.types"] = _types
    sys.modules["litellm.types.utils"] = _types_utils
    sys.modules["litellm.types.caching"] = _types_caching
    sys.modules["litellm.caching"] = _caching
    sys.modules["litellm.caching.caching"] = _caching_caching

import core  # noqa: E402


TRANSIENT_400_MESSAGE = (
    "OpenAIException - An error occurred in model serving, "
    "error message is: [Temporary multimodal download failure: timeout]"
)


class FakeStream:
    """Minimal async-iterable standing in for ``CustomStreamWrapper``."""

    def __init__(self, items=None, error=None):
        self._items = list(items or [])
        self._error = error
        self._index = 0

    def __aiter__(self):
        return self

    async def __anext__(self):
        if self._index < len(self._items):
            item = self._items[self._index]
            self._index += 1
            return item
        if self._error is not None:
            error = self._error
            self._error = None
            raise error
        raise StopAsyncIteration


def _bad_request(message):
    return litellm.BadRequestError(message, model="m", llm_provider="openai")


def _transient_bad_request():
    return _bad_request(TRANSIENT_400_MESSAGE)


class RetryLoopTests(unittest.TestCase):
    def setUp(self):
        self._env_backup = {
            key: os.environ.get(key)
            for key in (
                "PODLET_LLM_MAX_RETRIES",
                "PODLET_LLM_RETRY_BASE_DELAY",
                "PODLET_LLM_RETRY_BACKOFF_FACTOR",
                "PODLET_LLM_RETRY_BAD_REQUEST_PATTERN",
            )
        }
        for key in self._env_backup:
            os.environ.pop(key, None)

        # The isinstance check in run_streaming requires CustomStreamWrapper;
        # our fake stream is not one, so point the name at FakeStream.
        self._cw_patcher = mock.patch.object(core, "CustomStreamWrapper", FakeStream)
        self._cw_patcher.start()
        self.addCleanup(self._cw_patcher.stop)
        self.addCleanup(self._restore_env)

    def _restore_env(self):
        for key, value in self._env_backup.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    @staticmethod
    def _agent():
        config = core.LLMConfig(provider="openai", model="m", configpath=".")
        request = core.AgentRequest(
            system_prompt="sys",
            history=[{"role": "user", "content": "hi"}],
            config=config,
        )
        return core.AgentConstructor(parameters=request)

    def _run(self, agent):
        async def drain():
            collected = []
            try:
                async for chunk in agent.run_streaming([{"role": "user", "content": "hi"}]):
                    collected.append(chunk)
            except Exception as exc:  # noqa: BLE001 - captured for assertions
                return collected, exc
            return collected, None

        return asyncio.run(drain())

    def test_transient_bad_request_retries_then_succeeds(self):
        calls = []

        async def fake_acompletion(**kwargs):
            calls.append(kwargs)
            if len(calls) <= 2:
                raise _transient_bad_request()
            return FakeStream(["chunk-1", "chunk-2"])

        delays = []

        async def fake_sleep(delay):
            delays.append(delay)

        with mock.patch.object(core, "acompletion", fake_acompletion), mock.patch.object(
            core.asyncio, "sleep", fake_sleep
        ):
            chunks, error = self._run(self._agent())

        self.assertIsNone(error)
        self.assertEqual(chunks, ["chunk-1", "chunk-2"])
        self.assertEqual(len(calls), 3)
        self.assertEqual(len(delays), 2)
        # Default base 5.0s with default factor 3.0: retry 1 ~= 5s, retry 2 ~= 15s,
        # each multiplied by 0.5-1.5 jitter.
        self.assertGreaterEqual(delays[0], 2.5)
        self.assertLessEqual(delays[0], 7.5)
        self.assertGreaterEqual(delays[1], 7.5)
        self.assertLessEqual(delays[1], 22.5)

    def test_plain_bad_request_raises_immediately(self):
        calls = []

        async def fake_acompletion(**kwargs):
            calls.append(kwargs)
            raise _bad_request("Invalid request: bad parameter")

        async def fake_sleep(delay):  # pragma: no cover - must not be called
            raise AssertionError("sleep must not be called")

        with mock.patch.object(core, "acompletion", fake_acompletion), mock.patch.object(
            core.asyncio, "sleep", fake_sleep
        ):
            chunks, error = self._run(self._agent())

        self.assertEqual(chunks, [])
        self.assertIsInstance(error, litellm.BadRequestError)
        self.assertEqual(len(calls), 1)

    def test_error_after_chunk_is_not_retried(self):
        calls = []

        async def fake_acompletion(**kwargs):
            calls.append(kwargs)
            return FakeStream(["chunk-1"], error=litellm.Timeout("timed out", model="m", llm_provider="openai"))

        async def fake_sleep(delay):  # pragma: no cover - must not be called
            raise AssertionError("sleep must not be called")

        with mock.patch.object(core, "acompletion", fake_acompletion), mock.patch.object(
            core.asyncio, "sleep", fake_sleep
        ):
            chunks, error = self._run(self._agent())

        self.assertEqual(chunks, ["chunk-1"])
        self.assertIsInstance(error, litellm.Timeout)
        self.assertEqual(len(calls), 1)

    def test_max_retries_zero_disables_retrying(self):
        os.environ["PODLET_LLM_MAX_RETRIES"] = "0"
        calls = []

        async def fake_acompletion(**kwargs):
            calls.append(kwargs)
            raise _transient_bad_request()

        async def fake_sleep(delay):  # pragma: no cover - must not be called
            raise AssertionError("sleep must not be called")

        with mock.patch.object(core, "acompletion", fake_acompletion), mock.patch.object(
            core.asyncio, "sleep", fake_sleep
        ):
            chunks, error = self._run(self._agent())

        self.assertEqual(chunks, [])
        self.assertIsInstance(error, litellm.BadRequestError)
        self.assertEqual(len(calls), 1)

    def test_authentication_error_is_not_retried(self):
        calls = []

        async def fake_acompletion(**kwargs):
            calls.append(kwargs)
            raise litellm.AuthenticationError("bad key", model="m", llm_provider="openai")

        async def fake_sleep(delay):  # pragma: no cover - must not be called
            raise AssertionError("sleep must not be called")

        with mock.patch.object(core, "acompletion", fake_acompletion), mock.patch.object(
            core.asyncio, "sleep", fake_sleep
        ):
            chunks, error = self._run(self._agent())

        self.assertEqual(chunks, [])
        self.assertIsInstance(error, litellm.AuthenticationError)
        self.assertEqual(len(calls), 1)

    def test_custom_pattern_makes_bad_request_retryable(self):
        os.environ["PODLET_LLM_RETRY_BAD_REQUEST_PATTERN"] = "bad parameter"
        calls = []

        async def fake_acompletion(**kwargs):
            calls.append(kwargs)
            if len(calls) == 1:
                raise _bad_request("Invalid request: bad parameter")
            return FakeStream(["chunk-1"])

        delays = []

        async def fake_sleep(delay):
            delays.append(delay)

        with mock.patch.object(core, "acompletion", fake_acompletion), mock.patch.object(
            core.asyncio, "sleep", fake_sleep
        ):
            chunks, error = self._run(self._agent())

        self.assertIsNone(error)
        self.assertEqual(chunks, ["chunk-1"])
        self.assertEqual(len(calls), 2)
        self.assertEqual(len(delays), 1)

    def test_retry_delay_is_capped_at_max_delay(self):
        os.environ["PODLET_LLM_RETRY_BASE_DELAY"] = "100"
        # min(100 * 3 ** 0, 30.0) == 30.0, then 0.5-1.5 jitter.
        delay = core._retry_delay(1)
        self.assertGreaterEqual(delay, 15.0)
        self.assertLessEqual(delay, 45.0)

    def test_custom_backoff_factor_is_honoured(self):
        os.environ["PODLET_LLM_RETRY_BACKOFF_FACTOR"] = "2.0"
        # Default base 5.0: retry 1 ~= 5s, retry 2 ~= 10s (factor 2.0).
        first = core._retry_delay(1)
        second = core._retry_delay(2)
        self.assertGreaterEqual(first, 2.5)
        self.assertLessEqual(first, 7.5)
        self.assertGreaterEqual(second, 5.0)
        self.assertLessEqual(second, 15.0)

    def test_invalid_backoff_factor_falls_back_to_default(self):
        for bad_value in ("abc", "-1"):
            with self.subTest(value=bad_value):
                os.environ["PODLET_LLM_RETRY_BACKOFF_FACTOR"] = bad_value
                # Default factor 3.0: retry 1 ~= 5s, retry 2 ~= 15s.
                first = core._retry_delay(1)
                second = core._retry_delay(2)
                self.assertGreaterEqual(first, 2.5)
                self.assertLessEqual(first, 7.5)
                self.assertGreaterEqual(second, 7.5)
                self.assertLessEqual(second, 22.5)

    def test_is_retryable_classification(self):
        retryable = [
            litellm.Timeout("t", model="m", llm_provider="openai"),
            litellm.InternalServerError("ise", model="m", llm_provider="openai"),
            litellm.ServiceUnavailableError("sue", model="m", llm_provider="openai"),
            litellm.RateLimitError("rle", model="m", llm_provider="openai"),
            litellm.APIConnectionError("ace", model="m", llm_provider="openai"),
            litellm.APIError(message="ae", status_code=500, model="m", llm_provider="openai"),
            _transient_bad_request(),
        ]
        not_retryable = [
            litellm.AuthenticationError("auth", model="m", llm_provider="openai"),
            litellm.NotFoundError("nf", model="m", llm_provider="openai"),
            litellm.ContextWindowExceededError("cwe", model="m", llm_provider="openai"),
            litellm.ContentPolicyViolationError("cpv", model="m", llm_provider="openai"),
            _bad_request("Invalid request: bad parameter"),
        ]

        for exc in retryable:
            with self.subTest(exc=type(exc).__name__, message=str(exc)):
                self.assertTrue(core._is_retryable_llm_error(exc))
        for exc in not_retryable:
            with self.subTest(exc=type(exc).__name__, message=str(exc)):
                self.assertFalse(core._is_retryable_llm_error(exc))


if __name__ == "__main__":
    unittest.main()