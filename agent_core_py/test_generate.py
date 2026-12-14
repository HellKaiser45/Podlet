"""Tests for ``POST /generate/stream`` (generic media generation).

Run with:  cd artifacts/Podlet/agent_core_py && ../../venv/bin/python -m unittest test_generate -v

The route is provider-agnostic, so these tests never touch a provider: the
litellm functions on ``core.litellm`` are mocked, and the video poll delay is
removed by patching ``asyncio.sleep`` on ``core``. A FastAPI app is built
locally with only ``generation_router`` so ``main.py`` is not dragged in.
"""

import base64
import json
import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

import core


def _client() -> TestClient:
    app = FastAPI()
    app.include_router(core.generation_router)
    return TestClient(app)


def _parse_sse(text: str) -> list:
    """Split an SSE body into parsed events, keeping ``[DONE]`` as a sentinel."""
    events = []
    for block in text.split("\n\n"):
        block = block.strip()
        if not block or block.startswith(":"):
            continue  # keep-alive / comment frames
        for line in block.splitlines():
            if line.startswith("data: "):
                payload = line[len("data: "):]
                events.append("[DONE]" if payload == "[DONE]" else json.loads(payload))
    return events


def _image_response(b64_json=None, url=None, output_format=None):
    image = SimpleNamespace(b64_json=b64_json, url=url)
    return SimpleNamespace(data=[image], output_format=output_format)


def _image_response_items(items, output_format=None):
    """A multi-item image response; ``items`` is a list of (b64_json, url)."""
    return SimpleNamespace(
        data=[SimpleNamespace(b64_json=b64, url=url) for b64, url in items],
        output_format=output_format,
    )


class GenerateTestsBase(unittest.TestCase):
    def setUp(self):
        self.client = _client()
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

        # Video polling must not actually wait.
        async def _no_sleep(_delay):
            return None

        self._sleep_patcher = mock.patch.object(core.asyncio, "sleep", _no_sleep)
        self._sleep_patcher.start()
        self.addCleanup(self._sleep_patcher.stop)

    def _out(self, name="out.bin"):
        return os.path.join(self.tmp.name, name)

    def _post(self, **overrides):
        body = {
            "kind": "image",
            "provider": "openai",
            "model": "some-model",
            "prompt": "a cat",
            "out_path": self._out(),
        }
        body.update(overrides)
        return self.client.post("/generate/stream", json=body)

    def _read(self, path=None):
        with open(path or self._out(), "rb") as fh:
            return fh.read()


class ImageTests(GenerateTestsBase):
    def test_b64_json_writes_decoded_bytes(self):
        png = b"\x89PNG\r\n\x1a\n" + b"payload"
        b64 = base64.b64encode(png).decode()
        fake = mock.AsyncMock(return_value=_image_response(b64_json=b64))
        with mock.patch.object(core.litellm, "aimage_generation", fake):
            res = self._post()

        self.assertEqual(res.status_code, 200)
        events = _parse_sse(res.text)
        self.assertEqual(events[-1], "[DONE]")
        done = [e for e in events if e != "[DONE]" and e["type"] == "done"][0]
        self.assertEqual(done["mime"], "image/png")
        self.assertEqual(done["bytes"], len(png))
        self.assertEqual(self._read(), png)

    def test_url_downloads_and_uses_content_type(self):
        webp = b"RIFF\x00\x00\x00\x00WEBPstuff"
        fake = mock.AsyncMock(return_value=_image_response(url="http://cdn/x"))
        download = mock.AsyncMock(return_value=(webp, "image/webp"))
        with mock.patch.object(core.litellm, "aimage_generation", fake), mock.patch.object(
            core, "_download_bytes", download
        ):
            res = self._post()

        events = _parse_sse(res.text)
        stages = [e["stage"] for e in events if e != "[DONE]" and e["type"] == "stage"]
        self.assertIn("downloading", stages)
        done = [e for e in events if e != "[DONE]" and e["type"] == "done"][0]
        self.assertEqual(done["mime"], "image/webp")
        self.assertEqual(self._read(), webp)
        download.assert_awaited_once_with("http://cdn/x")

    def test_reference_uses_edit_not_generation(self):
        png = b"\x89PNG\r\n\x1a\n" + b"refbytes"
        ref = self._out("ref.png")
        with open(ref, "wb") as fh:
            fh.write(png)
        edit = mock.AsyncMock(return_value=_image_response(b64_json=base64.b64encode(b"J").decode()))
        generate = mock.AsyncMock()
        with mock.patch.object(core.litellm, "aimage_edit", edit), mock.patch.object(
            core.litellm, "aimage_generation", generate
        ):
            res = self._post(references=[ref])

        self.assertEqual(res.status_code, 200)
        generate.assert_not_called()
        edit.assert_awaited_once()
        _, kwargs = edit.call_args
        self.assertEqual(
            kwargs["image"],
            ["data:image/png;base64," + base64.b64encode(png).decode()],
        )

    def test_local_reference_is_a_data_url_and_non_file_is_passed_through(self):
        """A local path becomes a base64 data URL; a URL string is untouched."""
        png = b"\x89PNG\r\n\x1a\n" + b"local-ref"
        ref = self._out("ref.png")
        with open(ref, "wb") as fh:
            fh.write(png)
        url = "https://example.com/a.png"
        edit = mock.AsyncMock(
            return_value=_image_response(b64_json=base64.b64encode(b"J").decode())
        )
        with mock.patch.object(core.litellm, "aimage_edit", edit):
            self._post(references=[ref, url])

        _, kwargs = edit.call_args
        self.assertEqual(
            kwargs["image"],
            ["data:image/png;base64," + base64.b64encode(png).decode(), url],
        )

    def test_provider_stays_in_the_model_string_only(self):
        """No provider branching: same call shape, provider only in the model."""
        fake = mock.AsyncMock(return_value=_image_response(b64_json=base64.b64encode(b"J").decode()))
        with mock.patch.object(core.litellm, "aimage_generation", fake):
            self._post(provider="openai", model="m")
            self._post(provider="fakeprovider", model="m")

        self.assertEqual(fake.await_count, 2)
        (args1, kwargs1), (args2, kwargs2) = fake.await_args_list
        self.assertEqual(kwargs1["model"], "openai/m")
        self.assertEqual(kwargs2["model"], "fakeprovider/m")
        without_model = lambda kw: {k: v for k, v in kw.items() if k != "model"}
        self.assertEqual(without_model(kwargs1), without_model(kwargs2))

    def test_generation_passes_prompt_and_model_as_keywords(self):
        """litellm 1.113.1 reads args[0] as the model in aimage_generation."""
        calls = []

        async def fake_generation(*args, **kwargs):
            calls.append((args, kwargs))
            return _image_response(b64_json=base64.b64encode(b"J").decode())

        with mock.patch.object(core.litellm, "aimage_generation", fake_generation):
            res = self._post(provider="openai", model="gpt-image-1")

        self.assertEqual(res.status_code, 200)
        self.assertEqual(len(calls), 1)
        args, kwargs = calls[0]
        self.assertEqual(args, ())
        self.assertEqual(kwargs["prompt"], "a cat")
        self.assertEqual(kwargs["model"], "openai/gpt-image-1")


class SpeechTests(GenerateTestsBase):
    def test_speech_writes_bytes_and_mime_from_header(self):
        audio = b"RIFFwavdata"
        fake = mock.AsyncMock(
            return_value=SimpleNamespace(
                content=audio, headers={"content-type": "audio/wav; rate=24000"}
            )
        )
        with mock.patch.object(core.litellm, "aspeech", fake):
            res = self._post(kind="speech", voice="alloy")

        events = _parse_sse(res.text)
        done = [e for e in events if e != "[DONE]" and e["type"] == "done"][0]
        self.assertEqual(done["mime"], "audio/wav")
        self.assertEqual(self._read(), audio)
        _, kwargs = fake.await_args
        self.assertEqual(kwargs["voice"], "alloy")


class VideoTests(GenerateTestsBase):
    def test_poll_to_completion_and_download(self):
        video = b"MP4BYTES"
        generate = mock.AsyncMock(return_value=SimpleNamespace(id="vid_1", status="queued"))
        status = mock.AsyncMock(
            side_effect=[
                SimpleNamespace(status="processing", progress=None),
                SimpleNamespace(status="completed", progress=100),
            ]
        )
        content = mock.AsyncMock(return_value=video)
        with mock.patch.object(core.litellm, "avideo_generation", generate), mock.patch.object(
            core.litellm, "avideo_status", status
        ), mock.patch.object(core.litellm, "avideo_content", content):
            res = self._post(kind="video")

        events = _parse_sse(res.text)
        stages = [e["stage"] for e in events if e != "[DONE]" and e["type"] == "stage"]
        self.assertEqual(stages, ["submitted", "rendering", "downloading"])
        done = [e for e in events if e != "[DONE]" and e["type"] == "done"][0]
        self.assertEqual(done["mime"], "video/mp4")
        self.assertEqual(self._read(), video)
        self.assertEqual(events[-1], "[DONE]")

        rendering = [
            e for e in events if e != "[DONE]" and e.get("stage") == "rendering"
        ][0]
        self.assertEqual(rendering["job_id"], "vid_1")
        self.assertEqual(rendering["provider_status"], "processing")
        self.assertIsNone(rendering["pct"])

    def test_provider_failure_status_becomes_error_frame(self):
        generate = mock.AsyncMock(return_value=SimpleNamespace(id="vid_2", status="queued"))
        status = mock.AsyncMock(
            return_value=SimpleNamespace(
                status="failed", error={"message": "provider exploded"}
            )
        )
        with mock.patch.object(core.litellm, "avideo_generation", generate), mock.patch.object(
            core.litellm, "avideo_status", status
        ):
            res = self._post(kind="video")

        events = _parse_sse(res.text)
        errors = [e for e in events if e != "[DONE]" and e["type"] == "error"]
        self.assertEqual(len(errors), 1)
        self.assertIn("provider exploded", errors[0]["message"])
        self.assertFalse(
            any(e != "[DONE]" and e.get("type") == "done" for e in events)
        )
        self.assertEqual(events[-1], "[DONE]")


class ErrorAndEscapeHatchTests(GenerateTestsBase):
    def test_litellm_error_is_reported_verbatim(self):
        fake = mock.AsyncMock(side_effect=RuntimeError("unsupported by provider"))
        with mock.patch.object(core.litellm, "aimage_generation", fake):
            res = self._post()

        events = _parse_sse(res.text)
        errors = [e for e in events if e != "[DONE]" and e["type"] == "error"]
        self.assertEqual(len(errors), 1)
        self.assertIn("unsupported by provider", errors[0]["message"])
        self.assertEqual(errors[0]["error_type"], "RuntimeError")
        self.assertEqual(events[-1], "[DONE]")

    def test_auth_error_with_base_url_gets_base_url_hint(self):
        auth = core.litellm.AuthenticationError(
            message="bad key", llm_provider="openai", model="some-model"
        )
        fake = mock.AsyncMock(side_effect=auth)
        with mock.patch.object(core.litellm, "aimage_generation", fake):
            res = self._post(base_url="https://example.test/compatible-mode/v1")

        events = _parse_sse(res.text)
        errors = [e for e in events if e != "[DONE]" and e["type"] == "error"]
        self.assertEqual(len(errors), 1)
        message = errors[0]["message"]
        self.assertIn("bad key", message)
        self.assertIn("https://example.test/compatible-mode/v1", message)
        self.assertIn("base URL", message)
        self.assertEqual(errors[0]["error_type"], "AuthenticationError")

    def test_auth_error_without_base_url_has_no_hint(self):
        auth = core.litellm.AuthenticationError(
            message="bad key", llm_provider="openai", model="some-model"
        )
        fake = mock.AsyncMock(side_effect=auth)
        with mock.patch.object(core.litellm, "aimage_generation", fake):
            res = self._post()

        events = _parse_sse(res.text)
        errors = [e for e in events if e != "[DONE]" and e["type"] == "error"]
        self.assertEqual(len(errors), 1)
        # Unchanged message: only the hint is conditional on base_url.
        self.assertEqual(errors[0]["message"], str(auth))
        self.assertNotIn("base URL", errors[0]["message"])

    def test_non_auth_error_with_base_url_has_no_hint(self):
        fake = mock.AsyncMock(side_effect=RuntimeError("unsupported by provider"))
        with mock.patch.object(core.litellm, "aimage_generation", fake):
            res = self._post(base_url="https://example.test/compatible-mode/v1")

        events = _parse_sse(res.text)
        errors = [e for e in events if e != "[DONE]" and e["type"] == "error"]
        self.assertEqual(len(errors), 1)
        self.assertIn("unsupported by provider", errors[0]["message"])
        self.assertNotIn("base URL", errors[0]["message"])

    def test_permission_denied_with_base_url_gets_base_url_hint(self):
        denied = _permission_denied("bad key")
        fake = mock.AsyncMock(side_effect=denied)
        with mock.patch.object(core.litellm, "aimage_generation", fake):
            res = self._post(base_url="https://example.test/compatible-mode/v1")

        events = _parse_sse(res.text)
        errors = [e for e in events if e != "[DONE]" and e["type"] == "error"]
        self.assertEqual(len(errors), 1)
        message = errors[0]["message"]
        self.assertIn("bad key", message)
        self.assertIn("https://example.test/compatible-mode/v1", message)
        self.assertIn("base URL", message)
        self.assertEqual(errors[0]["error_type"], "PermissionDeniedError")

    def test_reserved_request_body_key_is_dropped(self):
        fake = mock.AsyncMock(return_value=_image_response(b64_json=base64.b64encode(b"J").decode()))
        with mock.patch.object(core.litellm, "aimage_generation", fake):
            self._post(request_body={"api_key": "leak", "seed": 7})

        _, kwargs = fake.await_args
        self.assertNotIn("api_key", kwargs)
        self.assertEqual(kwargs["seed"], 7)


def _chat_response(message):
    return SimpleNamespace(choices=[SimpleNamespace(message=message)])


def _message(images=None, content=None):
    """A chat message; ``images`` is only set when given, so its absence is testable."""
    attrs = {"content": content}
    if images is not None:
        attrs["images"] = images
    return SimpleNamespace(**attrs)


def _not_found(message="Error code: 404"):
    return core.litellm.NotFoundError(
        message=message, model="some-model", llm_provider="openai"
    )


def _permission_denied(message="bad key"):
    """PermissionDeniedError requires a response, unlike AuthenticationError."""
    return core.litellm.PermissionDeniedError(
        message=message,
        llm_provider="openai",
        model="some-model",
        response=httpx.Response(
            403,
            request=httpx.Request(
                "POST", "https://example.test/compatible-mode/v1/images/generations"
            ),
        ),
    )


class ChatCompletionsFallbackTests(GenerateTestsBase):
    def test_404_falls_back_to_chat_completions_with_data_url(self):
        png = b"\x89PNG\r\n\x1a\n" + b"chat-image"
        data_url = "data:image/png;base64," + base64.b64encode(png).decode()
        generate = mock.AsyncMock(side_effect=_not_found())
        complete = mock.AsyncMock(
            return_value=_chat_response(
                _message(images=[{"type": "image_url", "image_url": {"url": data_url}}])
            )
        )
        with mock.patch.object(core.litellm, "aimage_generation", generate), mock.patch.object(
            core.litellm, "acompletion", complete
        ):
            res = self._post(size="512x512", request_body={"seed": 7})

        self.assertEqual(res.status_code, 200)
        self.assertEqual(complete.await_count, 1)
        _, kwargs = complete.await_args
        self.assertEqual(kwargs["model"], "openai/some-model")
        self.assertEqual(kwargs["modalities"], ["image", "text"])
        self.assertIs(kwargs["stream"], False)
        self.assertNotIn("drop_params", kwargs)
        self.assertNotIn("size", kwargs)
        self.assertEqual(kwargs["seed"], 7)

        events = _parse_sse(res.text)
        stages = [e for e in events if e != "[DONE]" and e["type"] == "stage"]
        self.assertEqual(stages[-1]["note"], "images endpoint not found, retrying via chat completions")
        done = [e for e in events if e != "[DONE]" and e["type"] == "done"][0]
        self.assertEqual(done["path"], self._out())
        self.assertEqual(done["mime"], "image/png")
        self.assertEqual(done["bytes"], len(png))
        self.assertEqual(done["paths"], [self._out()])
        self.assertEqual(self._read(), png)

    def test_content_image_part_downloads(self):
        webp = b"RIFF\x00\x00\x00\x00WEBPzzz"
        generate = mock.AsyncMock(side_effect=_not_found())
        complete = mock.AsyncMock(
            return_value=_chat_response(
                _message(
                    content=[
                        {"type": "image_url", "image_url": {"url": "https://example/x.png"}}
                    ]
                )
            )
        )
        download = mock.AsyncMock(return_value=(webp, "image/webp"))
        with mock.patch.object(core.litellm, "aimage_generation", generate), mock.patch.object(
            core.litellm, "acompletion", complete
        ), mock.patch.object(core, "_download_bytes", download):
            res = self._post()

        events = _parse_sse(res.text)
        stages = [e["stage"] for e in events if e != "[DONE]" and e["type"] == "stage"]
        self.assertIn("downloading", stages)
        done = [e for e in events if e != "[DONE]" and e["type"] == "done"][0]
        self.assertEqual(done["mime"], "image/webp")
        self.assertEqual(self._read(), webp)
        download.assert_awaited_once_with("https://example/x.png")

    def test_text_only_answer_is_an_error(self):
        generate = mock.AsyncMock(side_effect=_not_found())
        complete = mock.AsyncMock(
            return_value=_chat_response(_message(images=[], content="I cannot draw."))
        )
        with mock.patch.object(core.litellm, "aimage_generation", generate), mock.patch.object(
            core.litellm, "acompletion", complete
        ):
            res = self._post()

        events = _parse_sse(res.text)
        errors = [e for e in events if e != "[DONE]" and e["type"] == "error"]
        self.assertEqual(len(errors), 1)
        self.assertIn("answered in text", errors[0]["message"])
        self.assertEqual(errors[0]["error_type"], "RuntimeError")
        self.assertEqual(events[-1], "[DONE]")

    def test_chat_completions_failure_reports_both_errors(self):
        generate = mock.AsyncMock(side_effect=_not_found("images endpoint missing"))
        auth = core.litellm.AuthenticationError(
            message="bad chat key", llm_provider="openai", model="some-model"
        )
        complete = mock.AsyncMock(side_effect=auth)
        with mock.patch.object(core.litellm, "aimage_generation", generate), mock.patch.object(
            core.litellm, "acompletion", complete
        ):
            res = self._post()

        events = _parse_sse(res.text)
        errors = [e for e in events if e != "[DONE]" and e["type"] == "error"]
        self.assertEqual(len(errors), 1)
        self.assertIn("Images endpoint:", errors[0]["message"])
        self.assertIn("Chat completions:", errors[0]["message"])
        self.assertNotIn("litellm.ai", errors[0]["message"])
        self.assertEqual(errors[0]["error_type"], "RuntimeError")
        self.assertEqual(events[-1], "[DONE]")

    def test_authentication_error_does_not_fall_back(self):
        auth = core.litellm.AuthenticationError(
            message="bad key", llm_provider="openai", model="some-model"
        )
        generate = mock.AsyncMock(side_effect=auth)
        complete = mock.AsyncMock()
        with mock.patch.object(core.litellm, "aimage_generation", generate), mock.patch.object(
            core.litellm, "acompletion", complete
        ):
            res = self._post()

        events = _parse_sse(res.text)
        errors = [e for e in events if e != "[DONE]" and e["type"] == "error"]
        self.assertEqual(len(errors), 1)
        self.assertEqual(errors[0]["error_type"], "AuthenticationError")
        self.assertIn("bad key", errors[0]["message"])
        complete.assert_not_called()

    def test_edit_path_does_not_fall_back(self):
        edit = mock.AsyncMock(side_effect=_not_found())
        complete = mock.AsyncMock()
        with mock.patch.object(core.litellm, "aimage_edit", edit), mock.patch.object(
            core.litellm, "acompletion", complete
        ):
            res = self._post(references=[self._out("ref.png")])

        events = _parse_sse(res.text)
        errors = [e for e in events if e != "[DONE]" and e["type"] == "error"]
        self.assertEqual(len(errors), 1)
        self.assertEqual(errors[0]["error_type"], "NotFoundError")
        complete.assert_not_called()


class DescribeErrorTests(unittest.TestCase):
    def test_placeholder_response_url_is_not_reported(self):
        """litellm's no-real-response placeholder points at https://litellm.ai."""
        exc = core.litellm.NotFoundError(
            message="x", model="m", llm_provider="openai"
        )

        message = core._describe_error(exc)

        self.assertNotIn("litellm.ai", message)

    def test_provider_reply_fallback_placeholder_url_is_not_reported(self):
        """The provider-reply fallback placeholder is https://docs.litellm.ai/docs."""
        request = SimpleNamespace(url="https://docs.litellm.ai/docs", method="GET")
        response = SimpleNamespace(request=request, status_code=404, text="")
        exc = RuntimeError("boom")
        exc.response = response

        message = core._describe_error(exc)

        self.assertNotIn("litellm.ai", message)
        self.assertEqual(message, str(exc))

    def test_appends_method_url_status_and_body(self):
        request = SimpleNamespace(url="https://host.example/images/generations", method="POST")
        response = SimpleNamespace(
            request=request, status_code=404, text='{"error": "no such route"}'
        )
        exc = RuntimeError("boom")
        exc.response = response

        message = core._describe_error(exc)

        self.assertTrue(message.startswith("boom"))
        self.assertIn("-> 404", message)
        self.assertIn("https://host.example/images/generations", message)
        self.assertIn("POST", message)
        self.assertIn("no such route", message)

    def test_plain_exception_is_unchanged(self):
        self.assertEqual(core._describe_error(RuntimeError("boom")), "boom")

    def test_broken_response_falls_back_to_str(self):
        class _Broken:
            @property
            def request(self):
                raise RuntimeError("no request")

        exc = RuntimeError("boom")
        exc.response = _Broken()

        self.assertEqual(core._describe_error(exc), "boom")


class MultiOutputAndParameterTests(GenerateTestsBase):
    def test_multiple_image_items_write_sibling_files(self):
        payloads = [b"\x89PNGone", b"\x89PNGtwo", b"\x89PNGthree"]
        fake = mock.AsyncMock(
            return_value=_image_response_items(
                [(base64.b64encode(payload).decode(), None) for payload in payloads]
            )
        )
        with mock.patch.object(core.litellm, "aimage_generation", fake):
            res = self._post()

        events = _parse_sse(res.text)
        done = [e for e in events if e != "[DONE]" and e["type"] == "done"][0]
        self.assertEqual(len(done["paths"]), 3)
        self.assertEqual(len(set(done["paths"])), 3)
        self.assertEqual(done["path"], self._out())
        self.assertEqual(done["paths"][0], self._out())
        self.assertEqual(done["paths"][1], core._sibling_out_path(self._out(), 2))
        self.assertEqual(done["paths"][2], core._sibling_out_path(self._out(), 3))
        for index, expected in enumerate(payloads):
            self.assertEqual(self._read(done["paths"][index]), expected)
        self.assertEqual(done["bytes"], len(payloads[0]))

    def test_count_is_forwarded_as_n_for_images(self):
        fake = mock.AsyncMock(
            return_value=_image_response(b64_json=base64.b64encode(b"J").decode())
        )
        with mock.patch.object(core.litellm, "aimage_generation", fake):
            self._post(count=3)

        _, kwargs = fake.await_args
        self.assertEqual(kwargs["n"], 3)

    def test_count_is_forwarded_as_n_on_edit(self):
        """An attached input image goes through edit; the count must still ride along."""
        edit = mock.AsyncMock(
            return_value=_image_response(b64_json=base64.b64encode(b"J").decode())
        )
        with mock.patch.object(core.litellm, "aimage_edit", edit):
            self._post(references=[self._out("ref.png")], count=2)

        _, kwargs = edit.await_args
        self.assertEqual(kwargs["n"], 2)

    def test_count_is_omitted_on_edit_when_not_set(self):
        edit = mock.AsyncMock(
            return_value=_image_response(b64_json=base64.b64encode(b"J").decode())
        )
        with mock.patch.object(core.litellm, "aimage_edit", edit):
            self._post(references=[self._out("ref.png")])

        _, kwargs = edit.await_args
        self.assertNotIn("n", kwargs)


class SecondsTests(GenerateTestsBase):
    def test_non_integer_seconds_is_rejected(self):
        self.assertEqual(self._post(kind="video", seconds=5.5).status_code, 422)

    def test_zero_seconds_is_rejected(self):
        self.assertEqual(self._post(kind="video", seconds=0).status_code, 422)

    def test_integer_seconds_is_forwarded_as_int(self):
        generate = mock.AsyncMock(
            return_value=SimpleNamespace(id="vid_1", status="queued")
        )
        status = mock.AsyncMock(
            return_value=SimpleNamespace(status="completed", progress=100)
        )
        content = mock.AsyncMock(return_value=b"MP4BYTES")
        with mock.patch.object(core.litellm, "avideo_generation", generate), mock.patch.object(
            core.litellm, "avideo_status", status
        ), mock.patch.object(core.litellm, "avideo_content", content):
            res = self._post(kind="video", seconds=7)

        self.assertEqual(res.status_code, 200)
        _, kwargs = generate.await_args
        self.assertEqual(kwargs["seconds"], 7)
        self.assertIsInstance(kwargs["seconds"], int)


class VideoReferenceTests(GenerateTestsBase):
    def _run(self, generate, **overrides):
        status = mock.AsyncMock(
            return_value=SimpleNamespace(status="completed", progress=100)
        )
        content = mock.AsyncMock(return_value=b"MP4BYTES")
        with mock.patch.object(core.litellm, "avideo_generation", generate), mock.patch.object(
            core.litellm, "avideo_status", status
        ), mock.patch.object(core.litellm, "avideo_content", content):
            res = self._post(kind="video", **overrides)
        return res, status

    def test_local_reference_is_sent_as_an_open_binary_file(self):
        ref = self._out("ref.png")
        with open(ref, "wb") as fh:
            fh.write(b"\x89PNGreference")
        generate = mock.AsyncMock(
            return_value=SimpleNamespace(id="vid_1", status="queued")
        )

        res, _ = self._run(generate, references=[ref])

        self.assertEqual(res.status_code, 200)
        events = _parse_sse(res.text)
        self.assertEqual(events[-1], "[DONE]")
        _, kwargs = generate.await_args
        passed = kwargs["input_reference"]
        self.assertNotEqual(passed, ref)
        self.assertIsInstance(passed, tuple)
        filename, handle = passed
        self.assertEqual(filename, "ref.png")
        self.assertTrue(handle.closed)

    def test_http_reference_is_passed_unchanged(self):
        url = "http://example.test/ref.png"
        generate = mock.AsyncMock(
            return_value=SimpleNamespace(id="vid_1", status="queued")
        )

        self._run(generate, references=[url])

        _, kwargs = generate.await_args
        self.assertEqual(kwargs["input_reference"], url)

    def test_audio_reference_becomes_a_data_url(self):
        audio = self._out("voice.mp3")
        with open(audio, "wb") as fh:
            fh.write(b"MP3BYTES")
        generate = mock.AsyncMock(
            return_value=SimpleNamespace(id="vid_1", status="queued")
        )

        _, status = self._run(generate, audio_references=[audio])

        _, kwargs = generate.await_args
        audio_url = kwargs["audio_url"]
        self.assertTrue(audio_url.startswith("data:audio/mpeg;base64,"))
        self.assertEqual(
            base64.b64decode(audio_url.split(",", 1)[1]), b"MP3BYTES"
        )
        _, status_kwargs = status.await_args
        self.assertNotIn("audio_url", status_kwargs)


def _bad_request(message="input images rejected"):
    return core.litellm.BadRequestError(
        message=message, model="some-model", llm_provider="openai"
    )


class HistoryReferenceTests(GenerateTestsBase):
    """Images from earlier turns ride along, and are droppable on a rejection."""

    def _png(self, name, payload):
        path = self._out(name)
        with open(path, "wb") as fh:
            fh.write(b"\x89PNG\r\n\x1a\n" + payload)
        return path

    def _png_data_url(self, payload):
        return "data:image/png;base64," + base64.b64encode(
            b"\x89PNG\r\n\x1a\n" + payload
        ).decode()

    def _notes(self, events):
        return [e for e in events if e != "[DONE]" and e.get("note")]

    def _run_video(self, generate, **overrides):
        status = mock.AsyncMock(
            return_value=SimpleNamespace(status="completed", progress=100)
        )
        content = mock.AsyncMock(return_value=b"MP4BYTES")
        with mock.patch.object(core.litellm, "avideo_generation", generate), mock.patch.object(
            core.litellm, "avideo_status", status
        ), mock.patch.object(core.litellm, "avideo_content", content):
            return self._post(kind="video", **overrides)

    def test_edit_receives_explicit_refs_then_history_refs(self):
        explicit = self._png("explicit.png", b"explicit-bytes")
        history = self._png("history.png", b"history-bytes")
        data_url = "data:image/png;base64," + base64.b64encode(b"prior").decode()
        edit = mock.AsyncMock(
            return_value=_image_response(b64_json=base64.b64encode(b"J").decode())
        )
        with mock.patch.object(core.litellm, "aimage_edit", edit):
            self._post(references=[explicit], history_references=[history, data_url])

        edit.assert_awaited_once()
        _, kwargs = edit.await_args
        self.assertEqual(
            kwargs["image"],
            [
                self._png_data_url(b"explicit-bytes"),
                self._png_data_url(b"history-bytes"),
                data_url,
            ],
        )

    def test_history_rejection_retries_with_explicit_refs_only(self):
        explicit = self._png("explicit.png", b"explicit-bytes")
        history = self._png("history.png", b"history-bytes")
        edit = mock.AsyncMock(
            side_effect=[
                _bad_request(),
                _image_response(b64_json=base64.b64encode(b"J").decode()),
            ]
        )
        with mock.patch.object(core.litellm, "aimage_edit", edit):
            res = self._post(references=[explicit], history_references=[history])

        self.assertEqual(edit.await_count, 2)
        _, retry_kwargs = edit.await_args_list[1]
        self.assertEqual(
            retry_kwargs["image"], [self._png_data_url(b"explicit-bytes")]
        )

        events = _parse_sse(res.text)
        notes = self._notes(events)
        self.assertEqual(len(notes), 1)
        self.assertEqual(notes[0]["stage"], "submitted")
        self.assertEqual(
            notes[0]["note"],
            "input images from earlier turns were rejected, retrying without them",
        )
        done = [e for e in events if e != "[DONE]" and e["type"] == "done"][0]
        self.assertEqual(done["path"], self._out())

    def test_history_rejection_without_explicit_refs_retries_generation(self):
        history = self._png("history.png", b"history-bytes")
        edit = mock.AsyncMock(side_effect=_bad_request())
        generate = mock.AsyncMock(
            return_value=_image_response(b64_json=base64.b64encode(b"J").decode())
        )
        with mock.patch.object(core.litellm, "aimage_edit", edit), mock.patch.object(
            core.litellm, "aimage_generation", generate
        ):
            res = self._post(history_references=[history])

        edit.assert_awaited_once()
        generate.assert_awaited_once()
        _, kwargs = generate.await_args
        self.assertNotIn("image", kwargs)
        self.assertEqual(kwargs["prompt"], "a cat")

        notes = self._notes(_parse_sse(res.text))
        self.assertEqual(len(notes), 1)
        self.assertEqual(
            notes[0]["note"],
            "input images from earlier turns were rejected, retrying without them",
        )

    def test_edit_auth_error_does_not_retry(self):
        explicit = self._png("explicit.png", b"explicit-bytes")
        history = self._png("history.png", b"history-bytes")
        auth = core.litellm.AuthenticationError(
            message="bad key", llm_provider="openai", model="some-model"
        )
        edit = mock.AsyncMock(side_effect=auth)
        generate = mock.AsyncMock()
        with mock.patch.object(core.litellm, "aimage_edit", edit), mock.patch.object(
            core.litellm, "aimage_generation", generate
        ):
            res = self._post(references=[explicit], history_references=[history])

        edit.assert_awaited_once()
        generate.assert_not_called()
        events = _parse_sse(res.text)
        errors = [e for e in events if e != "[DONE]" and e["type"] == "error"]
        self.assertEqual(len(errors), 1)
        self.assertEqual(errors[0]["error_type"], "AuthenticationError")
        self.assertIn("bad key", errors[0]["message"])
        self.assertEqual(self._notes(events), [])

    def test_video_history_reference_is_sent_as_an_open_binary_file(self):
        ref = self._png("history.png", b"history-bytes")
        generate = mock.AsyncMock(
            return_value=SimpleNamespace(id="vid_1", status="queued")
        )

        res = self._run_video(generate, history_references=[ref])

        self.assertEqual(res.status_code, 200)
        events = _parse_sse(res.text)
        self.assertEqual(events[-1], "[DONE]")
        _, kwargs = generate.await_args
        passed = kwargs["input_reference"]
        self.assertNotEqual(passed, ref)
        self.assertIsInstance(passed, tuple)
        filename, handle = passed
        self.assertEqual(filename, "history.png")
        self.assertTrue(handle.closed)

    def test_video_history_rejection_retries_without_reference(self):
        ref = self._png("history.png", b"history-bytes")
        generate = mock.AsyncMock(
            side_effect=[
                _bad_request(),
                SimpleNamespace(id="vid_1", status="queued"),
            ]
        )

        res = self._run_video(generate, history_references=[ref])

        self.assertEqual(generate.await_count, 2)
        _, retry_kwargs = generate.await_args_list[1]
        self.assertIsNone(retry_kwargs["input_reference"])

        events = _parse_sse(res.text)
        notes = self._notes(events)
        self.assertEqual(len(notes), 1)
        self.assertEqual(notes[0]["stage"], "submitted")
        self.assertEqual(
            notes[0]["note"],
            "input images from earlier turns were rejected, retrying without them",
        )
        self.assertEqual(events[-1], "[DONE]")

    def test_video_retry_error_is_the_one_reported(self):
        ref = self._png("history.png", b"history-bytes")
        generate = mock.AsyncMock(
            side_effect=[_bad_request("first failure"), RuntimeError("retry failure")]
        )

        res = self._run_video(generate, history_references=[ref])

        self.assertEqual(generate.await_count, 2)
        events = _parse_sse(res.text)
        errors = [e for e in events if e != "[DONE]" and e["type"] == "error"]
        self.assertEqual(len(errors), 1)
        self.assertEqual(errors[0]["error_type"], "RuntimeError")
        self.assertIn("retry failure", errors[0]["message"])
        self.assertNotIn("first failure", errors[0]["message"])

    def test_edit_retry_error_is_the_one_reported(self):
        explicit = self._png("explicit.png", b"explicit-bytes")
        history = self._png("history.png", b"history-bytes")
        edit = mock.AsyncMock(
            side_effect=[_bad_request("first failure"), RuntimeError("retry failure")]
        )
        with mock.patch.object(core.litellm, "aimage_edit", edit):
            res = self._post(references=[explicit], history_references=[history])

        self.assertEqual(edit.await_count, 2)
        events = _parse_sse(res.text)
        errors = [e for e in events if e != "[DONE]" and e["type"] == "error"]
        self.assertEqual(len(errors), 1)
        self.assertEqual(errors[0]["error_type"], "RuntimeError")
        self.assertIn("retry failure", errors[0]["message"])
        self.assertNotIn("first failure", errors[0]["message"])


if __name__ == "__main__":
    unittest.main()
